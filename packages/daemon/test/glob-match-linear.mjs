import "./_guard.mjs"; // prod-guard (sets LOOM_TEST=1)
// Card d0bf0c85 — the merge-review deny-glob / pathGlob / taskless-guard matcher is the ONE shared linear
// matcher (src/glob-match.ts), the same one project-memory trigger globs use.
//
// POSITIVE CONTROL (the pre-fix `pathGlobToRegExp` backtracking RegExp, kept below as `oldRe`; b11ae769 measured
// ~44 s for glob = "x/" + "a*".repeat(8) + "b" over token = "x/" + "a".repeat(60), never matching). Not asserted
// as a timing.
//
// Covers: (1) a semantics table for the deny-glob and pathGlob cases; (2) differential sweeps against the OLD
// regex (case-sensitive, and `new RegExp(source, "i")` for the taskless guard's case-insensitive caller);
// (3) a TIMING-FREE complexity guard (DP cell count); (4) the real callers: matchAddedDenyGlobs.
import { compileGlob, globMatches } from "../dist/glob-match.js";
import { compilePathGlob, matchAddedDenyGlobs } from "../dist/git/worktrees.js";
import { triggerGlobMatches } from "../dist/sessions/project-memory-recall.js";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// Oracle: verbatim copy of the pre-fix `pathGlobToRegExp` translation.
function oldRe(rawGlob) {
  const glob = rawGlob.startsWith("*") && !rawGlob.startsWith("**") && !rawGlob.includes("/") ? `**/${rawGlob}` : rawGlob;
  const SPECIAL = /[.+^${}()|[\]\\]/g;
  let re = "^"; let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slashBefore = i === 0 || glob[i - 1] === "/"; const j = i + 2; const slashAfter = glob[j] === "/";
      if (slashBefore && slashAfter) { re += "(?:.*/)?"; i = j + 1; continue; }
      re += ".*"; i = j; continue;
    }
    if (c === "*") { re += "[^/]*"; i++; continue; }
    if (c === "?") { re += "[^/]"; i++; continue; }
    re += c.replace(SPECIAL, "\\$&"); i++;
  }
  return new RegExp(re + "$");
}

// (1) semantics table: [glob, path, expected]
const table = [
  ["mockups/**", "mockups/a.html", true],                               // the default deny glob
  ["mockups/**", "mockups/a/b/c.png", true],
  ["mockups/**", "src/mockups/a.html", false],                          // anchored: not under the root `mockups/`
  ["mockups/**", "mockupsX/a.html", false],
  ["**/mockups/**", "src/mockups/a.html", true],
  ["**/mockups/**", "mockups/a.html", true],
  ["docs/*.md", "docs/a.md", true],
  ["docs/*.md", "docs/sub/a.md", false],                                // `*` stops at `/`
  ["src/mcp/*.ts", "src/mcp/server.ts", true],                          // the pathGlob example
  ["src/mcp/*.ts", "src/mcp/x/server.ts", false],
  ["*service.ts", "packages/daemon/src/sessions/service.ts", true],     // 91d847db bare-`*` auto-prefix
  ["*service.ts", "service.ts", true],
  ["*service.ts", "packages/a/notservice.tsx", false],
  ["*.ts", "a/b/c.ts", true],
  ["src/*.ts", "src/a/b.ts", false],                                    // has `/`: NOT auto-prefixed
  ["**/*.ts", "a.ts", true],
  ["a/**/b", "a/b", true],
  ["a/**/b", "a/x/y/b", true],
  ["a/**/b", "a/xb", false],
  ["a**b", "a/x/b", true],
  ["a/?/c", "a/b/c", true],
  ["a/?/c", "a//c", false],
  ["a.b+c", "a.b+c", true],                                             // regex metachars are literal
  ["a.b+c", "aXb+c", false],
  ["(a)|[b]{1}^$\\", "(a)|[b]{1}^$\\", true],
  ["a*", "a\nb", true],                                                 // `*` accepts a newline, `**` does not
  ["a**", "a\nb", false],
  ["a**", "a" + String.fromCharCode(0x2028) + "b", false],
  ["", "", true],
  ["", "a", false],
];
for (const [g, t, want] of table) {
  check(`table ${JSON.stringify(g)} ~ ${JSON.stringify(t)} = ${want}`, compilePathGlob(g)(t) === want);
  check(`  oracle agrees for ${JSON.stringify(g)} ~ ${JSON.stringify(t)}`, oldRe(g).test(t) === want);
}
// case-insensitive (taskless-guard caller): literals fold, structure is unchanged
const ciTable = [
  ["Docs/**", "docs/a.md", true],
  ["docs/*.MD", "DOCS/a.md", true],
  ["docs/*.md", "docs/a/b.md", false],
  ["*SERVICE.ts", "x/y/service.TS", true],
  ["a?c", "A/c", false],
  ["straße/**", "STRASSE/a", false],                               // ß does not fold to SS in a regex /i
  ["é/*", "É/x", true],                                       // é / É
];
for (const [g, t, want] of ciTable) {
  check(`ci table ${JSON.stringify(g)} ~ ${JSON.stringify(t)} = ${want}`, compilePathGlob(g, { ignoreCase: true })(t) === want);
  check(`  ci oracle agrees for ${JSON.stringify(g)} ~ ${JSON.stringify(t)}`, new RegExp(oldRe(g).source, "i").test(t) === want);
}
check("case-sensitive by default", compilePathGlob("Docs/**")("docs/a.md") === false);

// (2) differential sweeps vs the old regex (exhaustive small alphabets). Both the case-sensitive and the "i" form.
const gAlpha = ["a", "B", "/", "*", "?", "."];
const tAlpha = ["a", "b", "A", "/", ".", "\n"];
const gen = (alpha, max) => { let out = [""]; let layer = [""]; for (let l = 0; l < max; l++) { layer = layer.flatMap((s) => alpha.map((c) => s + c)); out = out.concat(layer); } return out; };
const globs = gen(gAlpha, 5); const tokens = gen(tAlpha, 5);
// Cost: the full 9331 x 9331 cross product is ~87M pairs x 4 matcher calls (~135 s). The one block skipped is
// length-5 globs x length-5 tokens (60M of the 87M pairs): every glob construct (`*`, `**`, `?`, `/`, literals,
// `**/` runs) is already exercised against every token of length <= 4, and every glob of length <= 4 against every
// token of length <= 5. Measured: this reduced sweep still reports ~190k diffs against each of two mutated oracles
// (`*` -> `.*`, `?` -> `.`) and 0 against the real one.
const shortTokens = tokens.filter((t) => t.length <= 4);
let pairs = 0;
let diffs = 0; let ciDiffs = 0; let first = null; let ciFirst = null;
for (const g of globs) {
  const re = oldRe(g); const reI = new RegExp(re.source, "i");
  const m = compileGlob(g); const mI = compileGlob(g, { ignoreCase: true });
  const ts = g.length === 5 ? shortTokens : tokens;
  pairs += ts.length;
  for (const t of ts) {
    if (re.test(t) !== m(t)) { diffs++; first ??= [g, t]; }
    if (reI.test(t) !== mI(t)) { ciDiffs++; ciFirst ??= [g, t]; }
  }
}
check(`differential vs old regex: ${globs.length} globs, ${pairs} pairs, ${diffs} diffs${first ? ` (first ${JSON.stringify(first)})` : ""}`, diffs === 0 && pairs > 25_000_000);
check(`differential vs old regex /i: ${globs.length} globs, ${pairs} pairs, ${ciDiffs} diffs${ciFirst ? ` (first ${JSON.stringify(ciFirst)})` : ""}`, ciDiffs === 0 && pairs > 25_000_000);
// /i case folding edge characters (long-s, Kelvin sign, dotless i, sharp s, final sigma, Turkish dotted I)
const edge = ["s", "ſ", "k", "K", "K", "i", "I", "ı", "İ", "ß", "σ", "ς", "Σ", "é", "É", "a", "A"];
let edgeDiffs = 0; let edgeFirst = null;
for (const a of edge) for (const b of edge) {
  const re = new RegExp(oldRe(a).source, "i");
  if (re.test(b) !== compileGlob(a, { ignoreCase: true })(b)) { edgeDiffs++; edgeFirst ??= [a, b]; }
}
check(`ci edge-char differential: ${edge.length * edge.length} pairs, ${edgeDiffs} diffs${edgeFirst ? ` (first ${JSON.stringify(edgeFirst)})` : ""}`, edgeDiffs === 0);

// (3) timing-free complexity guard: DP cells == pieces x (len+1), for both the case-sensitive and /i forms.
const k = 40; const n = 400;
const glob = "x/" + "a*".repeat(k) + "b"; const token = "x/" + "a".repeat(n);
const pieces = 2 + 2 * k + 1;
for (const ignoreCase of [false, true]) {
  const stats = { steps: 0 };
  const res = globMatches(glob, token, { ignoreCase, stats });
  check(`pathological many-star input does not match (ignoreCase=${ignoreCase})`, res === false);
  check(`steps (${stats.steps}) == pieces(${pieces}) x (len+1)(${token.length + 1}) (ignoreCase=${ignoreCase})`, stats.steps === pieces * (token.length + 1));
}
// the project-memory wrapper rides the same matcher
const s2 = { steps: 0 };
check("triggerGlobMatches uses the shared matcher (same step count, no match)", triggerGlobMatches(glob, token, s2) === false && s2.steps === pieces * (token.length + 1));

// (4) real caller: matchAddedDenyGlobs (pathological glob list over a long added path returns promptly, correctly)
const added = [
  { file: "mockups/a/b.html", status: "A", insertions: 1, deletions: 0, binary: false },
  { file: "mockups/old.html", status: "M", insertions: 1, deletions: 0, binary: false },
  { file: "src/x.ts", status: "A", insertions: 1, deletions: 0, binary: false },
];
const got = matchAddedDenyGlobs(added, ["mockups/**"]);
check("matchAddedDenyGlobs: only ADDED files under the deny glob", got.length === 1 && got[0] === "mockups/a/b.html");
check("matchAddedDenyGlobs: empty glob list opts out", matchAddedDenyGlobs(added, []).length === 0);
const longAdded = [{ file: "x/" + "a".repeat(2000), status: "A", insertions: 1, deletions: 0, binary: false }];
check("matchAddedDenyGlobs: many-star glob over a 2000-char path completes and does not match", matchAddedDenyGlobs(longAdded, [glob]).length === 0);

if (failures) { console.error(`${failures} FAILED`); process.exit(1); }
console.log("ALL PASS");

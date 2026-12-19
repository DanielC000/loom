import "./_guard.mjs"; // prod-guard (sets LOOM_TEST=1)
// Card b11ae769 — the project-memory trigger-glob matcher is linear-time.
//
// POSITIVE CONTROL (measured on the pre-fix backtracking RegExp matcher, Windows, node 22, 2026-12-13):
//   glob  = "x/" + "a*".repeat(k) + "b"      token = "x/" + "a".repeat(60)      (never matches)
//   k=6 -> 660 ms;  k=8 -> 43883 ms (~44 s) through triggerMatchesKickoff. Not asserted as a timing.
//
// Covers: (1) a semantics table pinning the existing glob cases; (2) a differential check against a copy of
// the OLD regex translation (the oracle) over an exhaustive small-alphabet sweep; (3) a TIMING-FREE
// complexity guard: the DP cell count for the pathological input is exactly pieces x (len+1).
import { triggerGlobMatches, triggerMatchesKickoff } from "../dist/sessions/project-memory-recall.js";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// Oracle: verbatim copy of the pre-fix translation.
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

// (1) semantics table: [glob, token, expected]
const table = [
  ["packages/web/src/App.tsx", "packages/web/src/App.tsx", true],
  ["packages/web/src/App.tsx", "packages/web/src/app.tsx", false],      // case sensitive
  ["packages/web/src/App.tsx", "xpackages/web/src/App.tsx", false],     // anchored start
  ["packages/web/src/App.tsx", "packages/web/src/App.tsxx", false],     // anchored end
  ["packages/web/src/App.tsx", "packages/web/src/AppXtsx", false],      // `.` is literal
  ["packages/*/src", "packages/web/src", true],
  ["packages/*/src", "packages/a/b/src", false],                        // `*` stops at `/`
  ["packages/*", "packages/web/x", false],
  ["packages/*", "packages/", true],                                    // `*` may be empty
  ["packages/**", "packages/a/b/c.ts", true],                           // `**` crosses `/`
  ["packages/**", "packages/", true],
  ["packages/**", "packages", false],
  ["**/db.ts", "db.ts", true],                                          // `**/` optional
  ["**/db.ts", "a/b/db.ts", true],
  ["**/db.ts", "a/b/xdb.ts", false],
  ["a/**/b", "a/b", true],
  ["a/**/b", "a/x/y/b", true],
  ["a/**/b", "a/xb", false],
  ["a**b", "a/x/b", true],                                              // `**` not at segment start: plain `.*`
  ["a**b", "ab", true],
  ["a/**b", "a/x/yb", true],                                            // slashBefore only: plain `.*`
  ["a**/b", "ax/y/b", true],                                            // slashAfter only: plain `.*`
  ["*.ts", "src/db.ts", true],                                          // bare `*` auto-prefixed `**/`
  ["*.ts", "db.ts", true],
  ["*.ts", "src/db.tsx", false],
  ["*.ts", "a/b/c.ts", true],
  ["src/*.ts", "src/a/b.ts", false],                                    // has `/`: not auto-prefixed
  ["a/?/c", "a/b/c", true],
  ["a/?/c", "a//c", false],                                             // `?` is never `/`
  ["a/?/c", "a/bb/c", false],
  ["a?c", "a/c", false],
  ["a.b+c", "a.b+c", true],                                             // regex metachars are literal
  ["a.b+c", "aXb+c", false],
  ["(a)|[b]{1}^$\\", "(a)|[b]{1}^$\\", true],
  ["a.b", "a.b/", false],
  ["", "", true],
  ["", "a", false],
  ["***", "a/b", true],                                                 // `**` then `*`
  ["a*", "a\nb", true],                                                 // `[^/]*` accepts a newline...
  ["a**", "a\nb", false],                                               // ...while `.*` does not
  ["a*", "a\u2028b", true],                                             // U+2028/U+2029 are line terminators for `.`
  ["a*", "a\u2029b", true],                                             //   but ordinary chars for `[^/]`
  ["a**", "a\u2028b", false],
  ["a**", "a\u2029b", false],
  ["a?b", "a\u2028b", true],
  ["a?b", "a\u2029b", true],
  ["a/**/b", "a/x\u2028y/b", false],                                    // `**/` cannot span a line terminator
  ["a/**/b", "a/x\u2029y/b", false],
  ["**/b", "\u2028/b", false],                                          // U+2028 right before the `/` of `**/`
  ["**/b", "x\u2028/b", false],
];
for (const [g, t, want] of table) {
  const got = triggerGlobMatches(g, t);
  check(`table ${JSON.stringify(g)} ~ ${JSON.stringify(t)} = ${want}`, got === want);
  check(`  oracle agrees for ${JSON.stringify(g)} ~ ${JSON.stringify(t)}`, oldRe(g).test(t) === want);
}
check("triggerMatchesKickoff end-to-end still matches", triggerMatchesKickoff("packages/web/**", "see (packages/web/src/App.tsx)."));
check("triggerMatchesKickoff end-to-end non-match", !triggerMatchesKickoff("packages/web/**", "see packages/daemon/x.ts"));

// (2) differential sweep: every glob up to length 5 over a metachar-rich alphabet vs every token up to length 5.
const gAlpha = ["a", "b", "/", "*", "?", "."];
const tAlpha = ["a", "b", "/", ".", "\n"];
const gen = (alpha, max) => { let out = [""]; let layer = [""]; for (let l = 0; l < max; l++) { layer = layer.flatMap((s) => alpha.map((c) => s + c)); out = out.concat(layer); } return out; };
const globs = gen(gAlpha, 5); const tokens = gen(tAlpha, 5);
let diffs = 0; let first = null;
for (const g of globs) { const re = oldRe(g); for (const t of tokens) {
  if (re.test(t) !== triggerGlobMatches(g, t)) { diffs++; first ??= [g, t]; }
} }
check(`differential vs old regex: ${globs.length} globs x ${tokens.length} tokens, ${diffs} diffs${first ? ` (first ${JSON.stringify(first)})` : ""}`, diffs === 0);

// (3) timing-free complexity guard.
const k = 40; const n = 400;
const glob = "x/" + "a*".repeat(k) + "b"; const token = "x/" + "a".repeat(n);
const stats = { steps: 0 };
const res = triggerGlobMatches(glob, token, stats);
const pieces = 2 + 2 * k + 1;
check("pathological many-star input does not match", res === false);
check(`steps (${stats.steps}) == pieces(${pieces}) x (len+1)(${token.length + 1})`, stats.steps === pieces * (token.length + 1));
check("steps within a polynomial-linear bound", stats.steps <= pieces * (token.length + 1));

if (failures) { console.error(`${failures} FAILED`); process.exit(1); }
console.log("ALL PASS");

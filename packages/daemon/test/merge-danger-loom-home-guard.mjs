import "./_guard.mjs"; // prod-guard: arms the Db backstop (LOOM_TEST=1) — no daemon/Db used below, pure source scan
// STANDING GUARD (card a3237a52) — sibling of `createworktree-loom-home-guard.mjs` (read its header for the
// full reasoning and its named gaps; this one reuses the same predicate shape, it does not restate it).
// A test file that calls the REAL production `mergeBranch(` or `enterMergeDangerWindow(` writes a latch under
// `<LOOM_HOME>/merge-danger-latches` (git/merge-danger-window.ts → merge-danger-latch.ts). `paths.ts` reads
// LOOM_HOME at module load (the first `../dist/` import), so a BARE `node test/x.mjs` run with no temp
// LOOM_HOME in force writes into the owner's REAL ~/.loom. Harmless under the harness (it gives each child a
// temp home), which is exactly why nothing else notices it.
//
// WHAT THIS ASSERTS — every `packages/daemon/test/*.mjs` whose comment-stripped text contains a real
// `mergeBranch(` / `enterMergeDangerWindow(` CALL must satisfy ONE of
//   (a) a `useOwnLoomHome(` call or `process.env.LOOM_HOME =` assignment appears textually BEFORE the first
//       `../dist/` import, AND no STATICALLY-imported local `./_*.mjs` helper (transitively) hides an
//       unguarded TOP-LEVEL `../dist/` import (a hoisted static import beats any ordering in this file); OR
//   (b) a `requireHermeticEnv(` call appears textually BEFORE the first such call.
// NO ALLOWLIST — fix the file (`useOwnLoomHome("<prefix>-")` + `requireHermeticEnv()` above the dist import).
//
// GAPS, NAMED: PRESENCE + textual order only, not the VALUE of LOOM_HOME; DIRECT callers only — a test that
// reaches mergeBranch solely through a service/helper call with no `mergeBranch(` text of its own is not
// scanned (the helper itself is, if it is a test-dir `.mjs` that calls it); a dynamic `import("./_x.mjs")`
// of a local helper is not chased; the quote tracker ignores template-literal content.
// This guard's own source is excluded from the scan.
//
// Run: node packages/daemon/test/merge-danger-loom-home-guard.mjs (no build needed — pure source-text scan)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./_strip-comments.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SELF = path.basename(fileURLToPath(import.meta.url));

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const CALL_RE = /\b(?:mergeBranch|enterMergeDangerWindow)\s*\(/;
// Two shapes: a literal `../dist/` specifier, or the `path.join(__dirname, "..", "dist", …)` +
// `pathToFileURL` form (merge-solo-squash-merge-step-identity-fallback.mjs) — either is "the dist import".
const DIST_IMPORT_RE = /(?:(?:import\s*\(|from\s*|import\s+)["']\.\.\/dist\/|["']\.\.["']\s*,\s*["']dist["'])/;
const HOME_SET_RE = /\buseOwnLoomHome\s*\(|process\.env\.LOOM_HOME\s*=(?!=)/;
const HERMETIC_RE = /\brequireHermeticEnv\s*\(/;
const LOCAL_HELPER_IMPORT_RE = /\b(?:import|export)\s+(?:[^;()'"]*\bfrom\s+)?["'](\.\/_[^"']+\.mjs)["']/g;

function depthAt(text, index) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < index && i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") depth--;
  }
  return depth;
}

function firstTopLevelMatch(text, re) {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  for (const m of text.matchAll(g)) {
    if (depthAt(text, m.index) === 0) return m.index;
  }
  return -1;
}

function localHelperSpecs(text) {
  const specs = [];
  for (const m of text.matchAll(LOCAL_HELPER_IMPORT_RE)) specs.push(m[1]);
  return specs;
}

function helperHasUnguardedTopLevelDistImport(helperPath, seen) {
  if (seen.has(helperPath)) return false;
  seen.add(helperPath);
  let raw;
  try { raw = fs.readFileSync(helperPath, "utf8"); } catch { return false; }
  const t = stripComments(raw);
  const distIdx = firstTopLevelMatch(t, DIST_IMPORT_RE);
  if (distIdx >= 0) {
    const setIdx = firstTopLevelMatch(t, HOME_SET_RE);
    if (!(setIdx >= 0 && setIdx < distIdx)) return true;
  }
  for (const spec of localHelperSpecs(t)) {
    if (helperHasUnguardedTopLevelDistImport(path.join(path.dirname(helperPath), spec), seen)) return true;
  }
  return false;
}

/** @returns {"n/a"|"pass-a"|"pass-b"|"fail"} verdict for ONE file's raw text (`baseDir` enables the helper chase). */
export function classify(raw, baseDir) {
  const t = stripComments(raw);
  const call = t.search(CALL_RE);
  if (call < 0) return "n/a";
  const hiddenUnsafeHelper = !!baseDir && localHelperSpecs(t).some((spec) =>
    helperHasUnguardedTopLevelDistImport(path.join(baseDir, spec), new Set()));
  if (!hiddenUnsafeHelper) {
    const dist = t.search(DIST_IMPORT_RE);
    const set = t.search(HOME_SET_RE);
    if (set >= 0 && dist >= 0 && set < dist) return "pass-a";
  }
  const herm = t.search(HERMETIC_RE);
  if (herm >= 0 && herm < call) return "pass-b";
  return "fail";
}

// ── (control) synthetic fixtures — each MUST classify as stated, or the predicate cannot be trusted ──────
const IMPORT = `const { mergeBranch } = await import("../dist/git/worktrees.js");\nawait mergeBranch(r, b);\n`;
const IMPORT2 = `const { enterMergeDangerWindow } = await import("../dist/git/merge-danger-window.js");\nenterMergeDangerWindow(r);\n`;
const ctl = (label, src, want, baseDir) => check(`(control) ${label} → ${want}`, classify(src, baseDir) === want);
ctl("harness-only shape (sets nothing, dist import + mergeBranch call)", IMPORT, "fail");
ctl("harness-only shape, enterMergeDangerWindow call", IMPORT2, "fail");
ctl("useOwnLoomHome before the dist import", `useOwnLoomHome("x-");\n${IMPORT}`, "pass-a");
ctl("useOwnLoomHome AFTER the dist import (order matters)", `${IMPORT}useOwnLoomHome("x-");\n`, "fail");
ctl("`==` comparison is not an assignment", `if (process.env.LOOM_HOME == null) {}\n${IMPORT}`, "fail");
ctl("requireHermeticEnv before the call (form b)", `requireHermeticEnv({ port: true });\n${IMPORT}`, "pass-b");
ctl("mergeBranch named only in a comment → not in scope", `// mergeBranch( is mentioned\nconst x = 1;\n`, "n/a");

const helperCtlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdw-guard-helper-ctl-"));
try {
  fs.writeFileSync(path.join(helperCtlDir, "_unsafe-helper.mjs"),
    'export const { x } = await import("../dist/git/worktrees.js");\n');
  ctl("hidden top-level dist import in a STATICALLY-imported helper beats this file's own useOwnLoomHome",
    `import { x } from "./_unsafe-helper.mjs";\nuseOwnLoomHome("x-");\n${IMPORT}`, "fail", helperCtlDir);
} finally {
  fs.rmSync(helperCtlDir, { recursive: true, force: true });
}

// ── the real corpus ─────────────────────────────────────────────────────────────────────────────────────
const tally = { "n/a": 0, "pass-a": 0, "pass-b": 0, fail: 0 };
const offenders = [];
for (const f of fs.readdirSync(TEST_DIR).filter((n) => n.endsWith(".mjs") && n !== SELF)) {
  const v = classify(fs.readFileSync(path.join(TEST_DIR, f), "utf8"), TEST_DIR);
  tally[v]++;
  if (v === "fail") offenders.push(f);
}
check(`(population) the scan saw real mergeBranch/enterMergeDangerWindow callers (${tally["pass-a"] + tally["pass-b"] + tally.fail}; tally ${JSON.stringify(tally)})`,
  tally["pass-a"] + tally["pass-b"] + tally.fail >= 20);
check(`every test that calls mergeBranch(/enterMergeDangerWindow( sets a temp LOOM_HOME before the dist import, or requireHermeticEnv()s before the call${offenders.length ? ` — OFFENDERS: ${offenders.join(", ")} (add useOwnLoomHome("<prefix>-") + requireHermeticEnv() above the ../dist import; do NOT allowlist)` : ""}`,
  offenders.length === 0);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);

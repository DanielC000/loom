import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1) — pure source scan, no daemon/Db
// STANDING GUARD (card 7080d68c) — simple-git is constructed ONLY in git/bounded.ts, the one place that limits
// what a git call may print. An instance built elsewhere collects a child's whole output without a limit.
//
// WHAT THIS ASSERTS (source TEXT, comment-stripped): no other `packages/daemon/src/**/*.ts` file calls
// `simpleGit(`, imports a VALUE named `simpleGit` / `gitP` / a default / a namespace from "simple-git", or loads
// it at run time (`require`, `import()`, `createRequire`). `import type` is free. NOT covered: any other unbounded collector (a child process,
// an HTTP answer, a file), and a re-export of `simpleGit` through bounded.ts itself.
//
// Run: node packages/daemon/test/simple-git-construction-guard.mjs (no build needed)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./_strip-comments.mjs";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const HOME = "git/bounded.ts";

function violations(source) {
  const text = stripComments(source);
  const found = [];
  if (/(?<![\w$.])simpleGit\s*\(/.test(text)) found.push("calls simpleGit(");
  for (const m of text.matchAll(/\b(?:import|export)\s+(type\s+)?([\w$*\s{},]*?)\s*from\s*["']simple-git["']/g)) {
    if (m[1]) continue;
    const named = /\{([^}]*)\}/.exec(m[2])?.[1] ?? "";
    if (m[2].replace(/\{[^}]*\}/, "").replace(/[,\s]/g, "") !== "") found.push("imports simple-git's default or namespace");
    if (named.split(",").some((s) => /^\s*(simpleGit|gitP|default)\b/.test(s))) found.push("imports a simple-git factory");
  }
  // Any call given only the module's name: `require(`, `import(`, `createRequire(x)(` and its alias.
  if (/[\w$)\]]\s*\(\s*["']simple-git(?:\/[^"']*)?["']\s*\)/.test(text)) found.push("loads simple-git at run time");
  return found;
}

let failed = 0;
const check = (name, ok, detail = "") => { if (ok) console.log(`ok   ${name}`); else { failed++; console.log(`FAIL ${name}${detail && `\n     ${detail}`}`); } };

for (const bad of [
  `const g = simpleGit(dir);`,
  `import { simpleGit as make } from "simple-git";`,
  `import make from "simple-git";`,
  `import * as sg from "simple-git";`,
  `const { simpleGit: make } = await import("simple-git");`,
  `export { simpleGit } from "simple-git";`,
  `import { gitP } from "simple-git";`,
  `const sg = createRequire(import.meta.url)("simple-git");`,
]) check(`(self) flagged: ${bad}`, violations(bad).length > 0);
for (const good of [
  `import type { SimpleGit } from "simple-git";`,
  `import { GitError, type SimpleGit } from "simple-git";`,
  `const g = boundedSimpleGit(dir, 1000);`,
  `// simpleGit(dir) is what this replaces`,
]) check(`(self) allowed: ${good}`, violations(good).length === 0, violations(good).join("; "));

const files = fs.readdirSync(SRC, { recursive: true }).map((f) => String(f).replace(/\\/g, "/")).filter((f) => f.endsWith(".ts"));
check("the scan sees the source tree and the home module's own construction", files.length > 100 && violations(fs.readFileSync(path.join(SRC, HOME), "utf8")).length > 0, `${files.length} files`);
const bad = files.filter((f) => f !== HOME).flatMap((f) => violations(fs.readFileSync(path.join(SRC, f), "utf8")).map((v) => `${f}: ${v}`));
check(`only ${HOME} constructs simple-git`, bad.length === 0, bad.join("\n     "));

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);

// Census of every `#[test]` / `#[tokio::test]` fn under crates/ against rustRefProblem.  node judge/runs/5ed7a04b/census.mjs  (repo root)
import fs from "node:fs";
import path from "node:path";
import { cleanLines, rustRefProblem } from "../../tools/rust-tests.mjs";

const root = process.cwd();
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "target" ? [] : walk(path.join(d, e.name))) : e.name.endsWith(".rs") ? [path.join(d, e.name)] : []));
const reasons = new Map();
let total = 0, accepted = 0, underSrcTests = 0, underSrcTestsAccepted = 0;
for (const f of walk(path.join(root, "crates"))) {
  const rel = path.relative(root, f).replaceAll("\\", "/");
  const lines = cleanLines(fs.readFileSync(f, "utf8"));
  lines.forEach((l, i) => {
    const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/.exec(l);
    if (!m) return;
    let isTest = false;
    for (let k = i - 1; k >= 0; k--) { const t = lines[k].trim(); if (t === "") continue; if (!t.startsWith("#[")) break; if (/^#\[(?:tokio::)?test\b/.test(t)) isTest = true; }
    if (!isTest) return;
    total++;
    const why = rustRefProblem(root, rel, m[1]);
    const under = /\/src\/(?:.*\/)?tests\//.test(rel);
    if (under) underSrcTests++;
    if (!why) { accepted++; if (under) underSrcTestsAccepted++; return; }
    const key = why.replace(/^[^:]*::\w+: /, "").replace(/^`fn \w+` /, "").slice(0, 70);
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  });
}
console.log(`tests=${total} accepted=${accepted} refused=${total - accepted} under src/**/tests/: ${underSrcTestsAccepted}/${underSrcTests} accepted`);
for (const [k, n] of [...reasons].sort((a, b) => b[1] - a[1])) console.log(`  ${n}  ${k}`);

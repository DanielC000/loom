// Fail proofs for lib/raw-compare.mjs: each broken candidate must be refused, with a report line and a non-empty diff that name the problem.
// Usage: node judge/tools/raw-compare-selftest.mjs   (exit 0: every proof holds)
import { compareRaw } from "../lib/raw-compare.mjs";

const ID1 = "11111111-1111-4111-8111-111111111111", ID2 = "22222222-2222-4222-8222-222222222222";
const ref = [["a", `{"x":1,"y":2,"id":"${ID1}"}`], ["b", `{"k":true}`]];
const cases = [
  ["same rows, other ids", ref.map(([n, t]) => [n, t.replace(ID1, ID2)]), (r) => r.ok && r.diff === ""],
  ["keys reordered", [["a", `{"y":2,"x":1,"id":"${ID2}"}`], ref[1]], (r) => !r.ok && r.report[0].startsWith("RAW-DIFFER  a") && r.diff.length > 0],
  ["row renamed", [["a", ref[0][1]], ["c", ref[1][1]]], (r) => !r.ok && r.report[1].startsWith("RAW-DIFFER  b") && r.report[1].includes("named c") && /\bb\b/.test(r.diff) && /\bc\b/.test(r.diff)],
  ["candidate row missing", [ref[0]], (r) => !r.ok && r.report.includes("RAW-MISSING b") && r.diff.length > 0],
  ["candidate row extra", [...ref, ["c", "{}"]], (r) => !r.ok && r.report.includes("RAW-EXTRA   c") && r.diff.length > 0],
];
let bad = 0;
for (const [name, cand, expect] of cases) {
  const r = compareRaw(ref, cand);
  const ok = expect(r);
  if (!ok) bad++;
  console.log(`${ok ? "OK  " : "BAD "} ${name}: ${r.report.join(" | ")}`);
}
process.exit(bad ? 1 : 0);

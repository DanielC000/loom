// Checks request-cargo-r2.json (or the file given as the first argument): it validates as a request, every expectTests entry is selected by some testFilter (a substring, as cargo test filters),
// and every expectTests entry names a real `fn` in the module file it points at.
// Usage (from the repo root): node judge/runs/14015517/check-request.mjs
import fs from "node:fs";
import { validateRequest } from "../../ci/request.mjs";

const req = JSON.parse(fs.readFileSync(process.argv[2] ?? "judge/runs/14015517/request-cargo-r2.json", "utf8"));
const files = {
  "current_plan::neutralise::tests": "crates/loom-contract/src/current_plan/neutralise/tests.rs",
  "current_plan::tests": "crates/loom-contract/src/current_plan/tests.rs",
};
const problems = [...validateRequest(req)];
for (const test of req.expectTests) {
  if (!req.testFilter.some((f) => test.includes(f))) problems.push(`not selected by any testFilter: ${test}`);
  const at = test.lastIndexOf("::");
  const file = files[test.slice(0, at)];
  if (!file) problems.push(`no source file known for the module of ${test}`);
  else if (!fs.readFileSync(file, "utf8").includes(`fn ${test.slice(at + 2)}(`)) problems.push(`no such test fn: ${test}`);
}
if (new Set(req.expectTests).size !== req.expectTests.length) problems.push("duplicate expectTests entry");
if (req.expectTests.length > 16 || req.testFilter.length > 8) problems.push("over the 16 expectTests / 8 testFilter limits");
console.log(problems.length === 0 ? `request ok: ${req.expectTests.length} expectTests, ${req.testFilter.length} filters, all selected and all real` : problems.join("\n"));
process.exit(problems.length === 0 ? 0 : 1);

// Usage: node judge/runs/3fcfb786-r2/check-cargo-logs.mjs <collected-dir> <request.json>
// A --tree collect has no snapshot to plan from, so it skips the cargo-log checks collect.mjs runs under --snapshot. This runs them (cargo-log.mjs, the same code) on a collected folder's cargo logs
// against the request's expectTests, and prints each job's totals and failed test names. Exit 1 on any problem.
import fs from "node:fs";
import path from "node:path";
import { cargoFailedTests, cargoLogProblems, cargoTotals } from "../../ci/cargo-log.mjs";

const [dir, requestFile] = process.argv.slice(2);
if (!dir || !requestFile) { console.error("usage: check-cargo-logs.mjs <collected-dir> <request.json>"); process.exit(2); }
const request = JSON.parse(fs.readFileSync(path.resolve(requestFile), "utf8"));
let bad = 0;
for (const sub of fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && /-cargo$/.test(d.name))) {
  const name = sub.name.replace(/^judge-/, "");
  const text = fs.readFileSync(path.join(dir, sub.name, `${name}.txt`), "utf8");
  const expected = request.expectOses === undefined || request.expectOses.includes(name.split("-")[0]) ? request.expectTests : [];
  const problems = cargoLogProblems(text, expected);
  const t = cargoTotals(text);
  console.log(`${name}: ${t ? `${t.passed} passed, ${t.failed} failed, ${t.ignored} ignored` : "no test result"}; failedTests=${cargoFailedTests(text).join(",") || "none"}; expectTests=${(request.expectTests ?? []).join(",")}; ${problems.length ? `PROBLEMS: ${problems.join(" | ")}` : "no problems"}`);
  bad += problems.length;
}
console.log(bad ? "FAILED" : "all clean");
process.exit(bad ? 1 : 0);

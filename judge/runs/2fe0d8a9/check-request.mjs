// Checks a cargo request JSON: at most 8 testFilter, at most 16 expectTests, every expectTests entry selected by at least one filter (cargo's filter is a
// substring of the full test path), and every entry's function present as `fn <name>` under crates/.
//   node judge/runs/2fe0d8a9/check-request.mjs [request.json]     (cwd = the repo root; default request-cargo-1.json beside this file)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] ?? path.join(here, "request-cargo-1.json");
const request = JSON.parse(fs.readFileSync(file, "utf8"));
const problems = [];
if (request.testFilter.length > 8) problems.push(`${request.testFilter.length} testFilter entries (max 8)`);
if (request.expectTests.length > 16) problems.push(`${request.expectTests.length} expectTests entries (max 16)`);

const sources = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith(".rs")) sources.push(fs.readFileSync(full, "utf8"));
  }
};
walk("crates");
const all = sources.join("\n");

for (const test of request.expectTests) {
  if (!request.testFilter.some((filter) => test.includes(filter))) problems.push(`not selected by any filter: ${test}`);
  const name = test.split("::").pop();
  if (!new RegExp(`fn ${name}\\b`).test(all)) problems.push(`no \`fn ${name}\` under crates/: ${test}`);
}
for (const filter of request.testFilter) {
  if (!request.expectTests.some((test) => test.includes(filter))) problems.push(`filter selects none of the expected tests: ${filter}`);
}
if (new Set(request.expectTests).size !== request.expectTests.length) problems.push("a duplicate expectTests entry");

if (problems.length) {
  console.log(problems.join("\n"));
  process.exit(1);
}
console.log(`ok: ${request.testFilter.length} filters, ${request.expectTests.length} expected tests, each selected by a filter and defined in crates/`);

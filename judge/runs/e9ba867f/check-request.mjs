// node judge/runs/e9ba867f/check-request.mjs <test log> <request>
// A cargo test filter selects a test whose full path contains it. Checks, against the tests the log shows passing, that every expectTests entry is a
// passing test selected by one of the request's filters, and that every test of the card (every passing `resume::tests::fresh::` and
// `session_routes::tests::` test whose name starts with a_start, a_run_or or an_elevated) stays selected.
import fs from "node:fs";

const [logPath, requestPath] = process.argv.slice(2);
const all = [...new Set([...fs.readFileSync(logPath, "utf8").matchAll(/^test (\S+) \.\.\. ok$/gm)].map((m) => m[1]))];
const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
const selected = (name) => request.testFilter.some((f) => name.includes(f));
const resolve = (entry) => all.filter((n) => n === entry || n.endsWith(`::${entry}`));

let failed = 0;
const say = (ok, text) => {
  console.log(`${ok ? "OK  " : "FAIL"} ${text}`);
  if (!ok) failed++;
};

say(request.testFilter.length <= 8, `${request.testFilter.length} filters (at most 8)`);
say(request.expectTests.length <= 16, `${request.expectTests.length} expectTests (at most 16)`);
for (const entry of request.expectTests) {
  const hits = resolve(entry);
  say(hits.length === 1 && selected(hits[0]), `expected ${entry} is a passing test in the log and selected by a filter`);
}
const ours = all.filter((n) => n.startsWith("resume::tests::fresh::") || /^session_routes::tests::(a_start|a_run_or|an_elevated)/.test(n));
const lost = ours.filter((n) => !selected(n));
// expectTests is capped at 16; request-cargo-2 carries 16 of the card's 17 tests (the human-grant one rides on its filter), so the count check is "every test is selected".
say(ours.length >= request.expectTests.length && lost.length === 0, `${ours.length} tests of the card in the log, all selected${lost.length ? `; lost: ${lost.join(", ")}` : ""}`);
process.exit(failed ? 1 : 0);

// node judge/runs/7fe8ff98/check-request.mjs <test log> <request>
// A cargo test filter selects a test whose full path contains it. Checks, against the tests the log shows passing, that every expectTests entry is a
// passing test selected by one of the request's filters, and that every test of the card (every passing `resume::tests::stop::` and
// `session_routes::stop_tests::` test, and the store's wake-cancel test) is selected.
import fs from "node:fs";

const [logPath, requestPath] = process.argv.slice(2);
const all = [...new Set([...fs.readFileSync(logPath, "utf8").matchAll(/^test (\S+) \.\.\. ok$/gm)].map((m) => m[1]))];
const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
const selected = (name) => request.testFilter.some((f) => name.includes(f));

let failed = 0;
const say = (ok, text) => {
  console.log(`${ok ? "OK  " : "FAIL"} ${text}`);
  if (!ok) failed++;
};

say(request.testFilter.length <= 8, `${request.testFilter.length} filters (at most 8)`);
say(request.expectTests.length <= 16, `${request.expectTests.length} expectTests (at most 16)`);
for (const entry of request.expectTests) {
  const hits = all.filter((n) => n === entry);
  say(hits.length === 1 && selected(hits[0]), `expected ${entry} is a passing test in the log and selected by a filter`);
}
const ours = all.filter((n) => n.startsWith("resume::tests::stop::") || n.startsWith("session_routes::stop_tests::") || n.startsWith("wakes::tests::cancelling_a_sessions_wakes") || /^a_(hard|graceful)_stop_during_a_start_|^a_hard_stop_outranks_a_graceful_one_recorded|^a_start_that_fails_after_a_pending_stop/.test(n));
const lost = ours.filter((n) => !selected(n));
// expectTests is capped at 16 by the request validator, so it names a sample; every test of the card must still be selected by a filter.
say(ours.length >= request.expectTests.length && lost.length === 0, `${ours.length} tests of the card in the log, ${request.expectTests.length} expected, all selected${lost.length ? `; lost: ${lost.join(", ")}` : ""}`);
process.exit(failed ? 1 : 0);

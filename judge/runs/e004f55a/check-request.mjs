// node judge/runs/e004f55a/check-request.mjs <test log> <request> [<earlier request>...]
// A cargo test filter selects a test whose full path contains it. Checks, against the tests the log shows passing, that (1) every expectTests entry of the
// request is selected by one of its filters, and (2) every test an earlier request's expectTests named, and every test the extra filters below select,
// is still selected by the new request's filters.
import fs from "node:fs";

const [logPath, requestPath, ...earlierPaths] = process.argv.slice(2);
const all = [...new Set([...fs.readFileSync(logPath, "utf8").matchAll(/^test (\S+) \.\.\. ok$/gm)].map((m) => m[1]))];
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const request = read(requestPath);
const selected = (name) => request.testFilter.some((f) => name.includes(f));
const resolve = (entry) => all.filter((n) => n === entry || n.endsWith(`::${entry}`));
const extraFilters = ["the_settle_event", "a_stop_before", "a_deferred_", "question_cancel::"];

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
const earlier = new Set();
for (const p of earlierPaths) for (const e of read(p).expectTests) resolve(e).forEach((n) => earlier.add(n));
for (const f of extraFilters) all.filter((n) => n.includes(f)).forEach((n) => earlier.add(n));
const lost = [...earlier].filter((n) => !selected(n));
say(lost.length === 0, `${earlier.size} tests of the earlier requests and the extra filters stay selected${lost.length ? `; lost: ${lost.join(", ")}` : ""}`);
process.exit(failed ? 1 : 0);

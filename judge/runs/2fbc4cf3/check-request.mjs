// node judge/runs/2fbc4cf3/check-request.mjs <test log> <request>
// A cargo test filter selects a test whose full path contains it. Against the tests the log shows passing, this checks that (1) the request stays within
// the 8-filter and 16-expectTests limits, (2) every expectTests entry is exactly one passing test of the log and is selected by a filter, and (3) every
// passing test of this card's modules (`wake::`, `wakes::`, `resume::tests::unpark::`, `resume::tests::park_wake::`, and the claim_builder integration
// tests of the gate and tracker) is selected by some filter, so a Windows run executes all of them even where it asserts only a sample by name.
import fs from "node:fs";

const [logPath, requestPath] = process.argv.slice(2);
const log = fs.readFileSync(logPath, "utf8");
const all = [...new Set([...log.matchAll(/^test (\S+) \.\.\. ok$/gm)].map((m) => m[1]))];
const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
const selected = (name) => request.testFilter.some((f) => name.includes(f));
const resolve = (entry) => all.filter((n) => n === entry || n.endsWith(`::${entry}`));
const ours = [/^wake::/, /^wakes::/, /^resume::tests::unpark::/, /^resume::tests::park_wake::/, /^resume::tests::fresh::/,/^a_live_gate_refuses_a_managers_resume/, /^a_tracker_that_cannot_be_read/, /^a_manager_resume_and_a_park_wake/, /^a_worker_with_no_parent/];

let failed = 0;
const say = (ok, text) => {
  console.log(`${ok ? "OK  " : "FAIL"} ${text}`);
  if (!ok) failed++;
};

say(request.testFilter.length <= 8, `${request.testFilter.length} filters (at most 8)`);
say(request.expectTests.length <= 16, `${request.expectTests.length} expectTests (at most 16)`);
for (const entry of request.expectTests) {
  const hits = resolve(entry);
  say(hits.length === 1 && selected(hits[0]), `expected ${entry} is one passing test in the log and is selected by a filter`);
}
const mine = all.filter((n) => ours.some((re) => re.test(n.split("::").slice(-1)[0]) || re.test(n)));
const unselected = mine.filter((n) => !selected(n));
say(mine.length > 0, `${mine.length} passing tests of this card's modules are in the log`);
say(unselected.length === 0, `every one of them is selected by a filter${unselected.length ? `; not selected: ${unselected.join(", ")}` : ""}`);
process.exit(failed ? 1 : 0);

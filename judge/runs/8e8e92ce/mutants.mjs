// Production mutants of the cron next-fire (card 8e8e92ce). Run on the box inside the extracted tree (judge/runs/8e8e92ce/box-leg.sh):
//   node judge/runs/8e8e92ce/mutants.mjs [id ...]
// For each mutant: one exact one-line replacement in a source file (it must match once), the vector test, then the file is written back from its own bytes and the
// sha256 before and after is compared. A mutant is KILLED only when it compiled and the vector test then failed; a build error is reported as such and is no kill.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const NEXT = "crates/loom-contract/src/cron_next.rs";
const FIELDS = "crates/loom-contract/src/cron_fields.rs";
const ZONE = "crates/loom-contract/src/cron_zone.rs";
const TEST = ["test", "-j", "4", "--locked", "-p", "loom-contract", "--no-fail-fast", "--test", "cron_vectors", "--test", "cron_os_zone"];

const MUTANTS = [
  {
    id: "dom-dow-and-instead-of-or",
    file: NEXT,
    from: "restricted_dom && restricted_dow && (matched_dom || matched_dow)",
    to: "restricted_dom && restricted_dow && (matched_dom && matched_dow)",
    killer: 'rows with both a day of month and a weekday, e.g. "0 0 13 * 5"',
  },
  {
    id: "dst-gap-skip",
    file: NEXT,
    from: "if hours.has(hour - 1) {",
    to: "if false && hours.has(hour - 1) {",
    killer: 'a fire in the spring gap, e.g. "30 2 * * *" in Europe/Zurich and America/New_York',
  },
  {
    id: "last-day-of-month-off-by-one",
    file: NEXT,
    from: "dom.has_last && c.day == last_day_of_month(c)",
    to: "dom.has_last && c.day + 1 == last_day_of_month(c)",
    killer: 'rows "0 0 L * *", "0 0 L 2 *", "0 0 15,L * *"',
  },
  {
    id: "last-weekday-window-off-by-one",
    file: NEXT,
    from: "let in_last_week = c.day > last_day_of_month(c) - 7;",
    to: "let in_last_week = c.day > last_day_of_month(c) - 6;",
    killer: 'rows "0 0 * * 5L", "0 0 * * 7L", "0 0 * * 15L", "0 0 * * 99L", "0 0 * * 1,2L"',
  },
  {
    id: "sunday-7-not-folded-to-0",
    file: FIELDS,
    from: "stack.push(Value::Num(if unit == Unit::DayOfWeek { v % 7.0 } else { n }));",
    to: "stack.push(Value::Num(n));",
    killer: 'rows "0 0 * * 7", "* * * * 7,7", "* * * * fri-7"',
  },
  {
    id: "chain-resets-the-dst-marks",
    file: NEXT,
    from: "let mut date = self.current;",
    to: "let mut date = CronDate { dst_start: None, dst_end: None, ..self.current };",
    killer: "a chained row whose second or third fire is found with a mark carried over a DST hop",
  },
  {
    id: "os-zone-offset-sign-flipped",
    file: ZONE,
    from: "t.offset().fix().local_minus_utc() / 60",
    to: "-(t.offset().fix().local_minus_utc() / 60)",
    killer: "cron_os_zone: the OS offsets under each pinned TZ against the fixture's own transition table (Unix)",
  },
  {
    id: "date-range-checked-on-the-instant-not-the-local-reading",
    file: ZONE,
    from: "let local = ts.saturating_add(i64::from(zone.offset_minutes(ts)) * MINUTE_MS);",
    to: "let local = ts;",
    killer: 'the `e:"from"` rows: America/New_York from -8.64e15 and Asia/Kolkata from 8.64e15 - 2h',
  },
];

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
const wanted = process.argv.slice(2);
let survivors = 0;
for (const m of MUTANTS) {
  if (wanted.length && !wanted.includes(m.id)) continue;
  const original = readFileSync(m.file);
  const text = original.toString("utf8");
  if (text.split(m.from).length !== 2) {
    console.log(`MUTANT ${m.id}: the replacement matches ${text.split(m.from).length - 1} times, not once`);
    process.exit(2);
  }
  writeFileSync(m.file, text.replace(m.from, () => m.to));
  const run = spawnSync("cargo", TEST, { encoding: "utf8", maxBuffer: 1 << 28 });
  writeFileSync(m.file, original);
  const out = `${run.stdout}${run.stderr}`;
  const compiled = !/error(\[E\d+\])?: could not compile|^error\[/m.test(out);
  const failedTests = [...out.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((t) => t[1]);
  const differ = /rows differing: (\d+) \(failed checks: (\d+)\)/.exec(out);
  const first = /the first failed checks: \[\s*"([^\n]*)/.exec(out);
  const killed = compiled && failedTests.length > 0;
  if (!killed) survivors += 1;
  console.log(`MUTANT ${m.id}: ${killed ? "KILLED" : compiled ? "SURVIVED" : "DID-NOT-COMPILE"} exit=${run.status}`);
  console.log(`  predicted killer: ${m.killer}`);
  console.log(`  failing tests: ${failedTests.join(", ") || "none"}`);
  if (differ) console.log(`  rows differing: ${differ[1]}, failed checks: ${differ[2]}`);
  if (first) console.log(`  first: ${first[1].slice(0, 300)}`);
  console.log(`  restore: sha256 ${sha(original)} before, ${sha(readFileSync(m.file))} after, ${Buffer.compare(original, readFileSync(m.file)) === 0 ? "byte-identical" : "DIFFERENT"}`);
}
const clean = spawnSync("cargo", TEST, { encoding: "utf8", maxBuffer: 1 << 28 });
console.log(`RESTORED TREE: cron tests exit=${clean.status} (${/test result: ok/.test(clean.stdout) ? "all pass" : "NOT GREEN"})`);
console.log(`SURVIVORS=${survivors}`);
process.exit(survivors === 0 && clean.status === 0 ? 0 : 1);

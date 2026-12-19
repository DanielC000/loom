// Verdict of one mutant run, from the judge's exit status and stdout.
// A counted kill needs all of: exit 1, a scenario FAIL line in the exact shape lib/runner.mjs prints, run.mjs's "N/M scenarios green"
// summary, and an assertion (an `x` check line, not a boot or timeout one) under that line. The row-notes checker's own `FAIL [STRICT]`
// and `FAIL  <label>` lines, a boot crash, a teardown failure and a thrown exception (`!` lines only) are never kills. A run red ONLY by teardown
// (every `!` line a teardown one, no `x` line) is its own class, `inconclusive-teardown`: neither a kill nor a survivor.
// Same rule as classify() in the independent runner, so the two can share this module.
const SCENARIO_FAIL = /^FAIL {2}\S+ {2}.* {2}\(\d+ checks(?:, \d+ SKIPPED)?, \d+ms\)$/;
const SCENARIO_ANY = /^(PASS|PARTIAL|FAIL) {2}\S+ {2}/;
const SUMMARY = /^\d+\/\d+ scenarios green/;
const BOOT = /daemon not ready|daemon exited early/;
const SLOW = /timed out waiting|still pending after/;
const TEARDOWN_ERROR = /^! (?:teardown: daemon still reports \d+ stopped session|scenario left \d+ fake engine)/;

export function mutantVerdict({ status, stdout, mutant }) {
  const lines = (stdout ?? "").split("\n").map((l) => l.replace(/^\[shard \d+\] /, "").replace(/\r$/, ""));
  const redAt = lines.findIndex((l) => SCENARIO_FAIL.test(l));
  const firstRed = redAt >= 0 ? lines[redAt] : null;
  const hasSummary = lines.some((l) => SUMMARY.test(l));
  let end = redAt < 0 ? -1 : lines.findIndex((l, i) => i > redAt && (SCENARIO_ANY.test(l) || SUMMARY.test(l)));
  if (redAt >= 0 && end < 0) end = lines.length;
  const body = redAt >= 0 ? lines.slice(redAt + 1, end) : [];
  const checks = body.filter((l) => /^\s+x /.test(l)).map((l) => l.trim());
  const errors = body.filter((l) => /^\s+! /.test(l)).map((l) => l.trim());
  const why = (checks[0] ?? errors[0] ?? "").slice(0, 150);
  const assertion = checks.some((c) => !BOOT.test(c) && !SLOW.test(c));
  const teardownOnly = !checks.length && errors.length > 0 && errors.every((e) => TEARDOWN_ERROR.test(e)); // the scenario's own checks passed; only its teardown failed (a mutant run never retries it)
  let cls = "survived";
  if (status === 1) cls = !firstRed || !hasSummary ? "no-scenario-result" : assertion ? "killed" : teardownOnly ? "inconclusive-teardown" : "crash-or-error-only";
  const killed = cls === "killed";
  const notGolden = !!mutant.viaGolden && killed && !/^x golden /.test(why); // a contract mutant counts only when a golden comparison is the first failing check
  const ok = mutant.control || mutant.noop ? status === 0 : killed && !notGolden;
  return {
    class: cls, killed, notGolden, ok, firstRed, why,
    scenario: firstRed?.split("  ")[1] ?? null, check: checks[0]?.slice(2) ?? null, error: errors[0]?.slice(2) ?? null,
  };
}

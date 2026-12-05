// What a collected `cargo test` log proves. A filter that matches nothing, or a `#[cfg(windows)]` test on another OS, makes cargo exit 0 with no test run, so collect reads the log, not the exit code.

const RESULT = /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored/;
const TEST_LINE = /^test (\S+)(?: - should panic)? \.\.\. (ok|FAILED|ignored)\b/;
const BINARY_LINE = /^\s*Running .*[\\/]deps[\\/]([^\\/\s)]+?)(?:-[0-9a-f]+)?(?:\.exe)?\)\s*$/;
const DOCTEST_LINE = /^\s*Doc-tests (\S+)/;

/** The summed `test result:` totals of a log, or null when it holds none. */
export function cargoTotals(text) {
  const totals = { passed: 0, failed: 0, ignored: 0 };
  let seen = false;
  for (const line of text.split(/\r?\n/)) {
    const m = RESULT.exec(line);
    if (!m) continue;
    seen = true;
    totals.passed += Number(m[1]);
    totals.failed += Number(m[2]);
    totals.ignored += Number(m[3]);
  }
  return seen ? totals : null;
}

/** The full names of the tests a log shows FAILED. */
export const cargoFailedTests = (text) => text.split(/\r?\n/).map((l) => TEST_LINE.exec(l)).filter((m) => m?.[2] === "FAILED").map((m) => m[1]);

/** The reasons a cargo job's log may not be cited as a run of its tests; empty means it ran. A red run is NOT a problem here: a Windows-only mutant is judged killed by an expected test that FAILED, so that verdict is the log's EXIT= and failed names, not this check. An expected name is a test's whole path or its trailing `::`-segments (a leaf), never a substring, and a name that matches more than one distinct test, or the same path in more than one test binary (a `Running ... deps/<binary>-<hash>` header), is refused as ambiguous. */
export function cargoLogProblems(text, expectTests = []) {
  const problems = [];
  const totals = cargoTotals(text);
  if (!totals) problems.push("the log has no `test result:` line, so no test ran");
  else if (totals.passed + totals.failed === 0) problems.push("cargo ran 0 tests (a filter that matches nothing exits 0)");
  let bin = "";
  const tests = [];
  for (const l of text.split(/\r?\n/)) {
    const b = BINARY_LINE.exec(l) ?? DOCTEST_LINE.exec(l);
    if (b) { bin = b[1]; continue; }
    const m = TEST_LINE.exec(l);
    if (m) tests.push({ name: m[1], status: m[2], bin });
  }
  for (const want of expectTests) {
    const hits = tests.filter((t) => t.name === want || t.name.endsWith(`::${want}`));
    const names = [...new Set(hits.map((t) => `${t.bin ? `${t.bin}: ` : ""}${t.name}`))];
    if (names.length > 1) { problems.push(`expected test ${want} is ambiguous, it names ${names.length} tests: ${names.join(", ")}`); continue; }
    if (!hits.length) problems.push(`expected test ${want} never ran`);
    for (const t of hits) if (t.status === "ignored") problems.push(`expected test ${want}: ${t.name} is ignored, so it did not run`);
  }
  return problems;
}

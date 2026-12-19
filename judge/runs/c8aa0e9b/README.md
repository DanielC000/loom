# c8aa0e9b: the claude-version cancel test flake

`spawn::claude_version::tests::a_cancel_ends_a_probe_in_flight_...` failed once on the judgebox with "the fixture never wrote its pid" (card 4c51c012's first workspace run).

## The wait, and the cause

- The wait that expires is `crates/loom/src/spawn/testing.rs:84`, `started_pid`'s 30 s deadline over a 10 ms poll of the fixture's pid file, called from `claude_version/tests.rs:171`. It already waits on an observable, and 30 s is not short, so load alone was not the cause.
- The cause is Linux `ETXTBSY`. `fixture()` writes a shell script and the probe execs it at once. While a parallel test's `fork` still holds a copy of the script's write descriptor (between its fork and its exec), the exec fails with "text file busy". The probe then warns `prewarm failed ... it could not be started (ExecutableFileBusy)`, the fixture never runs, and no pid file is written. The cancel test only sees it as the pid timeout; its siblings see it as a missing version or pid file.
- Not shown: which sibling's fork held the descriptor in the original box failure (that log was not kept). The repro below shows the same message in the same module under load.

## Evidence (all on judgebox, `nice`, `LOOM_TEST_NO_SKIP=1`, CPU burners killed by captured pid; each log has TIP + env at its top)

| log | tip | what | result |
|---|---|---|---|
| `repro-1-exact.txt` | `03f41c0bb` (pre-fix code) | the cancel test alone, `--exact`, 6 burners | 0 of 50 failed |
| `repro-2-module.txt` | `03f41c0bb` (pre-fix code) | all of `spawn::claude_version::tests::` (siblings run in parallel), 12 burners, 420 s | **15 of 118 failed**: the cancel test's "never wrote its pid" twice, the rest in sibling tests; the flood test's log carries `ExecutableFileBusy` |
| `fixed-1-module.txt` | `c790a2ac5` (fix) | same loop and burners | 0 of 131 failed |
| `fixed-2-exact.txt` | `c790a2ac5` | the cancel test alone, 6 burners | 0 of 50 failed |
| `fmt.txt`, `clippy.txt`, `xtask.txt` | `c790a2ac5` | `cargo fmt --check`, `clippy -D warnings`, `cargo xtask ci` | all EXIT=0 |
| `test.txt` | `c790a2ac5` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` | EXIT=0, 4603 passed, 0 failed |

The pre-fix logs are the red run on the known-bad tree; the fix adds no assertion, so no mutant was made.
`repro-1` never failing is consistent with the cause: with no sibling test forking, nothing holds the descriptor.

## The fix

`fixture()` (unix) now dry-runs the script until an exec succeeds (`wait_until_executable`, `testing.rs`). Each script starts with `[ -z "$LOOM_FIXTURE_DRY_RUN" ] || exit 0`, so the dry run never reaches the fixture's body (no pid file). Once an exec succeeds no descriptor holder is left and none can appear, so the probe's exec cannot meet `ETXTBSY`. It retries only on `ExecutableFileBusy`, polls every 10 ms and fails after 30 s. It is a wait on the observable (a successful exec), not a longer sleep. The product probe is unchanged: it is not the defect, and a production claude binary is not freshly written.

## Not covered

- Windows and macOS: the change is `cfg(unix)`; the Windows fixture copies a built exe and never had this race. The Windows request below runs the same module there as a regression check; it has not been run.
- A box run proves 131 loops, not that the race is gone; it moved the observed rate from 15/118 to 0/131 under the same load.
- Other tests that write and exec a script of their own (not through `fixture()`) are not covered.

## Windows request

`request-windows-cargo.json` (mode `cargo`, package `loom`, filter `spawn::claude_version::tests::`, both cancel tests in `expectTests`, `expectOses: ["windows"]`, tag `c8aa0e9b-windows`). It passes `validateRequest` with no errors and plans a Windows and a Linux job. Judge code tip `c790a2ac58488b58a5291293f4604a37b92c95aa`; the Lead builds the snapshot and pushes.

**Windows result:** GitHub run 49518910078, snapshot `1b5750b60bb6fdd94edf0c4afc91124a6413baba`, ran on a TRIAL merge of tip `6c2c7c459` onto rust-port `69d72003e` (trial `c78cab788`). Windows: both expected tests ok, EXIT=0, 15 passed, 0 failed. Linux: EXIT=0, 12 passed (it does not run the Windows-only `.cmd` test). Collected with `--snapshot`; see `SUMMARY.txt` and `judge-windows-cargo/`, `judge-linux-cargo/`.

`leg.sh` / `loop.sh` are the box legs used (`sh judge/runs/c8aa0e9b/leg.sh <40-hex> loop module 400 12 420`, through `gated-run.mjs --remote judgebox`).

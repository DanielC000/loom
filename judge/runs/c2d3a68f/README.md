# Card c2d3a68f: write and consume the last-shutdown marker (P8-2 exit blocker)

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (it prints the leg's `COMMAND:` into the log); logs are scrubbed. Linux only. The Windows run is the Lead's: `windows-cargo-request.json` (workspace, 16 `expectTests`) and `windows-scenarios-request.json` are the two requests to push; both validate with `validateRequest` (`judge/ci/request.mjs`).

## Round 4 (current design): logs in this folder

The code tip the legs ran on is `3c4fde32a`. Round 4 gives the final flush an overall deadline (twice `WRITE_BOUND`), makes a boot read record its ticket, makes every test that is not about the bound use a 30 s `Coordinator::bounded`, and restates the exit bound as cutting EVERY blocking-pool job (docs, P8-5/P8-7 obligations).

| Log | What it shows |
| --- | --- |
| `fmt-4.txt`, `clippy-4.txt`, `xtask-4.txt` | EXIT=0 |
| `test-4.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` (the `COMMAND:` line is in the log): 2428 passed, 0 failed, 0 ignored, EXIT=0 |
| `scenario-4.txt` | `shutdown-marker-records-…` against the Rust binary: 1/1 green, 15 checks, 0 skipped |
| `mutants-6.txt` | m5830 and m5831, each with a control run: both KILLED by a failing assertion |

| id | Mutation | Killed by |
| --- | --- | --- |
| m5830 | the final flush has no overall deadline | `stopping::tests::requests_that_keep_arriving_cannot_keep_the_final_flush_going` (each write blocks a pool thread for 20 ms and asks for another stop; without the deadline the flush never ends and the test's own 30 s timeout fails the assertion) |
| m5831 | a boot read does not record its ticket | `shutdown_marker::tests::a_write_that_runs_after_a_newer_read_leaves_no_record` |

Not covered: the flush deadline is tested with a 100 ms bound, not the 1 s production one; the 5 s worst case from a signal is arithmetic over the bounds, not a measured run. Windows is the Lead's run.

## Round 3: `round3/`

The code tip the legs ran on is `e0b905af6` (code last changed at `8fb2cee15`; later commits are docs, this folder and logs). Its logs and `mutants.json` are in `round3/`. Round 3 serializes the marker file (lock, ticket, temp file + rename), bounds the process exit (`runtime::run`, 1 s), coalesces the final flush, and installs each signal handler on its own.

| Log | What it shows |
| --- | --- |
| `fmt-3.txt`, `clippy-3.txt`, `xtask-3.txt` | EXIT=0 |
| `test-3.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`: 2426 passed, 0 failed, 0 ignored, EXIT=0 |
| `scenario-3.txt` | `shutdown-marker-records-an-intentional-stop-with-its-reason-and-pid-and-the-next-boot-consumes-any-marker-valid-or-not` against the Rust binary: 1/1 green, 15 checks, 0 skipped (the log also carries the selftests `judge/run.mjs` runs first) |
| `mutants-5.txt` | m5822 to m5829, each with a control run of its test: all eight KILLED by a failing assertion |

Mutants (`mutants.json`):

| id | Mutation | Killed by |
| --- | --- | --- |
| m5822 | a write that runs late replaces a newer record | `shutdown_marker::tests::a_write_that_runs_late_never_replaces_a_newer_record` |
| m5823 | the record is written in place, not through a temp file and a rename | `shutdown_marker::tests::a_reader_never_sees_half_a_record_while_writers_replace_it` (a race: it caught it on the one run made, not on every possible run) |
| m5824 | a boot read that runs late deletes a newer record | `shutdown_marker::tests::a_read_that_runs_after_a_newer_write_leaves_that_record_alone` |
| m5825 | the exit waits for the blocking pool without a bound | `runtime::tests::the_exit_does_not_wait_for_blocking_work_longer_than_the_bound` (a blocking job parked on a channel that a helper thread closes after 8 s, so a missing bound shows as an exit slower than 5 s, not a hang) |
| m5826 | the flush writes every queued request | `stopping::tests::requests_queued_while_the_stop_is_held_up_leave_the_newest_and_write_only_it` |
| m5827 | the flush ends after one write, so a request during it is lost | `stopping::tests::a_request_that_arrives_during_the_final_write_is_recorded_after_it` |
| m5828 | a marker write is awaited without a bound | `stopping::tests::a_write_stuck_on_the_blocking_pool_is_bounded_and_the_stop_still_goes_through` (a blocking job parked on a channel the test closes afterwards; its own 30 s timeout turns the hang into a failed assertion) |
| m5829 | the flush writes nothing | `stopping::tests::a_route_a_signal_and_a_later_signal_leave_the_later_signals_marker` |

What the checks do not cover:

- `writes_waiting_behind_a_busy_file_…` runs 20 rounds of 8 writes behind a held lock; which one the pool starts first is not controlled, so it can pass on a bad build by luck. The deterministic cover for stale writes is m5822's test.
- No mutant was run for the per-handler install warning in `signals.rs`: nothing makes the OS refuse a handler, so that path is read, not run. The process exit bound is tested through `runtime::run`, not through the built binary.
- Not run: Windows (no cargo on this host; the Lead's run), and the scenario's SIGTERM leg is skipped on Windows by the scenario's design.
- `shutdown-marker-is-overwritten-by-a-signal-sent-while-an-earlier-stop-is-held-up-by-a-merge-in-flight` (card 0676103d) is not on this branch and has no Rust run; the behaviour it describes is the crate test `stopping::tests::a_route_stop_leaves_an_intentional_marker_and_a_signal_after_it_ends_the_wait_with_its_own_record`.

## Round 2 (the coordinator without the file serialization): `round2/`

Code tip `8200d1a46`: fmt, clippy, xtask, test (2416 passed), the scenario (15 checks), and mutants m5800-m5809 (`mutants.json` there; nine killed, m5802 killed after its test changed). Both fix-range reviews found that a timed-out write keeps running on the blocking pool, so an older record could land after a newer one, the bytes could interleave, and the exit was unbounded; round 3 closes that.

## Round 1 (the first design, a before-drain hook): `round1/`

The first design wrote the marker from a hook inside the gateway's graceful-shutdown future; both reviews found a second signal could drop it. That code is gone (`StopSignals`, `BeforeDrain`, `stopping::request`, `stopping::during_boot`), so the round 1 mutants m5760-m5779 and their logs are history only. `round1/` holds them: fmt, clippy, test (2395 passed), xtask, the scenario, and the mutants logs (`mutants-1.txt` m5760-m5777, `mutants-2.txt` m5778-m5779). m5778 was killed by the scenario's exit-wait timeout (the daemon never exited), not by an assertion on the marker's content. They ran at tips `0d208c1f0` and earlier.

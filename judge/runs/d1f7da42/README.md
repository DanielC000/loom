# d1f7da42: the fleet hub wired into the session recorder signals

Scope and verdicts: `docs/cutover-notes.md`, "`/ws/fleet`: the session delta wired into the daemon". Every leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, fresh `git archive`, nice 10). Every box leg ran from a foreground call.

## Round 1 (code tip `03bcfd3ef`, refused in review at `cfe6db8de`)

| Log | Result |
|---|---|
| `fmt-1`, `fmt-2` | EXIT=1 (rustfmt hunks; also an 8-argument `app_state`, replaced by `Live`) |
| `fmt-3`, `fmt-4`, `clippy-1`, `clippy-2` | EXIT=0 |
| `filtered-1` | RED: shutdown left `armed` true (fixed) |
| `filtered-2`, `test-1`, `xtask-1` | EXIT=0 (3656 passed) |
| `mutants-1`, `mutants-2` | m6661-m6672 killed; m6662 first survived (a badly formed mutant) and was redefined |

The review found two defects round 1 could not see: `start::build` made a strong registry/recorder cycle, so the store never closed on `main`'s path; and a served `/ws/fleet` socket held a whole `AppState` past the stop.

## Round 2 (the fix round; final code tip `147aacb63`)

| Log | Result |
|---|---|
| `fmt-5`, `filtered-3` | the first round-2 tip: fmt EXIT=1 (three hunks, applied by hand), filtered EXIT=0 |
| `redproof-cycle-1` | RED on the OLD `run_end.rs`/`start.rs`/`start/tests.rs` (`cfe6db8de`) laid over the new tree: `the_parts_start_build_makes_do_not_keep_the_store_open_once_they_are_dropped` FAILED at its 10 s bound |
| `redproof-socket-1`, `redproof-socket-2` | RED on the OLD `fleet.rs`/`listener/mod.rs`/`fleet_signals.rs`: `a_fleet_socket_connected_across_the_stop_...` FAILED after its 20 s wait for the 1001 close frame (`-2` at the final tip) |
| `mutants-3` (tip `7d946ce43`) | m6661-m6667, m6672, m6676 KILLED, each with a control |
| `mutants-4` | the batch the host's memory reaper stopped right after it started; a stub, no verdicts |
| `mutants-5`, `-6`, `-7` (tip `7d946ce43`) | m6668, m6669, m6670, m6671, m6673, m6675 KILLED; **m6674 SURVIVED**: it removed the stop from the graceful-shutdown future, and the test still passed because the stop after the serve returns also ends the pump (the graceful serve does not wait for an upgraded socket). The drain-time stop was therefore redundant and was REMOVED (`147aacb63`) |
| `mutants-8` (final tip) | m6674 REDEFINED to remove the stop at the end of the serve (the one that remains): KILLED |
| `fmt-6`, `fmt-7` | EXIT=0 (`fmt-7` at the final tip) |
| `filtered-4` | EXIT=0 at the final tip: 15 `session_feed`, 34 `boot_order`, 2 `fleet_signals`, 1 `the_boot_built_context` |
| `clippy-3`, `clippy-4` | EXIT=0 (`clippy-4` at the final tip) |
| `test-2`, `test-3` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`, 3659 passed, 0 failed (`test-3` at the final tip) |
| `xtask-2`, `xtask-3` | `cargo --locked xtask ci` EXIT=0 (`xtask-3` at the final tip) |

The mutants m6661-m6673 and m6675 were last run at `7d946ce43`; the only code change after it is the removal in `listener/mod.rs` (`147aacb63`), which none of them targets, and the full test, `filtered-4` and `mutants-8` ran at the final tip.

`request-cargo-2.json` is the Windows request (10 expected tests, accepted by `validateRequest`). Nothing ran on Windows from this seat.

## Round 3 (the final round after the fix-range review of `d1beab03b`; code tip `cdb165ea1`)

The review found the write of a frame in `pump` had no stop arm, so a pump blocked sending to a peer that never reads would not see the stop. The arm was added (the same 1 s bounded 1001 close), and the wording at `fleet.rs` and in cutover-notes was made true to it; the `boot_order.rs` comment and the cutover-notes drain wording were corrected (the drain call was removed in round 2); `EndFlush`'s doc says why it has no `closed` check.

| Log | Result |
|---|---|
| `fmt-8` | EXIT=0 |
| `filtered-5` | EXIT=0 but did not run the new test (it covers `session_feed` and the `loom` tests only) |
| `filtered-6` | EXIT=0 with `fleet::` added: 15 `session_feed`, 17 `fleet::tests` (including `a_pump_blocked_writing_to_a_peer_that_never_reads_still_ends_when_the_hub_stops`), 34 `boot_order`, 2 `fleet_signals`, 1 `the_boot_built_context` |
| `mutants-9` | m6688 KILLED (control ran=1 failed=0): the new test FAILS after its 30 s wait when the write-arm is replaced by a never-ready future; the diff is `m6688.diff.txt` |
| `clippy-5`, `xtask-4` | EXIT=0 |
| `test-4` | EXIT=0, 3660 passed, 0 failed (`LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`) |
| `win-w2-1/`, `win-w2-ws/` | the Windows runs of the Lead on `d1beab03b` (run 48293469763: windows and linux EXIT=0, 21 passed each; run 48293563100: the whole workspace on windows EXIT=0, 3631 passed), collected with `collect.mjs --tree 00ac8fc1190d15625d8f87667ac7445a84ace94d`; the committed bytes equal the downloaded ones (`cmp`, 6 of 6 files). They ran BEFORE this round's change, so they are evidence for `d1beab03b`, not for the final tip |

## Windows evidence at the final tip `b2fd5febc` (source tree `78e153564c0530b9226d5e93d72a51be5e6281d2`)

`request-cargo-3.json` is the request (it adds the new test). The Lead's runs, collected with `collect.mjs --tree 78e153564c0530b9226d5e93d72a51be5e6281d2` (a `--tree` run, so `SUMMARY.txt` says completeness is unchecked); the committed bytes equal the downloaded ones (`cmp`, 6 of 6 files):

| Dir | Run | Result |
|---|---|---|
| `win-w3-1/` | 48301772858 | `request-cargo-3`: windows EXIT=0 and linux EXIT=0, 22 passed each, 0 failed |
| `win-w3-ws/` | 48301873384 | the whole workspace on windows: EXIT=0, 3632 passed, 0 failed |

These are the final-tip Windows evidence. `win-w2-*` stays as evidence for `d1beab03b` only.

## Not covered

- No judge scenario: no Rust route reaches `session_changed` before the session start path lands (`ws-fleet-deltas` stays with it).
- `main.rs`'s own teardown sequence is mirrored by the tests, not run by one.
- `FleetSignals::shutdown`'s `hub.stop()` (the backstop for a cut-short serve) has no test of its own: the stop at the end of the serve already ends every pump in a serving test.

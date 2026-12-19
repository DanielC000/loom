# Card 263146cc (P8-5 3c-4a): the store session recorder and the per-manager worker cap queue

Scope and verdicts: `docs/decisions/263146cc-store-session-recorder-and-per-manager-cap-queue.md`; cutover notes: `docs/cutover-notes.md`, "the store session recorder and the per-manager cap queue". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout); the logs are scrubbed. This Windows host ran no cargo, and the Windows leg is the Lead's.

Two code commits: the recorder (`e7451e271`: `ExitRecord.intended`, the `kill_tree` flag, `StartError::is_transient`, `Store::session_record_exit` and `session_record_spawn_failure`, `StoreRecorder`, the host-memory probe) and the cap queue (`bf41c67ed`: `CapQueue`, `CapDrain`, `DrainSuppression`), each followed by rustfmt and clippy fix-ups (test files only).

## Legs

| Log | Tip | Result |
| --- | --- | --- |
| `fmt-1.txt` | `e7451e271` | RED, 6 rustfmt hunks in the recorder tests, applied by hand from the log |
| `clippy-1.txt` | `0f751a208` | RED, 9 errors: `unwrap`/`expect`/`panic` in helper functions of an integration test (the allow-in-tests setting covers `#[test]` bodies only); the helpers now return errors |
| `clippy-2.txt` | `22131af4a` | RED, 1 error: `SessionHandle` has no `Debug`, so `unwrap_err` did not compile in a test |
| `clippy-3.txt` | `a575beb70` | `cargo clippy --workspace --all-targets --locked -D warnings` EXIT=0 (recorder part) |
| `test-1.txt` | `a575beb70` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast` EXIT=0 (recorder part; `session_recorder`: 7 passed) |
| `fmt-2.txt` | `bf41c67ed` | RED, 5 rustfmt hunks in the cap queue files, applied by hand from the log |
| `clippy-4.txt` | `f2ab34ad7` | RED, 4 `cloned_ref_to_slice_refs` in the cap queue tests |
| `clippy-5.txt` | `1426c3381` | clippy EXIT=0 (both parts) |
| `test-2.txt` | `1426c3381` | test EXIT=0, 3173 tests ok, 0 failed, 0 ignored (both parts) |
| `mutants-1.txt`, `mutants-2.txt` | `0a3ea49ea` | m6401-m6415: every control green, 15 of 15 KILLED, each by a failing test (below) |

| `fmt-3.txt` | `123146d85` | RED, 1 rustfmt hunk in a drain test assertion, applied by hand |
| `fmt-4.txt` | `0b642bc9c` | `cargo fmt --all -- --check` EXIT=0 (the final tip) |
| `xtask-1.txt` | `0b642bc9c` | `cargo --locked xtask ci` EXIT=0 (the final tip) |
| `r2-fmt.txt`, `r2-clippy.txt`, `r2-test.txt`, `r2-xtask.txt` | `4d7639939` (the forward-merge of local `rust-port` with 3c-1, 3c-2 and `fdda7d4c`; the only conflict was `crates/loom/Cargo.toml`) | all four EXIT=0; test: 3268 ok, 0 failed, `LOOM_TEST_NO_SKIP=1`; every `expectTests` name of both requests prints `... ok` in `r2-test.txt`. Mutants not re-run: the merge changed no code under them |
| `r3-fmt.txt` | `1beff76eb` | RED, 2 rustfmt hunks in the new recorder tests, applied by hand |
| `r3-fmt-2.txt`, `r3-clippy.txt`, `r3-test.txt`, `r3-xtask.txt` | `1342ea13c` (the fix round: `RecorderSignals`, the queued-write race tests, the empty review id, the re-mark and the probe doc) | all four EXIT=0; test: 3276 ok, 0 failed, `LOOM_TEST_NO_SKIP=1`; every `expectTests` name of both requests prints `... ok` in `r3-test.txt` |
| `r3-mutants-1.txt` | `1342ea13c` | `mutants-r3.json` m6451-m6456, every control green, 6 of 6 KILLED (below) |
| `r3-mutants-2.txt` | `1342ea13c` | m6405 again: its `old` text moved with the signals change, so its spec in `mutants.json` was rewritten to the new line; control green, KILLED by `the_exit_row_future_resolves_only_after_the_db_thread_has_answered` |
| `request-cargo-1.json`, `request-cargo-2.json` | | Windows + Linux requests: `loom-session` + `loom-store`, and `loom`; Lead to run them |

Clippy and test last ran at `1426c3381`. The commits after it change no source but one test's rustfmt layout (`0b642bc9c`), the mutant spec, and docs and evidence files; `fmt-4` and `xtask-1` cover the final tip. The Windows leg and the full judge are the Lead's.

## Mutants (ids m6401-m6415 used, 15; none returned)

| Id | Mutant | Killed by (a failing assertion, per the log) |
| --- | --- | --- |
| m6401 | `kill_tree` does not raise the intended flag | `tests_intended`: `an_exit_after_kill_tree_is_intended`, `a_kill_tree_of_a_root_with_no_pid_files_no_spawn_failure` (2 failed) |
| m6402 | a stop through the actor is not intended | `a_stop_clears_the_queue_kills_the_tree_and_ends_the_session` |
| m6403 | an intended kill of a root with no pid files a spawn failure | `a_kill_tree_of_a_root_with_no_pid_files_no_spawn_failure` |
| m6404 | `ExitPending` is not transient | `only_a_refusal_that_passes_is_transient` |
| m6405 | the recorder answers before its write ran | `the_exit_row_future_resolves_only_after_the_db_thread_has_answered` |
| m6406 | the exit writes are not one transaction | `the_exit_row_and_the_busy_clear_commit_in_one_transaction`, `the_last_error_and_the_event_commit_in_one_transaction` |
| m6407 | the spawn-failure event is filed under the session, not its parent | `a_spawn_failure_sets_the_last_error_and_files_the_event_under_the_parent` |
| m6408 | the id is released before the exit write ended | `an_id_stays_held_after_the_bound_until_the_slow_write_has_ended` |
| m6409 | a call whose actor died surfaces `ActorGone` | `a_call_whose_actor_dies_before_it_answers_gets_the_exited_answer_per_method` |
| m6410 | the MCP census ignores the registry clock | `a_later_session_of_the_same_id_neither_inherits_nor_loses_census_rows` |
| m6411 | the daemon's session config does not wire the memory probe | `the_daemons_session_config_wires_the_host_memory_probe` |
| m6412 | a requeued entry gets a new op id | the two requeue tests of `cap_queue::tests` (2 failed) |
| m6413 | the drain ignores a recycle's suppression | `a_suppressed_manager_is_not_drained_until_the_guard_drops` |
| m6414 | the first guard to drop lifts every suppression | `overlapping_suppressions_of_one_manager_end_one_at_a_time` |
| m6415 | an entry is reaped one millisecond late | `an_entry_is_reaped_at_exactly_the_ttl_by_every_kind_of_call_and_the_notifier_is_told` |

## Fix-round mutants (ids m6451-m6456 used, 6; none returned)

| Id | Mutant | Killed by |
| --- | --- | --- |
| m6451 | an exit that moved nothing signals the inbox | `an_exit_that_moved_nothing_signals_the_session_but_not_the_inbox` |
| m6452 | an exit that moved the state never signals the inbox | `an_exit_that_moved_the_state_signals_the_inbox_once_and_the_session_after_the_commit` |
| m6453 | a spawn failure signals before its commit | `a_spawn_failure_signals_the_session_after_its_commit` |
| m6454 | a failed spawn-failure write still signals | `a_failed_write_signals_nothing` |
| m6455 | the id is released while its exit write is still queued | `a_write_still_queued_past_the_bound_settles_failed_and_still_holds_the_id` (2 `still_queued` tests ran, 1 failed; `a_start_of_the_id_is_exit_pending_while_its_exit_write_is_still_queued_...` PASSED under this mutant: the seeded bug is in the post-bound hold, which that test never reaches) |
| m6456 | an empty review worker id is kept | `an_empty_review_id_is_no_review_id` |

`a_start_of_the_id_is_exit_pending_while_its_exit_write_is_still_queued_and_the_live_row_is_the_last` is not reached by `m6455`; `m6465` (below) is its mutant. Not covered by a mutant: the exit's `session_changed` after a row-less exit (`an_exit_of_a_session_with_no_row_signals_nothing` runs, no seeded bug).

## Closing round (r4: forward-merge of `f013074c3`, `m6465`, the re-mark pin)

| Log | Tip | Result |
| --- | --- | --- |
| `r4-fmt.txt` | `810eeb2fb` | RED, 1 rustfmt hunk in the new re-mark test, applied by hand |
| `r4-fmt-2.txt`, `r4-clippy.txt`, `r4-test.txt`, `r4-xtask.txt` | `24cc971a3` | all four EXIT=0; test: 3279 ok, 0 failed, `LOOM_TEST_NO_SKIP=1`; every `expectTests` name of the three requests prints `... ok` |
| `r4-mutants.txt` | `24cc971a3` | `mutants-r4.json`, control green, `m6465` (a dead session with a pending write is no `ExitPending`) KILLED by `a_start_of_the_id_is_exit_pending_while_its_exit_write_is_still_queued_and_the_live_row_is_the_last` |

## Windows leg W5 (the Lead's, on the tip `167324202`, tree `3fa626e2f`)

Collected by `judge/ci/collect.mjs <download> win-w5-<n> --tree 3fa626e2f...` from the Lead's three runs; the committed blobs of the collected files are identical to the downloads (`git hash-object --path=<file> <download>` equals the staged blob, 12 of 12; a Windows working copy carries this tree's CRLF, so `cmp` on the checkout differs by line endings only). Each EXIT is the job's own.

| Run | Request | Windows | Linux | `expectTests` ok (Windows, Linux) |
| --- | --- | --- | --- | --- |
| `win-w5-1` (48058300220) | `request-cargo-1.json` (loom-session, loom-store) | EXIT=0, 24 passed, 0 failed | EXIT=0, 24 passed, 0 failed | 12/12, 12/12 |
| `win-w5-2` (48058387201) | `request-cargo-2.json` (loom) | EXIT=0, 38 passed, 0 failed | EXIT=0, 39 passed, 0 failed | 13/13, 13/13 |
| `win-w5-3` (48058477594) | `request-cargo-3.json` (loom, `cap_queue::tests::`) | EXIT=0, 21 passed, 0 failed | EXIT=0, 21 passed, 0 failed | 6/6, 6/6 |

`expectTests` were matched by me against each collected log (`test <name> ... ok`), not by `collect.mjs --request` (the request files carry no `sourceTree`, so it refuses them). The provenance files name the public repo slug of the CI repository; they are kept as downloaded.

The merge changed no file under `crates/`, `Cargo.toml` or `Cargo.lock` (`git diff HEAD^1 HEAD` over them is empty); `docs/cutover-notes.md` kept both sides' sections. The `mark_removed` re-mark order is pinned by three `cap_queue::tests` against TS `cap-queue.ts` 111-117 (evict the oldest first when full, even for a known id, then `Map.set`: a known key keeps its place, the oldest re-marked key moves to the end). The Rust already did the same, so no code changed and no mutant was run (m6466 unused).

## What the checks do not cover

- **No mutant on `tests/cap_drain_registry.rs`** (`a_recycle_in_flight_is_one_seat_to_a_replay`, `no_replay_starts_inside_a_recycles_window`): the ids were used up. The seat count itself is 3b's, mutant-tested there; these two tests pin only that a replay meets it unchanged, and `m6413` kills the suppression at unit level.
- **No mutant on `host_available_memory`** (`available_memory()` against `free_memory()`): both are positive on a live host; the choice rests on the libuv source, not on a test. **No mutant on** the label cut, the id-prefix cancel, the eviction at 200, the `Drop` of a guard on an unwind, or the O28 `ActorGone` mapping of calls sent after the actor ended (that one is pinned by the existing `every_handle_call_answers_a_gone_session_as_an_exited_actor_does`).
- **Windows**: nothing ran there from this branch. The recorder tests wait on the DB thread entering a job and on published snapshots, never a sleep; they are platform-neutral, but unrun there.
- The race tests (`a_start_of_the_id_is_exit_pending_while_its_exit_write_is_still_queued_and_the_live_row_is_the_last`, `a_start_of_the_id_is_exit_pending_until_the_thread_answers_a_write_that_already_ran`, `a_write_that_outlives_the_bound_...`, `a_write_still_queued_past_the_bound_...`) run once per leg here, not in a loop. `m6405` is killed by `the_exit_row_future_resolves_only_after_the_db_thread_has_answered`, `m6465` by the still-queued test above, `m6455` by `a_write_still_queued_past_the_bound_settles_failed_and_still_holds_the_id`, and `m6408` through the loom-session test.
- **The still-queued test's `_and_the_live_row_is_the_last` half cannot fail on a registry bug.** Its last assertion reads the `live` row the test writes itself after the id is free, so it passes whatever the registry did. Only its `ExitPending` assertion (`tests/session_recorder.rs` line 215) discriminates, which is what `m6465` trips. The name overstates what it pins; the rename is carried to 3c-4b, since `crates/` is frozen in this round.

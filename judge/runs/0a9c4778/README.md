# 0a9c4778 (P8-5 3c-4b-3): stale sessions recovered at boot, and the fleet resume core

Scope and verdicts: `docs/decisions/0a9c4778-boot-fleet-resume-core.md`. Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip). This Windows host ran only RAM-gated `cargo check -j 2 -p loom -p loom-session --tests` (EXIT=0, scratch output). The Windows `cargo test` leg is the Lead's (not run here: a named gap).

| Log | Result |
|---|---|
| `fmt-1.txt` | EXIT=1: six rustfmt hunks in the new tests and the export order (applied by hand); kept as the first red |
| `fmt-2.txt` | EXIT=0 |
| `clippy-1.txt` | EXIT=0, `-D warnings`, whole workspace, all targets |
| `test-1.txt` | EXIT=101: one of 3749 failed, `fleet::a_stop_during_the_wait...` (my test expected only the waiting entry interrupted; the entry never attempted is interrupted too). Kept as the first red |
| `test-2.txt` | `fleet::` filter: 10 passed |
| `test-3.txt` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`, 3749 passed, 0 failed (final crates) |
| `xtask-1.txt` | EXIT=0, `cargo --locked xtask ci` |
| `mutants-1.txt` | m6734-m6736 KILLED, then CONTROL-FAILED: `cargo test -p loom --lib` alone did not compile (`start_paused` needs tokio `test-util`, which only a workspace build unified in). Fixed in the loom crate's dev-dependencies |
| `mutants-2.txt` | m6734-m6741 all KILLED, each with a green control |
| `scen-rust-1.txt` | the four judge scenarios below on the Rust binary: 0/4, all `session start failed 404 {"error":"not found"}` |

The TS leg of the same four scenarios was started and then stopped by the host's memory-pressure reaper (and its box processes by me, by exact pid); no TS result exists and none is claimed. The Rust result is NOT P1 coverage: the Rust daemon has no session-start route yet, so every scenario that starts a session fails in its own setup, before anything of this card runs. Scenarios run: `seq-finding-resume-ignores-the-task-holder`, `db-task-claim-restore-and-resume-of-a-stopped-worker-are-refused-while-another-worker-holds-its-task-and-allowed-once-it-stops`, `db-task-claim-resume-of-a-stopped-worker-is-refused-while-a-merge-for-its-task-is-in-flight-and-allowed-after-it-settles`, `db-a-boot-finishes-a-landed-merge-and-resolves-a-dangling-request-once-and-never-undoes-a-manual-move`.

## Windows and Linux hosted legs (the Lead's requests, collected byte-identical)

| Folder | Run | Source tree | Requests | Result |
|---|---|---|---|---|
| `win-w1/` | 48484063513 | `df476197ea04c06899ac414fc343bc34b3028474` | `request-cargo-1.json` (14 expectTests) | the pre-fix code; both OSes green |
| `win-w2/` | 48489590989 | `dec888b22bcf9a2e04be5f90849aee38fc08154b` | `request-cargo-2.json` (16 expectTests) | **the Windows proof for the final code**: `windows-cargo` and `linux-cargo` EXIT=0, 49 passed, 0 failed, sourceTip `90be6922e` |

Both ran `cargo test -p loom -p loom-session` with the filters in the request files; `--tree` collection leaves completeness unchecked (SUMMARY.txt says so). Counting each expectTest's `... ok` line per OS is the Lead's step.

## Windows proof for the merged code

`win-w3/`: run 48501524200, source tree `440799ad139ab94184d1bb5a7bfb04b73850d75c`, sourceTip `ccbfa7de4` (crates identical to `eefb51a21`), `request-cargo-3.json`. `windows-cargo` and `linux-cargo` both EXIT=0, 51 passed, 0 failed; 16/16 expectTests and f02250c1's two boot tests (through the filter) ok on both, as the Lead counted. **This is the Windows proof for the merged code**; `win-w2/` is for the pre-merge final code. The one-off `r3-test-1.txt` failure below is filed as card d2177021 (cause unproven).

## Forward merge of rust-port (`eefb51a21`: cc94a065's reference sync and f02250c1's version prewarm)

The merge conflicted only in `docs/boot-order.md` (both cards' rows kept: row 11 with its obligations, row 21a and its after-the-bind deviation); `boot.rs` and `tests/boot_order.rs` merged textually and were checked semantically (`BOOT_ORDER` is 26 long, `ReconcileSessions` is still before the marker and the bind, `PrewarmClaudeVersion` stays `InServe` after `FirstRun`). Every TS cite of this card was re-checked in the synced reference copy and moved (index.ts config 444, reconcile 494, PtyHost 506, SessionService 886, intent 894, marker 898, secret 1250, listener 1326, backfill 465-469, aggregate log 1949-1960, prewarm 1189; service.ts 9010-9016, 9261-9262, 9291-9296, 9907-9913; db.ts 8439-8447; server.ts 958, 974); the FirstRun row's `2086-2092` (now 2093) is outside this card's list and was not changed.

At `eefb51a21` on the box: `r3-fmt-1.txt` EXIT=0, `r3-clippy-1.txt` EXIT=0, `r3-xtask-1.txt` EXIT=0. `r3-test-1.txt` EXIT=101: ONE failure of 3759, `spawn::claude_version::tests::a_cancel_ends_a_probe_in_flight_within_the_stop_bound_and_reaps_the_child` ("the fixture never wrote its pid", testing.rs:84), a test of card f02250c1 in a file this branch does not change. It was NOT shown red at the parent commit: `r3-filtered-1.txt` (`claude_version::`) 12 passed, and a second full `LOOM_TEST_NO_SKIP=1 cargo test --workspace --no-fail-fast` (`r3-test-2.txt`) EXIT=0, 3759 passed, 0 failed. Read as a load-dependent flake of that fixture, unproven; the Lead should decide whether it needs its own card. `request-cargo-3.json` (16 expectTests, filter also runs f02250c1's two boot tests) is for the Windows leg.

## Fix round (RPR M1, M2, N1, N2, F1)

Crates changed in `dfc8d2f77` (deterministic stop: `biased;` and the post-failure cancel check, two new tests); `60b93d2e1` is a rustfmt-only change to one test constructor. Legs at `dfc8d2f77`: `r2-fmt-1.txt` EXIT=1 (that one constructor, kept as the first red), `r2-clippy-1.txt` EXIT=0, `r2-test-1.txt` EXIT=0 (`LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`, 3751 passed, 0 failed), `r2-xtask-1.txt` EXIT=0, `r2-mutants-1.txt` (`mutants-fix.json`) m6743-m6745 KILLED, each with a green control. `r2-fmt-2.txt` at `60b93d2e1` EXIT=0. clippy, test, xtask and the mutants were not re-run after the formatting-only commit.

| Id | Mutant | Killing test |
|---|---|---|
| m6743 | the reconcile (and its log and trace push) runs after the marker read and the bind | `start::tests::a_session_alive_at_stop_is_ended_and_its_files_removed_before_the_store_closes` (the reboot trace assertions) |
| m6744 | a live duplicate and a closed registry are transient | `fleet::a_live_duplicate_and_an_ordinary_refusal_are_failures_tried_once` |
| m6745 | an attempt that fails after a stop is classified instead of interrupted | `fleet::a_stop_that_lands_during_an_attempt_starts_no_new_one_even_when_the_release_is_ready` (and `an_attempt_refused_as_closed_after_a_stop...`) |

The `biased;` order has no deterministic test of its own (no await separates the post-failure check from the select), so it is covered by the check, not by a mutant. New tests: `resume::tests::fleet::a_stop_that_lands_during_an_attempt_starts_no_new_one_even_when_the_release_is_ready`, `resume::tests::fleet::an_attempt_refused_as_closed_after_a_stop_is_interrupted_and_before_a_stop_is_a_failure`.

## Mutants (m6734-m6741, `mutants.json`; `cc7649ae/mutate.mjs`)

| Id | Mutant | Killing test |
|---|---|---|
| m6734 | the boot does not call `session_recover_stale` | `boot_order::a_boot_marks_the_sessions_the_last_run_left_live_exited_and_returns_them` |
| m6735 | the reconcile step is `Later` in `BOOT_ORDER` | `boot_order::the_stale_session_reconcile_runs_after_the_config_and_before_the_marker_and_the_bind` |
| m6736 | a release does not wake `wait_released` | `tests_exit_write::wait_released_returns_when_the_exit_write_has_ended_and_not_before` |
| m6737 | one retry too many | `fleet::the_retry_stops_at_the_attempt_limit_and_the_entry_is_failed` |
| m6738 | the wait ignores the deadline | `fleet::the_retry_stops_at_the_wall_clock_deadline_when_the_id_is_never_released` |
| m6739 | the skip ignores the role | `fleet::a_worker_refused_by_the_task_claim_is_skipped_never_failed_and_any_other_role_is_a_failure` |
| m6740 | a skip is counted a failure | same test |
| m6741 | a stop does not end the wait | `fleet::a_stop_during_the_wait_interrupts_the_entry_and_it_is_not_a_failure` |

No mutant id was left unused. Not shown red on a known-bad version: the `start::tests` reboot assertions (the same fact is killed by m6734 through `boot_order`), and the "never adopt" proof (no mutant: nothing in the pass can reach `adopt`; the discriminating fact is that a second worker of the task is skipped).

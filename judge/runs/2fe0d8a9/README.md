# 2fe0d8a9 (P8-5 P2b-2): scan crash-orphaned worktrees for NUL-filled files at Rust boot

Scope, verdicts, residuals: `docs/decisions/2fe0d8a9-nul-scan-at-boot.md`. Every box leg runs through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux, `--locked`, a fresh `git archive` of a committed tip, one cargo target dir shared by this card's legs). This Windows host ran only RAM-gated `cargo check -j 2 --locked -p loom --all-targets`.

## Mutants m6886-m6897 (`mutants.json`, run by `judge/runs/cc7649ae/mutate.mjs`)

Predictions below are written and committed BEFORE any mutant ran. A mutant counts only if KILLED by a failing assertion with a green control (ran > 0, failed = 0) for the same filter.

| Id | Mutant | Predicted killer |
|---|---|---|
| m6886 | the file cap is not applied | `scan::tests::only_the_first_files_up_to_the_cap_are_examined_...` (count 4, not 2) |
| m6887 | one 0x00 byte flags a file | `sample::tests::a_file_of_nothing_but_zero_bytes_is_nul_filled_and_one_other_byte_clears_it` |
| m6888 | a `D` record is scanned | `scan::tests::a_file_taken_out_of_the_index_but_still_on_disk_is_counted_once` (count 2, not 1) |
| m6889 | a newly added file counts as tracked | `scan::tests::a_linked_worktree_is_scanned_and_tracked_untracked_and_newly_added_files_are_told_apart` |
| m6890 | the tail of a long file is not sampled | `sample::tests::a_long_file_is_judged_by_its_head_and_its_tail` (the middle-only file reads Fine, not Nul) |
| m6891 | containment accepts any path | `sample::tests::is_inside_wants_a_strictly_deeper_path` and the symlink test |
| m6892 | the budget is not the wall | `prepass::tests::a_scan_that_never_finishes_ends_at_the_budget_...` (waits for the 5 s hang) |
| m6893 | a scan that could not run reads as clean | `prepass::tests::a_scan_that_answered_nothing_or_panicked_is_absent_...` |
| m6894 | one lane only | `prepass::tests::the_scans_run_in_exactly_the_lanes_asked_for` (peak 1, not 3) |
| m6895 | a failed status call is an empty listing | `scan::tests::a_directory_that_git_cannot_read_is_not_scanned_and_is_never_a_clean_scan` |
| m6896 | a clean stop is scanned | `prepass::tests::a_scan_is_started_only_after_an_unclean_stop_and_only_for_a_boot_with_workers` |
| m6897 | a stop does not end the wait for the scan | `task::tests::a_stop_ends_the_wait_for_the_scan_without_a_resume` |

## Box legs

Code tips: `19534d75d` (first), `d63cee7b5` (rustfmt applied), `a153f50d4` (final: the fsmonitor test made unix-only with a hard control, plus the docs). `git diff a153f50d4 HEAD -- crates` is empty: every commit after `a153f50d4` touches only `judge/runs/2fe0d8a9/`.

| Log | Tip | Result |
|---|---|---|
| `fmt-1.txt` | `19534d75d` | EXIT=1, 17 rustfmt hunks; applied by hand. Kept (red) |
| `fmt-2.txt`, `clippy-1.txt` | `d63cee7b5` | EXIT=0 each |
| `test-1.txt` | `d63cee7b5` | **EXIT=101, 1 failed of 553 in the `loom` lib**: `a_configured_fsmonitor_command_is_not_run_by_the_status`. Its skip (the hook script was not executable, so the control never ran) panics under `LOOM_TEST_NO_SKIP=1`. Fixed: unix-only, `chmod 755`, a hard control. Kept (red) |
| `fmt-3.txt`, `clippy-3.txt`, `test-2.txt`, `xtask-1.txt` | `a153f50d4` | EXIT=0 each; `cargo test --workspace`: 4047 passed, 0 failed (summed from the `test result:` lines) |

## Mutant runs (`a153f50d4`)

`mutants-1.txt` (m6886-m6889) ran on a clean target dir: all KILLED, controls green (scan filter ran=11 failed=0, sample filter ran=8 failed=0). **`mutants-3.txt` is a FALSE RED, kept**: its control failed (prepass filter ran=9 failed=1) because the box's shared cargo target dir held the previous chunk's last mutant build (m6893) and a fresh `git archive` extract carries commit-time mtimes older than that build, so cargo reused the mutated artifact. The same hazard makes the unmutated control of `mutants-2.txt` suspect (it ran on the build left by m6889, in a file its filter does not exercise). `leg.sh` now touches every extracted file, and the target dir was cleaned (`clean-1.txt`); `mutants-4.txt` (m6890-m6893) and `mutants-5.txt` (m6894-m6897) are the clean re-runs and are the ones cited. `mutants-2.txt` is superseded by `mutants-4.txt`.

| Id | Result | failed / ran (control green) |
|---|---|---|
| m6886 | KILLED | 1 / 11 |
| m6887 | KILLED | 3 / 8 |
| m6888 | KILLED | 1 / 11 |
| m6889 | KILLED | 1 / 11 |
| m6890 | KILLED | 1 / 8 |
| m6891 | KILLED | 2 / 8 |
| m6892 | KILLED | 2 / 9 (the hung-scan test and the hung-lane test; one predicted) |
| m6893 | KILLED | 1 / 9 |
| m6894 | KILLED | 2 / 9 (the lanes test and one more) |
| m6895 | KILLED | 1 / 11 |
| m6896 | KILLED | 1 / 9 |
| m6897 | KILLED | 1 / 12 |

`mutate.mjs` prints the failure COUNT, not the test names, so for m6886-m6897 the logs confirm only "a test in the named (module) filter failed". The reviewer (RPR 392dfbf9) separately confirmed that all 12 kills hit their predicted test; that is the reviewer's check, not a log of this folder. The fix-round mutants below avoid the gap: each filter is the predicted test's own name.

## Fix round (RPR 392dfbf9, CR d38682f2)

Code tip `b0edd9a76` (`3b0c9cbcf` was the first commit; `b0edd9a76` only applies rustfmt). Changes: settled attempts are counted apart from the map and the unscanned warning is split (out of budget versus could not run); `STATUS_TIMEOUT = GIT_TIMEOUT` (15 s); the `.git`-directory-with-`commondir` refusal and the symlinked-`.git` refusal tested; unix `O_NONBLOCK` open judged on the handle; a paused-clock slow-scan task test; `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`/`GIT_COMMON_DIR` removed in the boot_order git helper; one shared `worktree_of_rows` for `main` and the test; the unused `GitWorktreeScan::with` dropped; the record and cutover notes corrected (TS `boundedGit` is `canonicalGit` with advisory-read; the `..foo` `is_inside` deviation listed; the residual points at 356538ef / b0fb1e26 / 88dedf8c).

| Log | Tip | Result |
|---|---|---|
| `fmt-4.txt` | `3b0c9cbcf` | EXIT=1, 4 rustfmt hunks; applied by hand. Kept (red) |
| `fmt-5.txt`, `clippy-5.txt`, `xtask-2.txt` | `b0edd9a76` | EXIT=0 each |
| `test-3.txt` | `b0edd9a76` | EXIT=0; `cargo test --workspace` with `LOOM_TEST_NO_SKIP=1`: 4055 passed, 0 failed (summed from the `test result:` lines) |
| `clean-2.txt` to `clean-4.txt` | | the shared box target dir removed after the test leg and between the two mutant chunks |

Mutants m6898-m6903 (`mutants-2.json`, `leg.sh <sha> mutants2`; predicted before the run and committed with the spec; each `filter` is the predicted killer's own test name, so a KILLED names its test). `mutants-6.txt` (m6898-m6900) and `mutants-7.txt` (m6901-m6903), both on `b0edd9a76`, target dir cleaned before each:

| Id | Mutant | Predicted killer | Result (control ran=1 failed=0 each) |
|---|---|---|---|
| m6898 | a scan that answered nothing is not counted as settled | `the_report_blames_the_budget_only_for_the_scans_it_cut_off_or_never_started` | KILLED 1/1 |
| m6899 | a scan cut off by the deadline is counted as settled | same | KILLED 1/1 |
| m6900 | the status bound is 30 s | `the_real_scan_bounds_its_git_call_by_the_shared_runner_timeout` | KILLED 1/1 |
| m6901 | a `.git` directory with a `commondir` is accepted | `a_worktree_whose_dot_git_is_a_directory_with_a_commondir_redirect_is_refused` | KILLED 1/1 |
| m6902 | the file open can block on a FIFO | `a_fifo_in_the_worktree_is_skipped_without_waiting_for_a_writer` | KILLED 1/1 |
| m6903 | a symlinked `.git` is accepted | `a_worktree_whose_dot_git_is_a_symlink_is_refused` | KILLED 1/1 |

NOT mutated in this round: the slow-scan task test (no mutant removes the await), `worktree_of_rows`, and the `env_remove` calls. Windows: `request-cargo-2.json` (1 package, 3 filters, 15 expectTests; `check-request.mjs request-cargo-2.json` OK, with a negative control that exits 1). The unix-only FIFO and symlink tests are not in it. No Windows cargo test result of this round exists on this host (`cargo check -j 2 --locked -p loom --all-targets` EXIT=0 only). Privacy grep of the logs by category (`/home/`, `known_hosts`, `C:/Users`, the user name): 0 hits each.

## Windows request

`request-cargo-1.json` (1 package, 4 testFilter, 16 expectTests). `node judge/runs/2fe0d8a9/check-request.mjs` asserts at most 8 filters and 16 expected tests, every expected test selected by a filter and defined as `fn <name>` under `crates/`, and every filter selecting one. Run here: OK; three negative controls (an unselected entry, a missing fn, a 17th entry) each exit 1. **No Windows `cargo test` result exists and none is claimed**; this host ran only `cargo check -j 2 --locked -p loom --all-targets` (EXIT=0, scratch output, also covering the `cfg(windows)` junction test's compile). The junction test is in the request.

## Not covered

No judge scenario (the Rust daemon serves no session start). `main.rs` wiring: no test builds `main`; its two inputs are pinned by `boot_order.rs` (`the_nul_scan_reads_the_worktree_each_derived_workers_row_names...` and the order pin). A real crash, a real NTFS delayed-write loss and a real engine: none. A `filter.*.clean` driver and a hung filesystem read: not tested (decision record, residuals).

NOT mutated: the status filter's `.claude` arms (the `status::tests` read them, no mutant removes one), the `fsmonitor=false` pin, the `.git` shape refusal in `worktree_status_z`, the `resolve` lexical pre-check, `main.rs` wiring, the `candidates` pairing, and `Ok(found) => inputs.nul.extend(found)` in the task.

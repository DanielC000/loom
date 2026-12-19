# Card 2ed7a0d0: stopping a session on purpose closes its crash-recovery episode

Records: `docs/decisions/8d661ee4-durable-nudge-seam.md`, `docs/decisions/2f667dc3-kill-all-stops-a-worker-whose-start-is-in-flight.md`, `docs/cutover-notes.md` (the stop paragraph). TS sibling: card `586507f1`, primary `c3efcdb20`.

Code tip for every cargo leg: `0b6a505ab` (the later commits touch only `judge/runs/2ed7a0d0/`). Legs ran through `leg.sh` and `judge/tools/gated-run.mjs --remote judgebox`, one log each, `box-<n>-<leg>.txt`; a leg longer than the shell cap is re-attached by a second call (the remote run writes its own output file), and the log of an attach that hit the cap is kept as `*-attached.txt` / `*-timeout.txt`. Linux only on the box; Windows runs from `windows/cargo.json` (validated, to be pushed by the Lead). The judgebox carried load average 11 to 32 from other runs for the whole session.

## Legs (first `EXIT=` line)

| Leg | Log | Exit |
| --- | --- | --- |
| fmt (first run red: formatting; fixed in `e57f17fec`) | `box-1-fmt`, `box-2-fmt` | 1, 0 |
| clippy `--workspace --all-targets -D warnings` | `box-2-clippy` | 0 |
| loom-store: all but `session_limits::` (1227 lib + 6 other targets) / `session_limits::` (13) | `box-10-store-rest`, `box-11-store-slow` | 0, 0 |
| loom-contract (442 + others) | `box-32-test-contract` | 0 |
| loom: everything but `resume::` (1029 lib + 5 test targets) | `box-20-loom-rest` | 0 |
| loom `resume::` (292 tests) | `box-13`, `box-23-loom-resume` | 101, 101 (see below) |
| `recycle_settle::` | `box-15-loom-settle` | 101 (see below) |
| the five tests that failed in those three runs, alone | `box-16-loom-two` | 0 (2 of 2) |
| control: store `crash_recovery::`+`session_exit::`, loom `crash_episode::`+`kill_in_flight::`+`kill_all::`+`stop::` | `box-50-control` | 0 (31 + 43) |
| `cargo xtask check` | `box-51-xtask` | 0 |

### The loom `resume::` failures are load, not this change

Three runs of the 292 `resume::` tests each failed different tests (`a_live_watch_files_nothing_more...` and `a_halted_successor_that_dies_before_ready...` on the 10 s `until` of `recycle_settle.rs:87`; `every_episode_of_a_reopened_pair...` on an alert count; `a_caller_that_is_dropped_after_the_flip...` on resumability) on a box at load 20 to 32 (a 292-test run took 975 s). Run alone, four of the five passed at once (`box-16-loom-two`); `a_caller_that_is_dropped_after_the_flip...` failed alone three times on the tip (`box-24`, `box-28`) and passed 8 of 8 in a loop on the tip (`box-31-loom-dropped-x8`, `DROPPED-FAILS-OF-8=0`) and on the parent `4c1550cde` (`box-30-parent-loom-dropped-x8`, 8 of 8; `box-25`, `box-29` single runs). It waits on `!busy` while the resumability write is a later step of the same bookkeeping; I did not read that race to its end. It is NOT shown red at the parent, so it is not called pre-existing, and not shown green in a full `resume::` run on the tip either: a gap, named.

## Mutants (m8640 to m8649; patches under `mutants/`, leg `mutant-<name>`; each runs the store crash tests, then the loom stop tests, on the COMMITTED patch)

All ten `EXIT=101`, killed by an assertion (no `error[E`). Logs `box-40` to `box-49`.

| Mutant | Mutation | Killed by |
| --- | --- | --- |
| m8640 | the open-episode guard dropped | `an_intended_stop_with_no_open_episode_files_nothing` and three more |
| m8641 | an unexpected exit closes the episode too | eight store tests (no death is ever filed) |
| m8642 | the banner is not cleared | `an_intended_stop_clears_a_crash_loop_banner_and_only_that`, the dead-manager close test |
| m8643 | any banner is cleared | `an_intended_stop_clears_a_crash_loop_banner_and_only_that` |
| m8644 | the wrong reason | `an_intended_stop_closes_the_open_episode_and_a_later_death_opens_a_new_one` and the retire test |
| m8645 | attempts counted from the start of the log | `an_intended_stop_counts_only_the_attempts_after_the_last_recovery` |
| m8646 | `stop_session` never closes (dead manager) | loom `stopping_a_dead_manager_closes_its_episode...` (the store tests pass, 31 of 31) |
| m8647 | the retirement never closes (dead worker) | `retiring_a_killed_worker_files_the_retirement_and_closes_its_open_episode_once`. The loom dead-worker test is not reached (the store leg fails first), so it is not mutant-checked on its own |
| m8648 | the open-episode test compares `ts` text | `the_open_episode_test_reads_position_when_every_event_has_the_same_ts` and two more |
| m8649 | no recoverable-role filter | `an_intended_stop_of_a_role_the_watcher_does_not_recover_files_nothing` |

## Not covered

No Windows run yet. No judge scenario pins this (the synced reference predates `c3efcdb20`; a grep of `judge/` outside `runs/` for `session_recovered`, `closedBy` and `intended_stop` finds no scenario or golden naming the payload). The unported MCP-side retirements (`worker_stop`, auto-retire, merge-confirm, the sibling sweep) must call `retire_worker_if_worker` when ported. `Store::wake_cancel_for_session_with_event` has no production caller now (its tests remain).

# Round 2 (the minors of the review)

Code changes: the manager/Lead close in `stop_session` logs a warning and the stop still answers ok (TS swallows it); a worker's retirement and close stay one fail-closed transaction (declared in `docs/cutover-notes.md`); one `open_episode` in loom-store serves `crash_watch/judge.rs` and the close; the role half of `resumable` is shared (`has_role`); `Store::wake_cancel_for_session_with_event` and its two tests are deleted (their two properties now sit on `retire_killed`: `retiring_a_worker_cancels_every_wake...`, `a_retirement_whose_event_cannot_be_filed_cancels_no_wake`); the `@decision 8d661ee4` guard in `crash_watch/exit.rs` says TS closes too. Code tip for the legs below: `229865623` (the later commits touch only `judge/runs/2ed7a0d0/`). Round 2 uses `mutants-r2/` (m8640 to m8649 re-cut on the new source, m8729 to m8735 new) and the `box-r2*` logs; round 1 logs stay as they were.

| Leg | Log | Exit |
| --- | --- | --- |
| fmt (first run red: two formatting spots, fixed in `229865623`) | `box-r2a-fmt`, `box-r2b-fmt` | 1, 0 |
| clippy `--workspace --all-targets -D warnings` | `box-r2b-clippy` | 0 |
| loom-store: all but `session_limits::` (1228 lib) / `session_limits::` (13) | `box-r2b-store-rest`, `box-r2b-store-slow` | 0, 0 |
| loom: everything but `resume::` (1029 lib + 5 targets) | `box-r2b-loom-rest` | 0 |
| control: store `crash_recovery::`+`session_exit::` (34), loom `crash_watch::`+`crash_episode::`+`kill_in_flight::`+`kill_all::`+`stop::` (66) | `box-r2b-control` | 0 |
| `cargo xtask check` | `box-r2b-xtask` | 0 |

The loom `resume::` group was not run this round (the Lead covers it on GitHub).

## Round 2 mutants, run on the box (logs `box-r2m-*`)

Killed by an assertion (`EXIT=101`): m8640, m8641, m8642, m8643, m8644, m8645, m8646 (loom `stopping_a_dead_manager...`), m8647 (its first attach hit the shell cap: `box-r2m-mutant-m8647-...-attached`, then killed), m8648, m8649, m8729 (the exit recorder's intended branch stops closing: eight store tests, among them `an_intended_stop_closes_the_open_episode_and_a_later_death_opens_a_new_one`).

Run on the box to no verdict: m8730 (two attaches hit the shell cap on a shared box, `box-r2m-mutant-m8730-...` and `-attached` are UNFINISHED logs, not a result; stopped on the Lead's instruction). m8730 to m8735 were then judged on hosted runners, one cargo run each on a snapshot whose tree has `mutants-r2/<name>.patch` applied (`request-mutants-*.json`, `gh-r2m87xx/`): every one is killed on BOTH windows and linux (`EXIT=101`, the named test `FAILED` by assertion, no `error[E`).

| Mutant | Run | Snapshot | Killed on windows and linux by |
| --- | --- | --- | --- |
| m8730 | 50484643300 | `ef57dfd69` | `crash_episode::a_close_that_cannot_be_filed_never_fails_the_stop_of_a_manager` |
| m8731 | 50484643749 | `35b24c01d` | `crash_episode::a_close_that_cannot_be_filed_fails_the_stop_of_a_worker_and_retires_nothing` and `crash_recovery::tests::a_retirement_whose_episode_close_cannot_be_filed_cancels_nothing_and_files_nothing` |
| m8732 | 50484643705 | `42deca598` | `an_intended_stop_counts_only_the_attempts_after_the_last_recovery` |
| m8733 | 50484643424 | `cdcd82e4e` | five store tests, among them `an_intended_stop_with_no_open_episode_files_nothing` and `the_open_episode_test_reads_position_when_every_event_has_the_same_ts` |
| m8734 | 50484643352 | `82dcc1d5b` | `a_death_that_could_not_be_resumed_or_is_not_a_recoverable_role_files_nothing` |
| m8735 | 50484642940 | `e5831c53e` | `retiring_a_worker_cancels_every_wake_and_stamps_the_count_into_the_event` |

The round 2 Windows request `windows/cargo-r2.json` ran as run 50484643611 (snapshot `6721c1768`, `gh-r2win/`): windows and linux `EXIT=0`, 41 tests passed on each, all 16 expected tests ok on both. It judged the round-2 source (`643b2f32d`, code identical to `229865623` plus comments only after this round's last commit).

## Hosted runs on the PRE-minors tip `8d666949b` (collect only)

Measured on `8d666949b`, NOT on this round's code: `gh-win-8d666949b` (run 50471835688: loom-store + loom, filtered, windows and linux, 47 tests passed each, EXIT=0, all 15 expected tests ok) and `gh-full-8d666949b` (run 50471838130: the full `loom` package on linux, 1534 passed, 0 failed, EXIT=0, the `resume::` group included). They show the dropped-caller test and the `recycle_settle` tests green in a full run, as they were not on the loaded box.

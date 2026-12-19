# Card b9352b96: the usage-limit lift, the held handoff and the manager recycle's park

Record: `docs/decisions/b9352b96-usage-limit-lift-park-carry-and-the-held-handoff.md`. No judge scenario pins this chain (the 65d13c57 sync at 011789bca predates it), so Rust unit tests and the mutants below carry the proof; no scenario ran, none was edited.

Everything ran on judgebox (Linux, rustc 1.99.0) through `batch.sh` and `leg.sh`, which run each leg through `judge/ci/box-cargo-leg.sh` (fresh mtimes, 40 GB disk and 6815744 kB RAM floors, nice 10, `--locked`, its own target per kind). Every log's first `EXIT=` line is the leg's result. Disk free before each leg is the `DISK-FREE-KB` line (lowest 75.3 GiB); MemAvailable was at least 9.9 GB. Windows was not run (a named gap); this host ran only `cargo check -j 2 --tests -p loom-session -p loom-store -p loom` (green) and never `cargo test`, `fmt` or `clippy`.

## Rounds

| Round | Tip | Leg | Log | Result |
| --- | --- | --- | --- | --- |
| r1 | 357f195b1 | fmt | `box-r1-fmt` | RED: six rustfmt diffs in the new tests, fixed in a style commit |
| r2 | a3835d5a6 | fmt | `box-r2-fmt` | clean |
| r2 | a3835d5a6 | clippy | `box-r2-clippy` | RED: five `doc_lazy_continuation` errors in `actor.rs`, fixed |
| r3 | 8469e1174 | fmt, clippy | `box-r3-fmt`, `box-r3-clippy` | clean, clean |
| r3 | 8469e1174 | loom-session | `box-r3-test-session` | 211 + 23 passed |
| r3 | 8469e1174 | loom-store (`session_limits::`, `session_lifecycle::`) | `box-r3-test-store` | 40 passed |
| r3 | 8469e1174 | loom (`rate_limit:: resume:: start:: recycle:: spawn::kickoff`) | `box-r3-test-loom` | RED: 495 passed, 1 failed at `resume/tests/recycle.rs:299`: the held successor's lift queued the no-replay note behind the handoff (the latch cleared when the prompt was queued, not when it was written). This is the known-bad version of the `kickoff_owed` fix; fixed in `19e0c6607` |
| r4 | c67cb96ef | fmt, clippy | `box-r4-fmt`, `box-r4-clippy` | clean, clean |
| r4 | c67cb96ef | loom-session | `box-r4-test-session` | 212 + 23 passed |
| r4 | c67cb96ef | loom-store | `box-r4-test-store` | 40 passed |
| r4 | c67cb96ef | loom (same filters) | `box-r4-test-loom` | 496 passed, 0 failed |
| r6 | f717890e3 | `cargo xtask check` | `box-r6-xtask` | `xtask check: ok` |
| r6 | f717890e3 | loom, the whole package (lib and integration tests) | `box-r6-test-loom-full` | 1325 lib tests passed, 0 failed, and every integration target passed. r6 ran at the tip that holds the evidence and record commits; the code is the one of r4 and r5 (c67cb96ef) |

Final round (card b9352b96, the `finish_resume` lift removed): every leg ran with `LOOM_TEST_NO_SKIP=1` on judgebox (Linux); Windows was not run (a named gap).

| Round | Tip | Leg | Log | Result |
| --- | --- | --- | --- | --- |
| r8 | f57853c98 | fmt, clippy, loom-session, loom-store | `box-r8-fmt`, `box-r8-clippy`, `box-r8-test-session`, `box-r8-test-store` | clean, clean, 212 + 23 passed, 40 passed |
| r8 | f57853c98 | loom (same filters as r4) | `box-r8-test-loom` | RED: 499 passed, 2 failed: the two tests of the old finish-by-lift (`an_idle_session_with_no_resume_stamped_since_its_cap_*`, `..._stamped_before_its_cap_*`) expected a replay; rewritten to the new contract |
| r9 | d50b91d07 | fmt, clippy | `box-r9-fmt`, `box-r9-clippy` | clean, clean |
| r9 | d50b91d07 | loom-session, loom-store | `box-r9-test-session`, `box-r9-test-store` | 212 + 23 passed, 40 passed |
| r9 | d50b91d07 | loom (same filters as r4) | `box-r9-test-loom` | 501 passed, 0 failed |
| r9 | d50b91d07 | `cargo xtask check` | `box-r9-xtask` | `xtask check: ok` (an earlier copy of this leg was cut off by a local timeout and its box process ran on to its end; the log is the rerun) |
| r9 | d50b91d07 | clean | `box-r9-clean` | `EXIT=0`, 87 GB free |

Round R10 (the episode end made a SQL compare-and-clear): `box-r10-fmt` was RED on one rustfmt diff in the new store test, fixed in a style commit; every other leg below ran at the fixed tip.

| Round | Tip | Leg | Log | Result |
| --- | --- | --- | --- | --- |
| r11 | 5cfedcd05 | fmt, clippy | `box-r11-fmt`, `box-r11-clippy` | clean, clean |
| r11 | 5cfedcd05 | loom-session, loom-store | `box-r11-test-session`, `box-r11-test-store` | 212 + 23 passed, 41 passed |
| r11 | 5cfedcd05 | loom (same filters as r4) | `box-r11-test-loom` | 505 passed, 0 failed |
| r11 | 5cfedcd05 | `cargo xtask check` | `box-r11-xtask` | `xtask check: ok` |
| r11 | 5cfedcd05 | clean | `box-r11-clean` | `EXIT=0` |

The Rust tests that pin this chain (each is the first failing test of at least one mutant below): actor `a_lift_of_a_session_that_is_not_held_answers_false_and_drains_nothing`, `a_lift_after_a_finished_turn_*`, `the_killed_turn_flag_is_cleared_by_the_lift_that_replays_it`, `a_carried_report_never_overtakes_the_handoff_of_a_held_successor`, `a_lift_after_the_handoff_is_queued_sends_the_handoff_once_and_no_note`; watcher and clear `a_park_cleared_over_a_session_that_is_not_held_*`, `the_tick_after_a_not_lifted_clear_*`, `a_clear_over_a_session_that_is_not_held_*`; recycle `a_successor_inherits_the_predecessors_park_*`, `a_held_successors_handoff_is_delivered_once_and_first_*` (through the real registry, actor and drain gates), `a_successor_that_fails_to_start_is_archived_without_the_park_it_inherited`; store `a_successor_inherits_the_four_park_columns_*`, `a_predecessor_with_no_park_hands_over_nothing`, `a_retired_recycle_successor_keeps_no_park_and_no_cap_instant`.

## Mutants (m8655 to m8674; all twenty ids used, none released)

Round r5 on c67cb96ef, which carries the committed patches in `mutants/`; each log's first `EXIT=` is 101, none holds `error[E` (so each is a test failure, not a compile failure), and each applied its patch (`patching file`). A leg is named `mutant-<crate>-<name>`; `session` is the whole of loom-session, `store` the `session_limits::` and `session_lifecycle::` tests, `loomrl` the `rate_limit::` tests and `loomrc` the `resume::tests::recycle::` tests.

| Id | Mutation | Killed by (first failing tests) |
| --- | --- | --- |
| m8655 | the not-held lift does not return false | `a_lift_of_a_session_that_is_not_held_answers_false_and_drains_nothing`, `a_second_resume_never_sends_a_finished_turn_again`, and two more |
| m8656 | `killed_turn` is never set by the cap's StopFailure | `a_resume_lifts_the_hold_and_replays_the_killed_turn_ahead_of_the_held_queue`, `a_replay_that_a_drain_hold_would_race_*`, and two more |
| m8657 | the replay ignores the killed flag | `a_lift_after_a_finished_turn_*` (both), `the_killed_turn_flag_is_cleared_by_*`, `the_lift_that_abandons_a_resume_sends_no_wake_note` |
| m8658 | the wake note is sent over a non-empty queue | `a_lift_after_a_finished_turn_drains_what_queued_and_adds_no_note`, `the_killed_turn_flag_is_cleared_by_*` |
| m8659 | the lift reads the flag without clearing it | `the_killed_turn_flag_is_cleared_by_the_lift_that_replays_it` (alone) |
| m8660 | a lift ignores `kickoff_owed` | `a_carried_report_never_overtakes_*`, `a_lift_after_the_handoff_is_queued_sends_the_handoff_once_and_no_note` |
| m8661 | the startup-prompt drain gate is dropped | `a_carried_report_never_overtakes_*`, `the_handoff_latch_holds_the_queue_even_with_no_usage_hold`, `each_gate_holds_alone`, `the_immediate_gate_refuses_what_the_drain_refuses` |
| m8662 | the no-note (bail) lift sends the wake note | `the_lift_that_abandons_a_resume_sends_no_wake_note` (alone) |
| m8663 | the park hand-over drops the cap instant | store `a_successor_inherits_the_four_park_columns_*`; the recycle round below also reads the instant |
| m8664 | the hand-over has no `rate_limited_until IS NOT NULL` filter | store `a_predecessor_with_no_park_hands_over_nothing` (alone). It dies on the `unwrap` of the read that fails on a NULL resume-at: the absence of the filter is the behaviour, not the error text |
| m8665 | a retired successor keeps its park | `a_retired_recycle_successor_keeps_no_park_and_no_cap_instant` |
| m8666 | the watcher stamps a resume for a not-lifted session | `a_park_cleared_over_a_session_that_is_not_held_*`, `the_tick_after_a_not_lifted_clear_*` |
| m8667 | the latch event is not filed for a not-lifted session | `a_park_cleared_over_a_session_that_is_not_held_*` |
| m8668 | a not-lifted manager's cap queue is not drained by the watcher | `a_park_cleared_over_a_session_that_is_not_held_*` |
| m8669 | `finish_resume` on a not-lifted session does not end the episode | `the_tick_after_a_not_lifted_clear_ends_the_episode_instead_of_finishing_a_resume_forever` |
| m8670 | the clear routes do not drain a not-lifted manager | `clear::a_clear_over_a_session_that_is_not_held_still_drains_a_live_manager_and_stamps_no_resume` |
| m8671 | the clear routes drain a manager that is not alive | the same test |
| m8672 | the recycle never hands over the park | `a_successor_inherits_the_predecessors_park_*`, `a_held_successors_handoff_is_delivered_once_and_first_*` |
| m8673 | a failed successor keeps the park it inherited | `a_successor_that_fails_to_start_is_archived_without_the_park_it_inherited` |
| m8674 | the held start's startup prompt is not queued first | `a_held_successors_handoff_is_delivered_once_and_first_and_a_carried_report_waits_behind_it` |

### Final round (m8736 to m8740; five ids used)

Round r9 on the tip above, patches in `mutants/`; each log's first `EXIT=` is 101, none holds `error[E`, each applied its patch.

| Id | Mutant | First failing tests |
| --- | --- | --- |
| m8736 | `finish_resume` calls the host lift again and stamps a resume | `an_unfinished_resume_whose_session_is_capped_mid_step_replays_nothing_and_stamps_no_resume`, `an_idle_session_with_no_resume_stamped_since_its_cap_is_closed_without_a_replay`, `late::a_finished_resume_replays_nothing_*`, `a_session_whose_cap_is_being_handled_is_neither_recovered_nor_replayed` |
| m8737 | `finish_resume` does not drain a manager's cap queue | `an_unfinished_resume_drains_a_managers_cap_queue` (alone) |
| m8738 | `finish_resume` does not end the episode | `an_idle_session_with_no_resume_stamped_since_its_cap_is_closed_without_a_replay`, `late::a_finished_resume_replays_nothing_*`, `the_tick_after_a_not_lifted_clear_ends_the_episode_*` |
| m8739 | `finish_resume` does not clear the usage record | the mid-step test, the closed-without-a-replay test, `an_idle_session_whose_resume_was_stamped_before_its_cap_is_closed_as_an_unfinished_resume` |
| m8740 | the lifted wake note's text drifts from TS df2f6d46b | `a_lift_after_a_finished_turn_replays_nothing_and_wakes_an_empty_queue_with_the_fixed_note_once` (alone) |

The seam of m8736 is a host that reports the session free to the pass's one `is_held` read and held from then on: a cap landing mid-step. The tests it kills assert the host saw no lift, no resume is stamped and no `rate_limit_resumed` is filed.

### Round R10 (m8760, m8761; the next free id is m8762)

Round r11 on the tip above, patches in `mutants/`; each log's first `EXIT=` is 101, none holds `error[E`, each applied its patch. Each is run at the store (the guard's own test) and at loom (the watcher's tests).

| Id | Mutant | First failing tests |
| --- | --- | --- |
| m8760 | the deadline clear loses `rate_limited_until IS NULL` | store `ending_an_episode_clears_it_only_while_*`; loom `a_plainly_recovering_session_capped_mid_step_keeps_the_cap`, `an_unfinished_resume_whose_session_is_capped_mid_step_keeps_the_cap_and_replays_nothing` |
| m8761 | the breaker clear loses `rate_limit_loop_last_cap_at IS ?` | store `ending_an_episode_clears_it_only_while_*`; loom `ending_an_episode_with_a_stale_cap_instant_keeps_the_newer_cap_counters` (alone) |

The race tests land the cap's writes from a second thread inside the watcher's `is_held` read, so the step's later reads see a real fresh cap: a held session whose park, deadline, cap instant and re-cap count must all survive, with no `rate_limit_recovered` filed or counted, no replay and no resume stamp, for both the unfinished-resume branch and the plain-recovery branch. The stale cap instant (a cap writes its instant before its park) is pinned by calling `succeed` with the instant the step read.

## What these checks do not cover

- No real engine, no Windows run, no judge scenario.
- A cap that lands between the watcher's idle read and the end of the episode (the window the removed lift used to close) is fixed in this card, not by a separate one: `succeed` is a guarded compare-and-clear in SQL (`end_rate_limit_episode`), so the cap's park, deadline, cap instant and re-cap count survive and no recovery is filed or counted (final round R10). The restart-between-park-clear-and-lift and recycle-while-cap-in-flight windows are NOT covered by it and stay with their own card.
- `start.rs::lift_cleared_hold`'s explicit `drain()` on a not-held answer has no test and no mutant. It is reachable (a human clear or an overdue-park lift can win the race after `start_with` registers the handle), and then redundant and harmless: the winning lift has already drained.
- No mutant removes the `abandon_successor` loop-breaker clear alone (m8673 removes the park clear, and its test fails on the park before it reaches the cap instant), so that clear is asserted but not proven necessary: another part of the failure path may also clear it.
- The boundary where the stacked deferral keeps the killed-turn flag has no test: no deferral exists in Rust yet (card b36e57f1).

The `clean` leg (`box-r7-clean`, `EXIT=0`, 116 GB free) removed the box targets and temp directory; the host's own check target was removed too.

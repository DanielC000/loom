# Card bd882a5e: halt a split Rust manager recycle and serve `recycle_reattempt`

Decisions, verdicts, the marker writer and the named gaps: `docs/decisions/bd882a5e-halted-recycle.md`. Extends `judge/runs/1a3ce834/README.md` (the halt state).
Source cites are the reference copy `packages/daemon/src` of this branch.

## What was built

| TS (reference copy) | Rust |
|---|---|
| halt branch arms the watch and files the two nudge rows (sessions/service.ts:19854-19890) | `Recycler::halt` → `spawn_watch`, `Settler::nudge`; words in `recycle/text.rs` |
| `watchHaltedRecycleSuccessor` (:18634) | `recycle/watch.rs` (`watch` over the `Halted` trait; `HaltedWorld` is the real one), a tracked task ended by `Recycler::stop` |
| `recoverFleetAfterFailedRecycleSuccessor` (:18763) | `Settler::reclaim` (the settle's own `hand_fleet_back`, guarded through `recycle_claim_reclaim`) |
| 8d8a3647 guard, forward settle, `notifyPredecessorOfBlockedSelfRecycle` (:19556-19624, :19919) | `recycle/guard.rs`, `recycle_note_blocked` |
| `reattemptManagerOwnershipTransfer` (:19992), tool (mcp/orchestration.ts:6261) | `recycle/reattempt.rs`, `loom-mcp/src/recycle_reattempt.rs`, `ManagerRecycler::reattempt_manager` |
| `willRecoverAutomatically` / `isCrashRecoveryEligible` (orchestration/crash-recovery-watcher.ts:173, :270) | `recycle/recovery.rs` (pure predicate, `Recovery`, `Paused` trait) |
| the one-synchronous-turn guards | `loom-store/src/recycle_guard.rs`: four one-job guards; `recycle/lineage.rs`: one lock per lineage (fix round) |

The HALTED pending marker (`halted_recycle_pending_for`) has one writer, the boot reconcile (`recycle_reparent_halted_lineage`); a live halt leaves it null, pinned by
`a_halt_files_both_nudge_rows_whole_and_leaves_the_halted_marker_to_the_boot`.

## Fix round (rulings 1-11 of the Lead, from CR f0a5c117 and RPR 7bc2e30c on 72c8fb09f)

1. One async lock per predecessor (`recycle/lineage.rs`) taken by `reattempt`, the halted watch's reclaim and the forward settle.
2. A claim that finds the successor `AlreadyRetired` runs the idempotent hand-back again unless the hand-back FINISHED (fix round 2, ruling A, below); the watch retries a reclaim that failed midway on its next tick.
3. `Settler::alive_now` counts a registry `Starting` slot as alive (TS `pty.isAlive`, pty/host.ts:16702/:7386/:7497), for the watch, the reattempt, the guard and the settle.
4. `Settler::reclaim` reads the settled state before the predecessor's liveness.
5. The two absence checks wait for `settles_running() == 0` before asserting.
6. The 92c20eb9 lower bound is planted one millisecond BEFORE the alert; the settle's close (the general match) is pinned to cancel a question filed after a halted alert, and a resolved reattempt is pinned to hand such a question to the successor (it is moved first, so nothing is left to cancel).
7. A store failure inside `recycle_reattempt` answers `STORE_FAULT` and logs the cause.
8. One copy each: the retirement writes (`retire_recycle_successor`, shared with the settle's archive), the resolved predicate (`resolved_for`), the nudge row (`Settler::nudge`), the liveness read (`Settler::alive_now`); also one `banner_on_record`.
9. Records updated (cites, gap-4 consequence, KEEP/UPDATE moves); `notify_blocked` returns the banner computed from the prior events when its store job fails (no test: nothing fails that job on demand, named uncovered); a `{"handoffNote": null}` and a no-arguments test.
10. All box legs below were re-run through `gated-run` at the final code tip, logs committed unedited.

## Fix round 2 (rulings A-H of the Lead, from RPR 1a966843 and the Windows red at the fix tip)

- **A (MAJOR 1).** After a reattempt reclaimed, the still-live watch reclaimed again: the claim answered `AlreadyRetired` and the hand-back re-ran, filing `recycle_fleet_recovered` and the died nudge a second time (TS returns at service.ts:18658).
  `Settler::hand_fleet_back` now answers `Settled` (no event, no nudge) when the predecessor's log already holds a `recycle_fleet_recovered` naming this dead successor (`recovered_for`, the hand-back's last fallible step);
  otherwise the idempotent hand-back runs again. New test `a_live_watch_files_nothing_more_once_a_reattempt_has_finished_the_hand_back` (watch live; the reattempt queued first on the lineage lock, the watch second;
  waits `settles_running() == 0`; exactly one recovered event and one died nudge row). m7269 and the updated m7252 drop the check or the re-run; m7274 widens `recovered_for` to any successor. The README parity line above (fix-round item 2),
  the record's "A hand-back that fails midway" section and the `settle.rs` doc comment said the hand-back "always runs again"; all three now say what is true.
- **B (Windows red), diagnosed: a TEST timing band, not a product misclassification.** The watch's bound (`deadline`, `watch.rs` `watch()`) starts when the watch is spawned, at the halt; the old test then did `give_context`,
  `file_trigger` and `exit(1)` and relied on a 100 ms bound (`SHORT_TIMEOUT`) not having expired. A slow runner spends 100 ms before the exit is observed; at the bound the tick finds the successor still alive and not ready, so
  `raise_alert(waiting=false)` files `reason:"timeout"`, which is exactly what the Windows log shows (`windows-a9161b60c-cargo2/.../windows-cargo.txt`: `"reason": "timeout"` where `halted-waiting-crash-recovery` was expected, at `halted.rs:344`).
  The Windows log alone does not prove which tick it was; the restructure removes the dependency on it. The test now runs on the default (long) bound, waits until the successor is observably down (`!alive`), and only then runs a SECOND watch
  (`Recycler::watch_halted`, the same function the halt spawns, on a recycler whose bound is 100 ms) whose clock starts with the successor already down and resumable, so the alert can only be the waiting one. No timeout was widened.
  The other `SHORT_TIMEOUT` users (`recycle-timeout`, `recycle-cancel-lower-bound`) exercise the live settle and wait FOR the timeout alert; none asserts a state that must precede the bound.
- **B sweep (the Lead's note from card 16c6d9b7's judgebox run): `a_successor_that_never_confirms_raises_the_timeout_alert_and_a_late_ready_resolves_it_and_cancels_the_stale_question` failed once with `"pending"` vs `"cancelled"` (recycle_settle.rs:295 in that tree).**
  It is NOT a `SHORT_TIMEOUT` band: the bound only raises the alert the test waits for. It is an ordering race in the test: the live settle's `close_alert` files `recycle_fleet_resolved` FIRST and cancels the stale question AFTER (`settle.rs`),
  and the test waited for the resolved event and then read the question state once, so it can read between the two writes. Fixed by waiting for the effect itself (`until` the question is `cancelled`), as the neighbouring late-ready tests already did;
  the other readers of `question_state` are anchored on the marker's clear, a direct `await` of the settle, or the cancel itself. m7275 (the live settle's close cancels no question) is KILLED by this test (`box5-mutants.txt`). The race itself needs a delay
  between the two writes to show deterministically. A mutant that sleeps before the cancel could express it, but the fixed test passes under it by design (it waits for the effect), so it is no kill; the old form's failure is the card 16c6d9b7 log, not something re-run here.
- **C (MINOR 2).** `reattempt.rs` and `guard.rs` keep TS's wording around the resolution failure and carry `STORE_FAULT` in the parentheses; the cause is logged. Tests: `a_resolution_that_cannot_be_recorded_refuses_and_never_starts_the_settle...` (now exact) and the new `a_forward_settle_whose_resolution_cannot_be_recorded_refuses_without_the_store_error`; m7270 / m7271 put the raw error back.
- **D (MINOR 3).** m7272 moves the late-ready cancel's cutoff EARLIER than the alert (its year, via `replacen("20", "19", 1)` on the alert time); KILLED, but it does NOT discriminate the one-millisecond plant: the old 2000-01-01 plant dies under it too. The ruled mutant is m7314 (fix round 3): the cutoff is a SQL text compare
  (`loom-store/src/question_cancel.rs`, `created_at > ?`), so a one-second shift IS expressible as a string edit of that SQL (`strftime(..., ?, '-1 seconds')`). The earlier sentence "a string mutation cannot subtract 1 s" was false.
- **E (MINOR 4).** m7273 removes the lock in `HaltedWorld::reclaim`; KILLED. `queued_behind` takes an ASYNC `moved` probe, so the watch test fails at once with `left: 1 right: 2` (the actor count) when the watch moved the fleet, not after `until`'s 10 s.
- **F (NITs).** 5: the `Lineages` growth bound is recorded in the decision record (one small entry per halted predecessor of the process lifetime, no cleanup built). 6: `notify_blocked` logs its re-read error. 7: `RECOVERABLE_ROLES` cited at crash-recovery-watcher.ts:43.
  8: the record's deviation line names the degraded `timeout` alert after repeated reclaim failures.
- **G (records).** The three DELETED logs are restored byte-for-byte from the commits before their deletion and labelled in the table below; `mutants.json` was normalised with the EOL guard `--fix`; the three Windows downloads at the PRE-FIX trial merge are collected as `windows-a9161b60c-*`.
- **H.** Every box leg re-run at the new tip (below), logs under new names `box3-*`/`box4-*`/`box2-fmt`, committed as written. Windows requests rewritten and validated; Windows at the new tip is NOT run (the Lead pushes).

## Fix round 3 (rulings R1-R7 of the Lead, from CR 20a6d87b and RPR bdd5868e on 8558bac66)

- **R1 (CR MAJOR 1).** `Settler::hand_fleet_back` propagated nothing of the completion marker: it was filed through `Settler::file`, which logs and swallows, so a failed append answered "done" with no marker, stopped the watch's retry and let a later actor
  file the died nudge a second time. The `recycle_fleet_recovered` append is now propagated (`?`); the died nudge, the only step after it, stays best effort. Tests (`halted/hand_back.rs`): a trigger refuses the marker until a lift event exists;
  `Settler::reclaim` returns Err on the refused marker (no nudge, retirement committed), then after the lift finishes with exactly one marker and one died nudge, and a third call answers `Settled`; a reattempt answers `STORE_FAULT` with no marker and no nudge.
  m7276 re-swallows the append: KILLED at `d657f648b` (`box7-mutants-a.txt`). **At `43962db88` it SURVIVED (`box6-mutants-a.txt`, kept, labelled): that first version of the test lifted the fault after seeing the retirement, which the watch's hand-back could still be mid-way
  through, so the marker was filed after the lift even with the append swallowed. The test now drives `reclaim` itself, where the first call's Err is the anchor.** The watch's own retry of a failed reclaim is pinned by the unit script test in `recycle/watch/tests.rs` and, since round 4 (D3), end to end by `the_watch_retries_a_refused_hand_back_marker_on_its_next_tick_and_files_everything_once` (m7316).
- **R2 (CR MINOR 2).** `Settler::reclaim` answers `Settled` for an already-retired successor of a DEAD predecessor only when `hand_back_finished`; a half-done hand-back files the `successor-died` alert. Test
  `an_already_retired_successor_of_a_dead_predecessor_with_an_unfinished_hand_back_is_reported`. m7309: KILLED. m7254 (the old finished-case mutant) was re-pointed at the new condition.
- **R3 (CR MINOR 3, partial).** The reattempt and recycle_me tasks run in `settles` (tracked), so `Recycler::stop` waits for them. Tests: the tracked count rises by one while the lineage lock is held (`a_reattempt_runs_on_a_tracked_task...`,
  `a_recycle_runs_on_a_tracked_task...`, through the `ManagerRecycler` trait methods). m7310 / m7311 make each untracked: KILLED. **Not done, named in the record: the boot finish of a claimed-but-unrecovered lineage** (a restart between the claim and the last hand-back step; card b9cb561b; its live path, with no restart, is under "Not done / named gaps").
- **R4 (CR MINOR 4).** `RecycleError::into_refusal` maps a store fault to `STORE_FAULT` (cause logged) at the `recycle_manager` boundary; every other refusal keeps its words and the `barred` flag. Unit tests (`recycle/error/tests.rs`); m7312 hands the raw cause back: KILLED.
- **R5 (CR MINOR 5).** The halted watch re-reads the successor's liveness after it holds the lineage lock and decides again next tick when it is alive. Test `a_successor_brought_back_while_the_watch_waits_for_the_lineage_is_never_reclaimed` (a held start gives the successor a `Starting` slot while the watch's reclaim is queued). m7313: KILLED.
- **R6 (RPR MINOR 1).** m7314 shifts the late-ready cancel's cutoff one second before the alert (an SQL edit of `question_cancel.rs`); KILLED by `the_late_ready_cancel_spares_a_question_filed_before_the_alert`. m7272 stays in the records, labelled as not discriminating the plant.
- **R7 (NITs).** The `Lineages` growth text (the bound is the distinct manager sessions that ever call `recycle_reattempt` or halt, since the reattempt locks before it validates the caller), the missing-successor-row `Claimed` with no retired marker, "24 tests", the glued bullet,
  "last fallible step" and the timing-shift sentence are fixed in the record and here.
- **Evidence (judgebox, every leg through `gated-run --remote judgebox`):** code tip `d657f648b` (the m7276 test fix on `43962db88`; `crates/` differs between them only in `halted/hand_back.rs`).

| leg | log | result |
|---|---|---|
| `cargo fmt --all -- --check` | `box7-fmt.txt` (`box6-fmt.txt` at `43962db88`) | EXIT 0 |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | `box7-clippy.txt` (`box6-clippy.txt`) | EXIT 0 |
| `cargo --locked xtask ci` | `box7-xtask.txt` (`box6-xtask.txt`) | EXIT 0 |
| `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` | `box7-test.txt` (`box6-test.txt`) | EXIT 0; 4538 passed, 0 failed, both |
| new mutants m7276, m7309-m7314 | `box7-mutants-a.txt` | EXIT 0; 7 of 7 KILLED, each by an assertion with a control (`ran=1 failed=0`) |
| the same set at `43962db88` | `box6-mutants-a.txt` | EXIT 0; 6 of 7 KILLED, **m7276 SURVIVED** (above); superseded by `box7-mutants-a.txt` |
| m7230-m7236, m7247 | `box6-mutants-b.txt` (`43962db88`) | EXIT 0; 8 of 8 KILLED |
| m7248-m7256 | `box6-mutants-c.txt` (`43962db88`) | EXIT 0; 9 of 9 KILLED (m7254 re-pointed at the new condition) |
| m7269-m7275 | `box6-mutants-d.txt` (`43962db88`) | EXIT 0; 7 of 7 KILLED |
| scenarios r11 x3 | `box7-scenarios-r11.txt` | EXIT 1: 1 of 3 green; r11-1/r11-2 red only on their one 8d661ee4 delivery check each |
| scenarios r13 x2 | `box7-scenarios-r13.txt` | EXIT 1: 0 of 2 green; each red only on the `(setup)` exit-archive check (b9aa738d) |

All 31 mutants (m7230-m7275 as before, plus the 7 new) are KILLED at the final code; b, c and d ran at `43962db88`, whose code differs from the final tip only in a test file none of their filters runs.

- **Windows, PRE-FIX collected** (trial merge `347e24c5231ab55f1e970e8db680cf2e5fdd7dbc` = `1d0f763a3` on rust-port `290bd2f32`; these do not cover round 3): `windows-347e24c52-cargo1/` (run 49078733641, EXIT 0, 46 passed), `windows-347e24c52-cargo2/`
  (run 49078733922, EXIT 0, 24 passed: the restructured waiting-alert test is GREEN on Windows, which is what ruling B asked to see) and `windows-347e24c52-scenarios/` (run 49078734027, EXIT 1, the same four known reds).

## Fix round 4 (rulings D1-D6, from CR 2b6e348f and RPR 73912bf5 on 892f37d65)

- **D1.** Two missing deviations are in "Deviations from TS" and in the record as UPDATE lines, with TS cites: round 3 R2 (a retired successor of a dead predecessor with an unfinished hand-back is reported; TS returns silently, service.ts:18658) and R4 (`recycle_me` answers `STORE_FAULT`; TS answers the raw `e.message`, mcp/orchestration.ts:6236-6252). The `settle.rs` doc comment of `reclaim` now says DEVIATION.
- **D2.** The false README sentences are rewritten (the Windows requests and the 32-test halted filter, fix round 2's Windows runs, the contradictory gap lines, the rule-breach list including round 3's `sed -i` with no file argument). The claimed-but-unrecovered hand-back is a named gap with its live path, card b9cb561b.
- **D3.** `the_watch_retries_a_refused_hand_back_marker_on_its_next_tick_and_files_everything_once`: the WATCH itself (`Recycler::watch_halted`, bound 100 ms, the successor already down) meets a refused marker; the degraded `timeout` alert is the anchor behind a failed attempt (it is filed in the tick after that tick's reclaim attempt); after the lift the watch returns `Reclaimed` with exactly one marker and one died nudge.
  m7316 (`Err(..) => false` becomes `true`: the watch ends on a failed reclaim) is KILLED at the `!task.is_finished()` assertion.
- **D4.** `a_store_fault_inside_a_recycle_answers_the_store_fault_through_the_tool` calls `ManagerRecycler::recycle_manager` with an undecodable `turn_seq` on the caller's row (the guard's first read fails) and asserts the exact `STORE_FAULT` text. m7315 (the tool boundary hands over `error.to_string()`) is KILLED; the mutant's output shows the raw cause that would have leaked.
- **D5.** The R2 test asserts `archived_at.is_some()` before its second reclaim.
- **D6.** The m7272 line cross-references m7314.
- **Evidence (judgebox, every leg through `gated-run --remote judgebox`):**

| leg | log | result |
|---|---|---|
| fmt | `box8-fmt.txt` at `22978ce07`: EXIT 1 (FAILED, one rustfmt wrap in `hand_back.rs`; kept). `box9-fmt.txt` at `49725e628`: EXIT 0 | the wrap is the only code difference between the two tips |
| clippy -D warnings | `box8-clippy.txt` at `22978ce07` | EXIT 0 |
| `cargo --locked xtask ci` | `box8-xtask.txt` at `22978ce07` | EXIT 0 |
| `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` | `box8-test.txt` at `22978ce07` | EXIT 0; 4540 passed, 0 failed |
| m7315, m7316 and the six round-3 mutants whose filters run `hand_back.rs` (m7276, m7309-m7313) | `box9-mutants.txt` at `49725e628` | EXIT 0; 8 of 8 KILLED, each with a control (`ran=1 failed=0`) and an assertion |

The other round-3 mutants (m7230-m7275, m7314) run no test of `hand_back.rs`; their kills at `43962db88` / `d657f648b` (`box6-*`, `box7-*`) stand.
- **Windows:** the round-3 runs are collected (trial merge `334977a8c`): `windows-334977a8c-cargo1/` (run 49083369804, EXIT 0, 48 passed), `windows-334977a8c-cargo2/` (run 49083432400, EXIT 0, 30 passed) and `windows-334977a8c-scenarios/` (run 49083496296, EXIT 1: the same four known reds).
  Round 4's new tests (the 8 of `hand_back.rs`) have a validated request, `request-cargo-r4.json`, and ran on the box and on Windows: `windows-ccb31d730-r4/` (run 49086522404, trial merge `ccb31d730`, snapshot `ecbb78cc1...`, EXIT 0, 8 passed, 0 failed, all 8 expected tests present).

**r13's `archivedAt` / "un-archived" checks are VACUOUS on the Rust daemon until card b9aa738d (no exit-time archive):** the two r13 scenarios' own setup check goes red first, and
nothing a Rust test asserts about a predecessor's `archivedAt` after a hard stop can differ from "never archived".

## Evidence of fix round 2 (judgebox, every leg through `gated-run --remote judgebox`, committed tip, `--locked`; the numbers to cite)

Final code tip: `8558bac66` (fmt, clippy, test, xtask and m7255/m7275 run on it, the `box5-*` logs). Its only difference from `8d931c8f3` (the `box3-*` logs) and `6c1d30c6c` (the `box4-*` mutant and scenario logs) in `crates/` is one assertion line in
`resume/tests/recycle_settle.rs` (the sweep item below); the `box3-*`/`box4-*` legs are kept and are earlier-tip evidence for everything else. Each log is the scrubbed `gated-run` output of `leg.sh` and ends in `EXIT=<code>`; nothing was copied or edited by hand.

| leg | log | result |
|---|---|---|
| `cargo fmt --all -- --check` | `box5-fmt.txt` (earlier tip: `box3-fmt.txt`) | EXIT 0 |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | `box5-clippy.txt` (`box3-clippy.txt`) | EXIT 0 |
| `cargo --locked xtask ci` | `box5-xtask.txt` (`box3-xtask.txt`) | EXIT 0 |
| `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` | `box5-test.txt` (`box3-test.txt`) | EXIT 0; 4530 passed, 0 failed (the sum of the log's `test result:` lines), both |
| the fixed test alone | `box5-unit.txt` | EXIT 0; 1 passed |
| mutants m7255, m7275 (final tip) | `box5-mutants.txt` | EXIT 0; 2 of 2 KILLED |
| mutants m7269-m7274 (new) | `box4-mutants-a.txt` | EXIT 0; 6 of 6 KILLED, each by an assertion (`ran=1 failed=1`, control `ran=1 failed=0`) |
| mutants m7230-m7236, m7247 | `box4-mutants-b.txt` | EXIT 0; 8 of 8 KILLED |
| mutants m7248-m7256 | `box4-mutants-c.txt` | EXIT 0; 9 of 9 KILLED |
| scenarios r11 x3 | `box4-scenarios-r11.txt` | EXIT 1: 1 of 3 green (r11-3); r11-1 and r11-2 red only on their one delivery check each (8d661ee4) |
| scenarios r13 x2 | `box4-scenarios-r13.txt` | EXIT 1: 0 of 2 green; each red only on `(setup) the predecessor is no longer live and its exit archived it` (b9aa738d) |

All 23 mutants (the 17 of the previous round and the 6 new) are KILLED at this code. m7252 was re-pointed at the completion-checked line (its old text no longer exists); it is the same mutation intent: an already-retired successor moves nothing.
m7269-m7274 (ids assigned by the Lead):

| id | mutant | killed by |
|---|---|---|
| m7269 | an already-retired successor's hand-back is run again even when its recovery is filed | `a_live_watch_files_nothing_more_once_a_reattempt_has_finished_the_hand_back` (`left: 2 right: 1`) |
| m7270 | a reattempt's unrecordable resolution hands the agent the raw store error | `a_resolution_that_cannot_be_recorded_refuses_and_never_starts_the_settle...` |
| m7271 | a forward settle's unrecordable resolution hands the agent the raw store error | `a_forward_settle_whose_resolution_cannot_be_recorded_refuses_without_the_store_error` |
| m7272 | the late-ready cancel's cutoff is earlier than the alert | `the_late_ready_cancel_spares_a_question_filed_before_the_alert` (`left: "cancelled" right: "pending"`) |
| m7273 | the halted watch's reclaim takes no lineage lock | `the_watchs_reclaim_queues_behind_an_actor_that_is_inside_its_move_...` (`left: 1 right: 2`, at once) |
| m7274 | a finished hand-back is read for any successor | `a_finished_hand_back_is_read_only_for_the_successor_it_names` (loom-store) |

Still uncovered: `notify_blocked`'s store-error banner (nothing fails that job on demand; the re-read log is untested); the m7272 mutation is a year shift, not a 1 ms or 1 s shift, and does NOT discriminate the 1 ms plant (m7314, fix round 3, is the one-second SQL shift that does);
the waiting-alert test runs its own second watch, so the halt's own spawn of the watch is exercised by the other end-to-end watch tests, not by that one.

### ABORTED / failed logs (kept, nothing cited from them)

| log | what it was |
|---|---|
| `box-mutants.txt` | ABORTED: `EXIT=124`, the mutants leg hit its own `timeout 3000`. Restored byte-for-byte from the commit before its deletion. |
| `box-mutants-2.txt` | ABORTED: `EXIT=124`, hung on m7253 (the test left a blocked spawn thread when its assertion failed; fixed by `OpenHeldStart`). Restored byte-for-byte. |
| `box-fmt-0.txt` | FAILED: `EXIT=1`, a rustfmt diff in an earlier tip. Restored byte-for-byte. |
| `box2-fmt.txt` | FAILED: `EXIT=1`, one rustfmt diff (the `recycle_guard` re-export in `loom-store/src/lib.rs`) at `0eac72822`; fixed in `8d931c8f3`, then `box3-fmt.txt` EXIT 0. |

## Evidence of the previous round (tip `90c4b11ad`; superseded, kept for the record, the numbers above are the ones to cite)

Final code tip of every leg in this section: `90c4b11ad4e02d5eecb437ac6099f412e612384c`. Each log is the scrubbed
`gated-run` output of `leg.sh` and ends in `EXIT=<code>`; nothing was copied or edited by hand.

| leg | log | result |
|---|---|---|
| `cargo fmt --all -- --check` | `box-fmt.txt` | EXIT 0 |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | `box-clippy.txt` | EXIT 0 |
| `cargo --locked xtask ci` | `box-xtask.txt` | EXIT 0 |
| `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` | `box-test.txt` | EXIT 0; 4526 passed, 0 failed (the sum of the log's `test result:` lines) |
| mutants m7230-m7236 | `box-mutants-a.txt` | EXIT 0; 7 of 7 KILLED |
| mutants m7247-m7252 | `box-mutants-b.txt` | EXIT 0; 6 of 6 KILLED |
| mutants m7253-m7256 | `box-mutants-c.txt` | EXIT 0; 4 of 4 KILLED |
| scenarios r11 x3 | `box-scenarios-r11.txt` | EXIT 1: 1 of 3 green (below) |
| scenarios r13 x2 | `box-scenarios-r13.txt` | EXIT 1: 0 of 2 green (below) |

The mutant legs run `judge/runs/cc7649ae/mutate.mjs`: each distinct (crate, filter) ran unmutated first (control: 1 test ran, 0 failed), then every
mutant FAILED exactly its target test by an assertion (`ran=1 failed=1`, a panic message in the log), and the harness restored and re-checked the source hash. A first mutants run
at an earlier tip hung on m7253 until the leg's own `timeout`: the new test left a blocked spawn thread when its assertion failed. The test now opens the hold on drop
(`OpenHeldStart`); that run's log is kept as the ABORTED `box-mutants-2.txt` and nothing is cited from it. The numbers of THIS section are the previous round's, superseded by fix round 2 above.

### Mutants (17)

| id | mutant | killed by |
|---|---|---|
| m7230 | the halt starts a settle (stops the predecessor) | `a_ready_halted_successor_closes_the_alert_and_cancels_no_question` |
| m7231 | the watch stands down on any resolved marker (now the one `resolved_for` predicate) | `only_a_marker_naming_this_successor_ends_the_watch` |
| m7232 | a reattempt starts the settle before the marker is filed | `a_resolution_that_cannot_be_recorded_refuses_and_never_starts_the_settle...` |
| m7233 | the guard admits a halted successor's self-recycle | `a_halted_successors_self_recycle_is_refused_once_per_channel...` |
| m7234 | the blocked note dedupes on the successor alone | `a_blocked_note_is_deduped_per_channel_and_the_dead_one_stamps_the_banner` |
| m7235 | the halted watch's ready branch cancels questions | `a_ready_halted_successor_closes_the_alert_and_cancels_no_question` |
| m7236 | a reattempt reclaims a resumable successor with a turn | `a_reattempt_never_reclaims_a_resumable_successor_that_completed_a_turn...` |
| m7247 | the late-ready cancel loses its lower bound | `the_late_ready_cancel_spares_a_question_filed_before_the_alert` (q0 now 1 ms before the alert) |
| m7248 | a still-split reattempt files no failure event | `a_reattempt_with_a_step_still_failing_stays_split_and_files_the_failure` |
| m7249 | the reattempt note is relayed raw | `a_forged_frame_in_the_note_is_escaped_and_only_the_notices_own_prefix_is_live` |
| m7250 | a reclaim claims a lineage a reattempt resolved | `a_resolved_lineage_is_never_reclaimed` |
| m7251 | a reattempt takes no lineage lock | `a_reattempt_queues_behind_an_actor_that_is_inside_its_move_and_then_resolves_wholly` |
| m7252 | an already-retired successor answers settled instead of finishing the hand-back | `a_hand_back_that_failed_after_the_claim_is_completed_by_the_next_reclaim` |
| m7253 | a successor mid-start is read as dead | `a_successor_whose_start_is_in_progress_is_alive_and_is_never_reclaimed` |
| m7254 | the predecessor-alive branch comes before the settled state | `an_already_retired_successor_of_a_dead_predecessor_files_no_successor_died_alert` |
| m7255 | the settle's close cancels no question filed after a halted alert | `the_settles_close_cancels_a_question_filed_after_a_halted_alert_and_spares_an_earlier_one` |
| m7256 | a forward settle takes no lineage lock | `a_forward_settle_queues_behind_an_actor_that_is_inside_its_move` |

What no mutant covers: the halted watch's own lineage lock (`the_watchs_reclaim_queues_behind...` pins it, but removing the lock in `HaltedWorld::reclaim` was not mutated: m7251 and m7256
are the two sites with the spare ids used); the watch's and the settle's `Fleet::alive` use of a `Starting` slot (they share `alive_now`, which m7253 mutates, but only the reattempt's
down branch is observed through it); `notify_blocked`'s store-error banner; the barrier test of the one-job guards is a simultaneous release of two store jobs (8 rounds), not a held
interleave of the multi-job moves (that is what the lineage tests are for).

### Scenarios on the Rust binary (box, 5 ids, `db-halted-recycle-*`): 1/5 green

| scenario | result |
|---|---|
| r11-1 a wake that cannot change owner halts the handoff | RED, one check: `x the predecessor is nudged that its handoff failed and names the stranded wake -- undefined` (the named `nudged(FAILED)`, delivery is 8d661ee4) |
| r11-2 a halted successor cannot recycle itself until its predecessor resolves | RED, one check: `x (control) the predecessor received the blocked nudge naming the successor -- undefined` (the named `nudged(BLOCKED)`) |
| r11-3 a dead predecessor is settled forward | GREEN |
| r13-1 a killed and archived predecessor gets the banner | RED, one check: `x (setup) the predecessor is no longer live and its exit archived it -- expected ["exited",200,<id>] got ["exited",404,null]` (b9aa738d) |
| r13-2 a live-channel block does not suppress the dead-channel banner | RED, one check: the same `(setup) ... its exit archived it` (b9aa738d) |

No scenario was edited or skipped. The two r13 reds are the missing exit-time archive; every other check of both r13 scenarios passes.

### Windows

- **Collected, at the PREVIOUS tip `72c8fb09f`** (snapshots `4697931d5...` run 49056136866, `d81637fa5...` run 49056191558): `windows-72c8fb09f-cargo/` (EXIT 0, 54 passed, 0 failed) and
  `windows-72c8fb09f-scenarios/` (EXIT 1: r11-3 green; r11-1/r11-2 red only on the two delivery checks; r13-1/r13-2 red only on the exit-archive setup check). These do NOT cover the fix round's code.
- **Collected, PRE-FIX, at the trial merge `a9161b60cbd2716b118782e6a22c8e31f64133da`** (= the previous tip merged onto rust-port `b2e46a05e`): `windows-a9161b60c-cargo1/` (snapshot `aa27a0322...`, run 49070896044: EXIT 0, 45 passed, 0 failed),
  `windows-a9161b60c-cargo2/` (snapshot `83ad7acfd...`, run 49070896504: **EXIT 101, 21 passed, 1 failed:
  `resume::tests::recycle_settle::halted::the_watch_waits_for_a_resumable_successor_with_a_trigger_and_alerts_once_that_it_is_waiting`**, `halted.rs:344`, `reason: "timeout"` where `halted-waiting-crash-recovery` was expected; diagnosed under B above) and
  `windows-a9161b60c-scenarios/` (snapshot `545ebfcf0...`, run 49070896322: EXIT 1, the same four known reds). The red test is RESTRUCTURED here, so that run does not cover the new code.
- **Fix round 2's requests** (`request-cargo-1.json`, `request-cargo-2.json`, `request-scenarios.json`) were validated with `node judge/runs/bd882a5e/validate-requests.mjs` and RAN on Windows at the trial merge `347e24c52` (collected below, round 3's section); the files since changed for rounds 3 and 4, so they describe the LATEST tests: `request-cargo-1.json` has 7 filters
  (`recycle::lineage::tests`, `recycle::watch::tests`, `recycle::recovery::tests`, `recycle::text::tests`, `recycle::error::tests`, `recycle_guard::tests`, `recycle_reattempt::tests`) and 16 expected tests; `request-cargo-2.json` filters `recycle_settle::halted`, which runs 32 tests at round 4
  (30 at round 3; the 8 tests of `halted/hand_back.rs` included), and lists 16 of them (maximum 16).

## Not done / named gaps

- Delivery of every nudge row (card 8d661ee4); `recycle_reattempt_handoff_undelivered` is filed only when the row write itself fails.
- `will_recover_automatically` answers false in production until the Rust crash-recovery watcher exists (8d661ee4); both branches are pinned (unit, and end to end with a planted trigger). **Consequence:** until then the
  halted watch reclaims, and so retires dead, a crashed-but-resumable successor that completed turns: irreversible loss of its context (TS's recovery-disabled world).
- The exit-time archive the two r13 setups need (b9aa738d).
- **A claimed-but-unrecovered hand-back is never finished (card b9cb561b, scope widened there).** The retirement commits before the hand-back's last fallible step; if that step fails (a store fault) or the daemon stops in between, nothing re-runs it. Two paths:
  (1) a stop or crash between the claim and the marker: the boot's halted reconcile skips a lineage whose link is cut (`recover/halted.rs:98`);
  (2) the LIVE path (CR 2b6e348f): the halted watch ends on `SuccessorReady`, the successor then dies, a `recycle_reattempt` claims it and hits a store fault after the claim committed; a retry finds no halted successor, there is no watch, the boot skips a cut link, and a live predecessor gets no alert.
  Round 3 only made a graceful stop WAIT for the reattempt and recycle tasks (tracked in `settles`) and made the watch retry.
- Windows at the round-4 tip: ONE cargo request for the round's new and changed tests is written and validated (`request-cargo-r4.json`: the 8 tests of `halted/hand_back.rs`); it ran on Windows at the trial merge `ccb31d730` (run 49086522404, EXIT 0, 8 of 8; `windows-ccb31d730-r4/`). Rounds 2 and 3 ran on Windows at the trial merges `347e24c52` and `334977a8c` (collected below). Round 4's code is covered on Windows by that run for `hand_back.rs` only; its other tests were not re-run there.

## Deviations from TS (none silent)

- The reattempt handoff note is neutralised (b3635c3b): TS relays it raw (service.ts:20066).
- A store failure inside `recycle_reattempt` answers `STORE_FAULT`; TS answers the raw `e.message`; the two resolution-failure refusals keep TS's words with `STORE_FAULT` in the parentheses.
- A reclaim that finds the lineage already resolved moves nothing and a reattempt refuses with its own text: TS cannot reach it. An already-retired successor whose hand-back finished (its `recycle_fleet_recovered` is filed) answers `Settled` as TS returns at service.ts:18658; an unfinished one runs the hand-back again (TS's unguarded recovery has no claim, so it always runs).
- The halted watch retries a reclaim that failed midway; in TS an exception ends the watch. After repeated failures the watch raises the degraded `timeout` alert once its bound passes.
- **Round 3 R2:** TS's halted watch returns silently once `recycle_successor_retired` exists (service.ts:18658), so TS NEVER files `successor-died` for a retired successor of a dead predecessor. Rust files it when the hand-back is UNFINISHED (no `recycle_fleet_recovered`), because nothing will finish it.
- **Round 3 R4:** TS `recycle_me` answers the raw `e.message` (mcp/orchestration.ts:6236-6252); Rust answers `STORE_FAULT` through `RecycleError::into_refusal` (recycle.rs:258) for `recycle_me` too, not only `recycle_reattempt`; the cause is logged.
- Per-lineage lock: TS needs none (synchronous).
- The reference copy's `RECOVERABLE_ROLES` has no `operator`; the frozen tag does. This build follows the reference copy.

## Rule breaches (disclosed)

- Previous round: one `sed -i` on `judge/runs/bd882a5e/mutants.json` (a one-token filter rename); its line endings were normalised this round with the EOL guard `--fix`, which also rewrote the working-tree line endings of the other logs here to the repository policy (the committed blobs are unchanged).
- Round 2: none known. One `python -` call without input hung and was stopped by its task id; it wrote nothing.
- Round 3: one `sed -i` with no file argument slipped into a shell line; it errored and wrote nothing.
- Round 4: none known.

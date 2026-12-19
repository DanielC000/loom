# b9cb561b — finishing a claimed but unrecovered Rust recycle hand-back

Record: `docs/decisions/b9cb561b-hand-back-finish.md`. Extends `judge/runs/bd882a5e/README.md` (its "named gap"). Every box log here is the unedited output of
`node judge/tools/gated-run.mjs --remote judgebox ... sh judge/runs/b9cb561b/leg.sh <commit> <leg>` (`leg.sh` is this card's copy of bd882a5e's: a fresh
`git archive` of the COMMITTED tip on the box, `--locked`, nice 10, TMPDIR outside the checkout, MemAvailable floor), ending in `EXIT=<code>`.

## Windows evidence of rounds 4 and 5 (collected through `gated-run` with `collect.mjs --snapshot`)

**Round 4** (`windows-round4-{loom,loom-b,loom-c,loom-d,store,store-b}/`, logs `collect-windows-round4-*.txt`): the Lead's trial merge `89eb4c23b` of `776a35536`; snapshots `81e699a2f`, `b3cbdf93c`, `01f88059d`,
`4dbb360c3`, `baf53c94c`, `f3affbd76`; 26, 17, 15, 6, 16 and 4 tests passed, 0 failed, every expected test ok (16/16, 9/9, 15/15, 6/6, 16/16, 4/4). They cover round 4's code (`64956a599`) and say nothing about the final round.

**Round 5, the final round** (`windows-round5-{loom,loom-b,loom-c,loom-d,loom-e,store,store-b}/`, logs `collect-windows-round5-*.txt`): the Lead's single trial merge `84fbdace8` of the tip `5e8381a17` onto rust-port `69d72003e`,
so they are the post-b9aa crate-drift and final-round Windows evidence. Snapshots `b5992d7b3`, `979c40c15`, `6eb91fef0`, `ee68f65f4`, `e3e40e405`, `a726a38c9`, `a24be709e`; 27, 17, 16, 6, 3, 17 and 5 tests passed, 0 failed,
every expected test ok (16/16, 9/9, 15/15, 6/6, 3/3, 16/16, 5/5), EXIT=0. They cover the final round's code (`97f7f85a3`).

## FINAL ROUND tip (box)

Rulings T1-T6 and the S3-shape ruling. The code last changed at `97f7f85a3`; every leg below ran at that commit (a fresh `git archive`), except the mutant logs `box-mutants-18/19.txt` (see below). Order: fmt, clippy,
xtask, test, mutants; one lane at a time, `JUDGE_WSL_EXE=none`, `--min-kb 524288`.

| Leg | Log | Result |
|---|---|---|
| `cargo fmt --all -- --check` | `box-fmt-19.txt` | EXIT 0 |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | `box-clippy-13.txt` | EXIT 0 |
| `cargo --locked xtask ci` | `box-xtask-13.txt` | EXIT 0 |
| `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` | `box-test-13.txt` | EXIT 0; 4675 passed, 0 failed |
| mutants m7327 m7328 m7396 m7412 m7416 m7418-m7430 | `box-mutants-17.txt` | 17 KILLED, each with an unmutated control (1 ran, 0 failed); m7429 MISBUILT (an untyped collect in its replacement) |
| m7429 (re-typed spec, `mutants.json` changed only) | `box-mutants-18.txt` | KILLED, control 1/0 |
| m7347-m7350 (m7347's spec re-pointed: the boot finish's body moved into `boot_finish`) | `box-mutants-19.txt` | 4 of 4 KILLED, controls 1/0 |

New ids: **m7428** (T1: `boot_finish` passes no pass to `recovery_ended`), **m7429** (T2: the markers are written one by one) and **m7430** (T5: `UNFINISHED` ordered by `r.ts` again). Killing assertions: m7428
`finish.rs:139` (`polled.is_err()`: the body is polled once under a pass that has not ended, and the list is never polled), m7429 `owed.rs:238` (no marker survives the second pair's failure), m7430
`recycle_finish/tests.rs:127`. T1 is deterministic with no clock and no race: the body is `Recycler::boot_finish(recovered, owed)` and the list of owed pairs is its parameter, so the test sees whether it was
polled. The re-run mutants whose targets this round touched or that share a log with them: m7327, m7328, m7396, m7412, m7416, m7418-m7427 (all killed by an assert line at the same sites as before, per
`box-mutants-17.txt`), m7347-m7350. The other 36 card mutants target text this round did not move and were last killed at `64956a599` (`box-mutants-14/15/16.txt`); they were not re-run.

What each ruling is, where it is tested: T2 `a_marker_that_fails_for_one_pair_ends_no_pairs_episode` (the new store call `Store::event_append_all`); T3 the store's `a_halt_of_the_pair_itself_or_of_another_predecessor_...`
(now also another predecessor's retirement; **no mutant of its own**: the three ids are spent); T4 the comment of `for_session` and D12 (the migration backfills `seq = rowid`, so only a test's hand-made row lacks
it); T5 `owed_pairs_are_listed_in_the_order_they_were_retired_whatever_their_stamps`; T6 the per-actor read test is renamed `the_per_actor_reads_are_scoped_and_the_session_read_is_in_log_order`. **S3's shape** is kept as the
refusal (an MCP error) naming the reclaimed pair and the faulting pair: a Rust-only shape, since TS has no owed pairs and so no partial pass.

**Not covered (named).** `spawn_boot_finish`'s own hand-off into `boot_finish` (a mutant passing `None` there) is killed only by the best-effort end-to-end test, not deterministically; the `main.rs` wiring has no test.
T3 and T4 have no mutant. Every new test is proved red only by its mutant.

**Windows requests for the final round (VALIDATED, not run):** `request-cargo-loom-e.json` (3 expected: the two boot-finish tests and the one-transaction marker test) and the updated `request-cargo-store-b.json`
(5 expected: the `replacement_of` tests, the renamed per-actor read test and the owed-order test); `validate-requests-2.txt` says all valid. The earlier four loom requests and `request-cargo-store.json` are unchanged and
cover tests this round did not touch. The push and the hosted run are the Lead's.

**Disclosures.** No cargo ran on this host this round; fmt, clippy, xtask, test and mutants all ran on the box through `gated-run`.

## FIX ROUND 4 tip (box)

Rulings S1-S8 (CR e1e20964, RPR 08e529d9). The code last changed at `64956a599` (a fresh `git archive` of that committed tip for the workspace test and all 54 mutants); fmt, clippy and xtask ran again
at `9fed9d0c2` (it adds only logs, requests and the round-3 Windows evidence, so the code those legs saw is the same). Order: fmt, clippy, xtask, test, mutants; one lane at a time, `JUDGE_WSL_EXE=none`,
`--min-kb 524288`, `JUDGE_SCRUB_EXTRA_HOMES` = the box home.

| Leg | Log | Result |
|---|---|---|
| `cargo fmt --all -- --check` | `box-fmt-18.txt` | EXIT 0 |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | `box-clippy-12.txt` | EXIT 0 |
| `cargo --locked xtask ci` | `box-xtask-12.txt` | EXIT 0 |
| `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` | `box-test-12.txt` | EXIT 0; 4672 passed, 0 failed (the sum of the log's `test result:` lines) |
| mutants m7327-m7336, m7347-m7350, m7371-m7374 | `box-mutants-14.txt` | 18 of 18 KILLED |
| mutants m7375-m7378, m7387-m7397, m7407-m7409 | `box-mutants-15.txt` | 18 of 18 KILLED |
| mutants m7410-m7427 | `box-mutants-16.txt` | 18 of 18 KILLED |

All 54 card mutants (round 1: m7327-m7336, m7347-m7350, m7371-m7378; round 2: m7387-m7397; round 3: m7407-m7417; round 4: m7418-m7427) are killed at this tip. Every target filter has an unmutated
control (1 test ran, 0 failed: 49 control lines across the three logs, none with a failure). Every first panic site read from the three logs is an `assert!`/`assert_eq!`/`assert_ne!` line, with two named
instruments that are not assertions about behaviour: m7375's test panics on purpose (`finish/tests.rs:14`) and the kill is the `assert_eq!` after it (`:17`), and m7349 dies on `assert!(stopped.is_ok())`
over a 10 s `timeout` ("a stop returns" has no event to wait on). Predictions were written first: `mutant-predictions-round4.txt`. Specs that this round's code moved were re-pointed, keeping their ids:
m7332, m7378, m7389, m7397, m7410, m7412, m7413, m7414, and m7416 (S7 NIT-1: now the faithful wall-clock mutant `ts < strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND ?4 = ?4`, so it no longer duplicates m7388); a check that
every `old` text occurs exactly once in its file passes for all 54.

| Id | Behaviour | Killing assertion (log line) |
|---|---|---|
| m7416 | S7 NIT-1: the boot scope by wall clock | `owed.rs:342` `exitedWorkers` present |
| m7418 | S1: the episode boundary is keyed on the deduped stranded alert again | `owed.rs:14` the `refused` helper (episode 3's first recycle proceeds) |
| m7419 | S2: the replacement comes from the retirement event alone | `lineage/tests.rs:216` the halt-only route names nobody |
| m7420 | S5: a predecessor's events are read in wall-clock order | `owed.rs:256` `(refusal 2 of 3)` |
| m7421 | S8: the boot finish's wait on the recovery pass never waits | `finish.rs:115` `pending.is_err()` |
| m7422 | S7 NIT-2: a later retirement sets a pair aside for good (reopening dropped) | `recycle_finish/tests.rs:112` |
| m7423 | S7 NIT-4 (Q13): a refusal row carries the refused pair as its worker | `owed.rs:96` |
| m7424 | S3: a reattempt that finishes one pair and faults on another forgets the finished one | `finish.rs:358` `assert_ne!(.., STORE_FAULT)` |
| m7425 | S4: the alert for an unreadable owed list carries a null `deadSuccessorId` | `owed.rs:139` |
| m7426 | S6 case 1: a recycle that refuses for another pair still proceeds (and would write the marker) | `owed.rs:14` |
| m7427 | S1: the recycle proceeds although the episode marker could not be written | `owed.rs:14` (the helper's `matches!` over the refusal) |

What each ruling is, where it is tested: S1 and S6 `every_episode_of_a_reopened_pair_...` (three episodes), `the_recycle_after_the_bound_proceeds_only_once_its_episode_boundary_is_durable`,
`an_alert_filed_while_another_pair_refuses_...` (case 1) and `a_proceed_whose_start_fails_resets_the_count` (case 2); S2 `the_nudge_of_a_pair_the_halted_reconcile_reopened_...`, `the_nudge_of_a_pair_reopened_twice_...`
(g2, not g1) and the store's `replacement_of` tests; S3 `a_reattempt_that_finishes_one_pair_and_faults_on_another_names_both`; S4 `an_alert_for_an_unreadable_owed_list_names_no_pair`; S5
`a_refusal_stamped_earlier_than_the_marker_but_appended_after_it_is_counted`; S8 `the_boot_finish_waits_for_the_recovery_pass_to_end` (one poll, no clock) and an end-to-end
`a_boot_finish_started_before_the_recovery_pass_resumed_the_predecessor_files_no_died_alert`.

**Not covered (named).**
- S8's end-to-end test is a best-effort consequence check: with the wait dropped inside `spawn_boot_finish` (its call into `recovery_ended` passing `None`) it fails only if the early finisher reads the dead predecessor before the test resumes it. The deterministic
  kill is m7421. The `main.rs` wiring (`recovery.map(RecoveryTask::ended)`) has no test: no crate test boots `main`, and no mutant covers it.
- S2's "latest, not first" choice (two reopenings) is asserted but has no mutant of its own (m7419 covers the halted route).
- S6 case 2 and the marker's write ordering are asserted; no mutant moves the marker after the start.
- The marker rides a registered kind (no new kind, K7); its consumers were read (the record names them). The attention-push port still owes the `hand-back-stranded` rendering (D10).
- Not run at a parent commit: every new test is proved red by its mutant, not by running it at `da1ab786b`. Still no real-restart test of the boot instant.
- Boot rows written before the `seq` counter existed sort first, in rowid order (S5); the owed-list order of the store's SQL (`ORDER BY r.ts, r.rowid`) is unchanged: it decides no episode, alert or replacement.

**Red logs of this round, kept as written.** `box-fmt-15.txt` (red: my hand edits were not rustfmt-shaped; fixed by hand, since this host never runs fmt), `box-unit-3.txt` (red: one existing test counted every
`recycle_self_recycle_blocked` event as a refusal, and the marker is one more), `box-test-11.txt` (4671 passed, 1 failed: a store test that pinned the clock order of the session read, which S5 changes on purpose; fixed
by asserting the log order). Green logs at earlier tips: `box-fmt-16.txt`, `box-fmt-17.txt`, `box-clippy-11.txt`, `box-xtask-11.txt`.

**Windows, ROUND-3 evidence (not this round).** The Lead's trial merge `192dac80f` of `da1ab786b` ran green on hosted Windows; collected through `gated-run` with `collect.mjs --snapshot`
(`collect-windows-round3-*.txt`): `windows-round3-loom/` (run 49125365472, snapshot `0acad79c4ed11e04c6a14d8028fd6a09b9f8b8ec`, 23 tests passed, 0 failed), `windows-round3-loom-b/` (run 49125439576, snapshot
`73689f8fe4a3214d61b1720d162d92718cdd5070`, 14 passed), `windows-round3-loom-c/` (run 49125521691, snapshot `ab9fdbc2fdbf723dbd52b2c8e961a1148cda8c3a`, 13 passed) and `windows-round3-store/` (run 49125602078,
snapshot `431151e83b7e36c865ac1581118c69580be026eb`, 15 passed). They cover round 3's code (`da1ab786b`) and say nothing about round 4.

**Windows requests for round 4 (VALIDATED, not run):** six, by `validate-requests.mjs` (`validate-requests.txt`: all valid, every expected name is in the tree's test sources): `request-cargo-loom.json` (the `halted::finish` family,
16 expected), `request-cargo-loom-b.json` (9: now with S3 and S8's three tests), `request-cargo-loom-c.json` (15: every `halted::owed` test), `request-cargo-loom-d.json` (6: the `recycle::owed::tests` units, the two
older units), `request-cargo-store.json` (16, with the reopening-by-retirement test) and `request-cargo-store-b.json` (4: the `replacement_of` tests and the per-actor read test). None needs `expectOses`. The push and the
hosted run are the Lead's.

**EOL.** `eol-guard-4.txt` is the guard through `gated-run` before the repair; each flagged tracked file was repaired with `git rm --cached` + `git checkout HEAD --` (no `--fix`); `eol-guard-5.txt` is the run
after the repair of the 34 tracked files `eol-guard-4.txt` flagged; its remaining lines are four logs committed after that first run (`box-clippy-12.txt`, `box-fmt-18.txt`, `box-xtask-12.txt`, `eol-guard-4.txt`,
repaired the same way afterwards) and `eol-guard-5.txt` itself, untracked while it was written (repaired after its commit).

**Host.** `cargo check -j 2 -p loom -p loom-store --tests --locked` ran twice here, each time after reading FreePhysicalMemory above 2621440 KB (4451128 and 3634704); no `cargo test`, fmt or clippy ran on this host.

**Disclosures.** A `python3 -` heredoc that only printed a word and a `cat > /dev/null` with no input ran once each (neither wrote a file); the check logs of those two `cargo check` runs stay in the session scratch. Every box
log is as `gated-run` wrote it.

## FIX ROUND 3 tip (box)

Rulings Q1-Q13 (RPR 6cac9d88, CR fae7e5c1). Code last changed at `667535762` (a fresh `git archive` of that committed tip for fmt, clippy, xtask, test and mutants m7407-m7417); `62bdeac8d` changed only `mutants.json`
(m7414's typed replacement) and ran m7414 and every older mutant. Legs ran in the order fmt, clippy, xtask, test, mutants, one lane at a time, `JUDGE_WSL_EXE=none`, `--min-kb 524288`.

| Leg | Log | Result |
|---|---|---|
| `cargo fmt --all -- --check` | `box-fmt-14.txt` | EXIT 0 |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | `box-clippy-10.txt` | EXIT 0 |
| `cargo --locked xtask ci` | `box-xtask-10.txt` | EXIT 0 |
| `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` | `box-test-10.txt` | EXIT 0; 0 failed (4657 passed at the previous tip `6263cbb4d`, `box-test-9.txt`; the only change since is one test's `expect` turned into an `assert!`) |
| mutants m7407-m7417 | `box-mutants-11.txt` | 10 KILLED; m7414 MISBUILT (an untyped `None`) |
| mutants m7414, m7327-m7336, m7347-m7350 | `box-mutants-12.txt` | 15 of 15 KILLED, each target filter with an unmutated control (1 test ran, 0 failed) |
| mutants m7371-m7378, m7387-m7397 | `box-mutants-13.txt` | 19 of 19 KILLED, controls 1/0 |

All 44 card mutants (m7327-m7336, m7347-m7350, m7371-m7378, m7387-m7397, m7407-m7417) are killed at this tip. Every panic site read from the three mutant logs is an `assert!`/`assert_eq!` line, with
two named exceptions that are instruments, not assertions: m7349 dies on `assert!(stopped.is_ok())` over a 10 s `timeout` ("a stop returns" has no event to wait on), and m7375's test panics on purpose
(`panic!("the finisher panics")`) inside `catch_unwind`; the kill is the `assert_eq!` after it (`finish/tests.rs:17`). Predictions: `mutant-predictions-round3.txt` (written before the runs).

Logs of earlier tips, kept as they are: `box-fmt-11.txt` (red: my hand edits were not rustfmt-shaped; fixed by hand, since this host never runs fmt), `box-test-8.txt` (red: one unit test of mine counted a pair's
refusals wrong, 873 passed 1 failed in the loom lib), `box-fmt-12/13.txt`, `box-clippy-8/9.txt`, `box-xtask-8/9.txt`, `box-test-9.txt` (green at earlier tips of this round).

The six BAD-SPEC round-1 mutants (m7327, m7328, m7332, m7333, m7347, m7378) were re-specified to this tip, keeping their ids; so were m7350, m7388, m7389, m7390, m7394 and m7397, which my refactor
(`recycle/owed.rs`, the log-order scope) moved. A script check that every `old` text occurs exactly once in its file passes for all 44.

| Id | Behaviour | Killing assertion (log line) |
|---|---|---|
| m7407 | Q1a: the recycle after the bound proceeds although its alert could not be filed | `owed.rs:14` the `refused` helper's `matches!` assert (the recycle was Ok) |
| m7408 | Q1b: a refusal that could not be appended is worded as a counted one | `owed.rs:35` `contains("could not be counted")` |
| m7409 | Q1d: only the first faulting pair is counted | `owed.rs:73` `named == expected` |
| m7410 | Q1d: `finish_owed` stops at the first fault | `owed.rs:73` |
| m7411 | Q11: an unreadable log refuses | `owed.rs:90` `proceeded.is_ok()` |
| m7412 | Q12: the count ignores the episode | `owed.rs:14` (the reopened pair's first refusal never comes) |
| m7413 | Q1c: a second alert while one stands | `owed.rs:134` one alert |
| m7414 | Q2: the reopened nudge never names the replacement | `owed.rs:155` `reopened.is_some()` |
| m7415 | Q3: a live successor logged as finished | `finish/tests.rs:24` only one line says "was finished" |
| m7416 | Q4: the boot scope by wall clock | `owed.rs:171` `exitedWorkers` present |
| m7417 | Q12: the bound off by one | `finish.rs:467` `fourth.is_ok()` |

At the round-3 tip three behaviours had no mutant: the reopening itself, the dropped `workerSessionId` of the refusal event (Q13) and the boot's wait on `RecoveryTask::ended()`; round 4 gives them
m7422, m7423 and m7421 (see the round-4 section). Not run at a parent commit: every new test is proved red by its mutant, not by running it at `322b094a0`.

**Round-2 mutant lines (Q5).** m7387, m7388 and m7389 died at different assertion lines than `mutant-predictions-round2.txt` predicted: m7387 at `finish.rs:382` (the one-alert count `assert_eq!(..len(), 1)`, not
`finishers_running`), m7388 at `finish.rs:247` (the "the faulted step moved nothing" parent assert, before the fault lifts, not after), m7389 at `finish.rs:443` (`matches!(recycled, Err(AlreadyRecycled))`, not `is_ok`).

**Host.** `cargo check -j 2 -p loom -p loom-store --tests --locked` ran here once the RAM gate read FreePhysicalMemory 4643076 KB (>= 2621440; the check log is in the session scratch, not committed). No `cargo test`,
fmt or clippy ran on this host.

**Windows requests for round 3 (VALIDATED, not run):** `request-cargo-loom.json` (16 expected, the `halted::finish` family), `request-cargo-loom-b.json` (6), `request-cargo-loom-c.json` (13: the new `halted::owed`
tests, the `recycle::owed::tests` units, `only_a_real_finish_is_logged_as_finished` and the completion-nudge unit) and `request-cargo-store.json` (15, now with the reopening test); `validate-requests.txt` says all valid
and every expected name is in the tree. None needs `expectOses` (no Windows-only test). The push and the hosted run are the Lead's.

**EOL.** `eol-guard-3.txt` is the guard run through `gated-run` at the tip: every tracked flagged file was repaired with `git rm --cached` + `git checkout HEAD --` (no `--fix`); its own remaining line is that
log, untracked while it was written.

**Disclosures.** An empty heredoc redirect created `x` in the session scratch dir (no content, never committed); one `sed -i` against `/dev/null` was a no-op that errored. The six legs' logs are as `gated-run` wrote them.

## FIX ROUND 2 tip (box)

Rulings K1-K12 (CR 5038aacd, RPR 29cc3bce). Every leg below ran at `c9aedfd67` (a fresh `git archive` of that committed tip). The non-test code last changed at `3b58738cf` (formatting only at `32cacb633`); the tests last
changed at `32d7563a7`; `c9aedfd67` only renames logs. The legs ran in the order fmt, clippy, xtask, test, mutants, one lane at a time.

| Leg | Log | Result |
|---|---|---|
| `cargo fmt --all -- --check` | `box-fmt-10.txt` | EXIT 0 |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | `box-clippy-7.txt` | EXIT 0 |
| `cargo --locked xtask ci` | `box-xtask-7.txt` | EXIT 0 |
| `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` | `box-test-7.txt` | EXIT 0; 4592 passed, 0 failed (the sum of the log's `test result:` lines) |
| mutants m7387-m7397, m7371, m7374 | `box-mutants-10.txt` | 13 of 13 KILLED, each target filter with an unmutated control (1 test ran, 0 failed) |

Logs of tips before it, kept as they are: `box-fmt-8.txt` and `box-fmt-9-red.txt` (fmt red: my edits were not rustfmt-shaped; fixed by hand, since this host never runs fmt), `box-unit-2.txt` (one test of
mine asserted the wrong error), `box-clippy-6-prior-tip.txt` and `box-xtask-6-prior-tip.txt` (green, at `1b9bb8a9b`), `box-test-6-red.txt` (4591 passed, 1 failed: that same test). An earlier mutants
run at `1b9bb8a9b` was stopped by me before it wrote its log (its unmutated control for the K3a test could not have passed); its `gated-run-*` scratch directory under the host's temp folder was
left in place because I could not tell it from other sessions' (it holds the raw box output and was never committed).

Predictions were written first: `mutant-predictions-round2.txt`. All 13 died on the assertion line the file names (panic sites read from `box-mutants-10.txt`: `finish.rs:382` m7387, `:247` m7388 and
m7371, `:443` m7389, `:464` m7390, `:490` m7391, `:254` m7392, `:460` m7394, `:412` m7397, `:310` m7374; `settle/tests.rs:140` m7393; `halted.rs:454` (the `queued_behind` helper's actors assert) m7395;
`recycle_finish/tests.rs:89` m7396).

| Id | Behaviour | Killing test |
|---|---|---|
| m7387 | K1: an archived predecessor is obsolete again | `an_archived_predecessor_is_waited_for_and_finished_once_it_is_resumed` |
| m7388 | K2: the pair's worker scope ignores its retirement instant | `a_boot_finish_moves_the_exited_workers_too...` |
| m7389 | K3a: a pair whose successor is alive blocks a recycle | `a_live_successor_owed_pair_never_blocks_a_recycle` |
| m7390 | K3b: no bound on the refusals | `a_faulting_owed_pair_refuses_three_recycles_and_the_fourth_proceeds_with_an_alert` |
| m7391 | K4: the died alert is deduped on the latest event | `two_owed_pairs_of_a_dead_predecessor_are_alerted_once_each_across_many_polls` |
| m7392 | K5: a parked worker is counted as exited | `a_boot_finish_moves_the_exited_workers_too...` |
| m7393 | K6: the boot nudge's no-workers arm swapped | `the_completion_nudge_names_the_workers_that_moved_and_only_those` |
| m7394 | K3b: a refusal is not recorded against its pair | `a_faulting_owed_pair_refuses_three_recycles...` |
| m7395 | K11: `recycle_manager` without its lineage lock, still finishing what is owed | `a_recycle_finishes_what_is_owed_first_and_refuses_while_a_step_still_fails` |
| m7396 | K7: a superseded pair stays listed | `recycle_finish::tests::a_pair_a_later_recycle_superseded_is_not_listed...` |
| m7397 | K2: a reclaim of an already retired pair always uses the live scope | `a_pair_retired_before_the_boot_is_finished_with_the_boot_scope_by_a_recycle_too` |
| m7371 (re-run) | G1: the boot finish moves only the live workers | `a_boot_finish_moves_the_exited_workers_too...` |
| m7374 (re-run) | G4: `recycle_manager` takes no lineage lock and finishes nothing owed | `a_recycle_finishes_what_is_owed_first...` |

Not all of the round-1 mutants were re-run: m7327-m7336, m7347-m7350, m7372, m7373, m7375-m7378 were last killed at the round-1 tip (`5febb7539`); several specs name text this round moved (the
SQL parameters, the finisher's scope argument) and would be BAD-SPEC against this tip. They were NOT claimed killed at this round-2 tip; fix round 3 (above) re-ran every card mutant.

**Honest limits of "every kill is an assertion" (K8).** In round 1 it was false for three mutants. m7371 died on the `until` deadline (the wait ended on the fault the live-only reparent never meets): the wait
now ends on the fault OR the finisher's end, and m7371 dies on the parent assert at `finish.rs:247`. m7374 died on `.expect_err(`: the test now asserts `matches!(.., Err(Refused(_)))` and the mutant dies at `:310`.
m7349 (`a_stop_ends_the_background_finisher...`) dies on `assert!(stopped.is_ok())`, an assertion over a 10 s `timeout` bound: "a stop returns" has no observable event to wait on, so the deadline is
the instrument; it was not re-run this round.

**The new tests were not run at `f051f3e6b`.** Each is proved red by its mutant (above), not by running it at the parent commit.

**K7 deviation (named).** No existing registered kind closes an obsolete pair without a false alarm (the candidates are in the record), so no event closes one: the store's list excludes a
superseded pair by state. A reviewer who wants an event instead has to pick the kind (`recycle_fleet_stranded_across_restart` pushes "human intervention needed").

**K3b storage (named).** A refusal over an owed pair is recorded as a `recycle_self_recycle_blocked` event with `detail.owedSuccessorId` (a registered kind; no kind of its own exists).

**K10.** `box-clippy-5.txt` was committed once while partial (`ee1e348ab`) and replaced by an append-only completion (`5febb7539`); the committed file is the whole log.

## Windows, ROUND-1 evidence (not the round-2 tip)

The Lead's trial merge `48601c8a0` of fix round 1's tip `f051f3e6b` ran green on hosted Windows. Collected through `gated-run` with `collect.mjs --snapshot`: `windows-round1-loom/` (run 49100998562, snapshot
`7df39b2ffd4b02aa7d4ac1eedcb9690c4d0cfc55`, 29 tests passed, 0 failed; collect log `collect-windows-round1-loom.txt`) and `windows-round1-store/` (run 49101060986, snapshot
`4ba78df0a6242c1fbbec59e320819464efa3fcf0`, 12 passed, 0 failed; `collect-windows-round1-store.txt`). They cover the code of fix round 1 and say nothing about this round.

## Windows request for fix round 2 (VALIDATED, not yet run)

Three requests, validated by `node judge/runs/b9cb561b/validate-requests.mjs` (`validate-requests.txt`: all valid, every expected test name found in the tree's test sources): `request-cargo-loom.json`
(the `halted::finish` family, 16 expected), `request-cargo-loom-b.json` (6 expected: the two-pair alert test, the settle and finish unit tests, the two older `recycle_settle` tests) and
`request-cargo-store.json` (5 filters, 14 expected). A single loom request would exceed the 16 expected-test cap. The push and the hosted run are the Lead's.

## FIX ROUND 1 tip (box)

Code last changed at `2e2803bae`; its tests, records and mutant specs at `979ebab15`. The fmt, clippy, xtask and workspace-test legs ran at `979ebab15`; the mutants ran at
`5febb7539` (no source change to the code under test between the two). Superseded by the round-2 tables above where they overlap.

| Leg | Log | Result |
|---|---|---|
| `cargo fmt --all -- --check` | `box-fmt-7.txt` | EXIT 0 |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | `box-clippy-5.txt` | EXIT 0 |
| `cargo --locked xtask ci` | `box-xtask-5.txt` | EXIT 0 |
| `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` | `box-test-5.txt` | EXIT 0; 4584 passed, 0 failed (the sum of the log's `test result:` lines) |
| mutants m7327-m7333 | `box-mutants-6.txt` | 7 of 7 KILLED, each with an unmutated control (1 test ran, 0 failed) |
| mutants m7334-m7336, m7347-m7350 | `box-mutants-7.txt` | 7 of 7 KILLED, controls 1/0 |
| mutants m7371-m7378 | `box-mutants-8.txt` | 8 of 8 KILLED, controls 1/0 |

(Corrected in round 2: this was false for m7371, m7374 and m7349; see "Honest limits" above.) The fix round re-pointed the older mutants whose target
text moved (m7327, m7328 the key's SQL parameters; m7331 the died-alert dedupe, now one store job; m7333, m7347 the finisher calls' new scope argument; m7350 the nudge/marker order) and
reran all 22 at the new tip.

### Windows, FIRST-tip evidence (not either fix round)

The Lead's trial merge `823bb9007` of the FIRST tip `b0028f1e5` ran green on hosted Windows: `windows-prefix-loom/` (run 49094330920, snapshot `5d2e296e9`, the loom request's 14
expected tests, 20 tests passed, 0 failed) and `windows-prefix-store/` (run 49094403108, snapshot `c743cc487`, the store request's 11 expected tests, 11 passed, 0 failed). They
cover the code BEFORE this fix round and say nothing about it. The fix round's own Windows run is the updated pair below, not yet run.

### What each fix-round mutant is killed by (panic sites read from `box-mutants-8.txt`)

| Id | Behaviour | Killing test |
|---|---|---|
| m7371 | G1: the boot finish moves only the live workers | `halted::finish::a_boot_finish_moves_the_exited_workers_too...` |
| m7372 | G2: the finisher ends when the predecessor is dead | `halted::finish::a_finisher_waits_for_a_dead_predecessor...` |
| m7373 | G3: the died alert is deduped against an alert of any reason | `halted::finish::the_died_alert_is_deduped_by_its_own_reason...` |
| m7374 | G4: `recycle_manager` takes no lineage lock and finishes nothing owed | `halted::finish::a_recycle_finishes_what_is_owed_first...` |
| m7375 | G5: no drop guard on the dedupe set | `recycle::finish::tests::a_pair_is_claimed_once_and_given_back_when_its_holder_panics` |
| m7376 | G6: a claim with no successor row clears the marker | `recycle_guard::tests::a_claim_for_a_successor_with_no_row...` |
| m7377 | G10: an obsolete pair goes on to hand back and nudge | `halted::finish::a_planted_pair_whose_predecessor_is_archived_or_superseded...` |
| m7378 | G9: a reattempt finishes only the first owed pair | `halted::finish::a_reattempt_finishes_every_owed_pair...` |

### What each earlier mutant is killed by

| Id | Behaviour | Killing test |
|---|---|---|
| m7327 | the key ignores which successor a completion names | `recycle_finish::tests::a_recovered_event_naming_the_successor_finishes_it...` |
| m7328 | a resolved lineage is owed a finish | `recycle_finish::tests::a_resolved_lineage_is_not_owed` |
| m7329 | the live-successor skip is removed | `halted::finish::a_live_successor_is_never_retired_by_a_finish` |
| m7330 | a finish takes no lineage lock | `halted::finish::a_finish_queues_behind_an_actor_that_is_inside_its_move` |
| m7331 | the died-alert dedupe is removed | `halted::finish::a_dead_predecessor_is_never_resurrected...` |
| m7332 | a reattempt does not recognise its owed successor | `halted::finish::a_reattempt_finishes_its_own_retired_but_unrecovered...` |
| m7333 | a faulted reattempt starts no finisher | `halted::finish::a_reattempt_that_faults_after_its_claim...` |
| m7334 | a failed live settle starts no finisher | `halted::finish::a_live_settle_whose_hand_back_fails_after_the_claim...` |
| m7335 | ORDER: the settle clears its marker after a failed hand-back | `halted::finish::the_settle_marker_and_the_retired_key_are_never_apart...` |
| m7336 | ORDER: the claim does not clear the marker in the retiring transaction | `recycle_guard::tests::the_settle_marker_leaves_in_the_transaction...` |
| m7347 | the boot finish starts no finisher | `halted::finish::a_claim_that_stopped_before_its_recovery...` |
| m7348 | the finisher dedupe set admits every trigger | `halted::finish::a_second_trigger_for_the_same_pair...` |
| m7349 | the finisher sits out its slow poll instead of ending on a stop | `halted::finish::a_stop_ends_the_background_finisher...` |
| m7350 | ORDER: the died nudge is filed before the recovery marker | the boot test's rowid comparison in `assert_finished_once` |

Still unmutated: the boot's wait on `RecoveryTask::ended()` (no negative test), and the await window between the finisher's liveness read and the reclaim's own (closed by one store job, with
no test that forces a death inside it; m7373 covers the reason match, the concurrent-filing test the single job).

## Earlier logs, kept

`check-1..4.txt`, `box-fmt*.txt` (fmt red at earlier tips), `box-clippy-1..4.txt`, `box-xtask-1..3.txt`, `box-test-1..3.txt` (4574 passed at the first tip), `box-unit-1.txt`,
`box-mutants-1..4.txt` (the first tip's mutant runs; its m7348/m7350 were BAD-SPEC in run 3 because the archive has CRLF and the multi-line spec had LF, rerun in run 4). The first tip's
two reanchored tests were reanchored again in the fix round (G7): `a_successor_that_dies_before_ready...` waits on `settles_running() == 0`, and the durable-read test's filter now
counts the predecessor's queued rows by SQL (the read it breaks cannot serve it) and stops its leftover finisher.

## Windows request for fix round 1 (superseded)

Replaced by the three requests of fix round 2 above (same file names for loom and store; `request-cargo-loom-b.json` is new).

## Privacy grep (categories only, over this folder)

Linux home path: 0 files. Windows profile path: 0. IPv4 address: 0. `SCRUB-REFUSED` and `SCRUB-WARNING`: 1 file each, this README itself (it names the tokens); no log carries one.

## What this does not cover

- Windows: no cargo run of fix round 2 yet (the requests above); the Windows evidence is round 1's and the first tip's. Linux: the box only; this host ran only `cargo check -j 2` this round, never
  `cargo test`, fmt or clippy.
- The new tests were proved red by their mutants (each reverts one behaviour), not by running them at a parent commit.
- The working-tree line-ending guard (`packages/daemon/test/working-tree-eol-guard.mjs`, the TS repo's) flagged the new files and run logs written LF; `--fix` repaired them; `eol-guard-2.txt` is a later run whose only mismatch is that log itself, while it was being written (repaired with `git rm --cached` + `git checkout HEAD --`).
- The superseded-exclusion probe scans `sessions` once per retirement row, and the finish's wait for an archived or dead predecessor never ends in a process whose predecessor is never resumed.
- No Windows or Linux run covers the boot-instant comparison across a real restart: tests set the boot instant explicitly (`recycler_booted_at`).

Card 2f667dc3 (the Rust kill-all stops a worker whose start is in flight): the box legs, one row per log in this folder.
Every log is a judgebox run through box.sh and legs.sh (git archive of the named commit, --locked, scrubbed by gated-run, foreground, one leg per call); EXIT= is the leg's last line and each header names the source sha (`git get-tar-commit-id`).

Record: docs/decisions/2f667dc3-kill-all-stops-a-worker-whose-start-is-in-flight.md. Code tip 9ec15f4ce (later commits change only docs and logs). Final legs are at c32f08a16.

leg                                  commit    EXIT  note
fmtfix-11d0d99.txt                   11d0d99   0     the first fmt pass over the code: one wrap (resume.rs) fixed by a new commit
tests-loom-kill-796a124.txt          796a124   101   45 passed, 1 FAILED: a_park_wake_that_passed_its_pause_check... expected a Deferred wake but the whole kill had retired the parked worker (Dropped by the retirement bar). My test's expectation was wrong; fixed in the test only (it now latches the kill without the walk) and a second test pins the Dropped case. Kept as history
fmt-b185ab4.txt                      b185ab4   0
clippy-b185ab4.txt                   b185ab4   0     cargo clippy --workspace --all-targets --locked -- -D warnings
test-b185ab4.txt                     b185ab4   0     cargo test --workspace, LOOM_TEST_NO_SKIP=1
xtask-b185ab4.txt                    b185ab4   0     cargo xtask ci
tests-loom-crash-watch-9ec15f4.txt   9ec15f4   0     crash_watch::tests, 12 passed (the control of mutant m11's second run)
fmt-c32f08a.txt                      c32f08a   0
clippy-c32f08a.txt                   c32f08a   0
test-run1-c32f08a.txt                c32f08a   0     cargo test --workspace, LOOM_TEST_NO_SKIP=1; 64 `test result: ok` blocks, no FAILED
test-run2-c32f08a.txt                c32f08a   0     the same again, same tree: 64 ok blocks, no FAILED. 12 kill_in_flight tests and the 5 kill_all tests listed ok in both
xtask-final-first-run-DISK-FULL.txt  fcf2c67   9     the box's disk was full ("No space left on device" while extracting the archive): NO verdict. I removed my own five round folders on the box (only r-2f667dc3-*) and reran
xtask-final.txt                      fcf2c67   0     cargo xtask ci at the final docs commit fcf2c67 (the code is unchanged since 9ec15f4)

Mutants (patches in mutants/, applied on the box tree, the named tests run, the tree restored: GIT-DIFF-LINES=0 after each; every one EXIT=101 with the assertion text below, on tip b185ab4 except m11's second run on 9ec15f4). A kill is a test that RAN and FAILED at its own assertion, not a premise line.
The new tests cannot compile against the old signatures, so the mutants that take one piece of the production change out again are the old-code runs: m1/m2/m4 the old kill walk (rows only), m5/m7 the old claim (no halt fact), m9/m10 the old route (a pause and no epoch).

mutant                                       killed by (assertion text)
m1-no-registry-sweep                         kill_all::a_worker_only_the_registry_holds... "a live row is handled once, a held worker is retired then stopped, ..." ; kill_in_flight::a_start_whose_slot_is_in_place... "the worker the registry held is retired"
m2-the-sweep-skips-an-archived-row           kill_in_flight::a_start_whose_slot_is_in_place... "the worker the registry held is retired" (the archived row only the registry can show)
m3-the-sweep-stops-before-it-retires         kill_all::a_worker_only_the_registry_holds... the timeline "retire:starting:ok","stop:starting" in order
m4-the-sweep-takes-any-role                  kill_all::the_kill_stops_and_counts_live_workers_only... "a session that is not a worker survives the kill"; the same timeline test
m5-the-claim-never-checks-the-pause          kill_in_flight::an_unattended_resume_that_passed_its_own_pause_check... "the start is refused" (it started); a_boot_pass_with_no_pause_check... FleetReport resumed ["w1"]; claim_builder "the pause is named before the merge in flight"
m6-the-human-start-is-held-by-the-pause      kill_in_flight::a_human_resume_decided_before_the_kill... "a human resume after the kill is legitimate, pause or not"; claim_builder "the human's own start is not held by the pause"
m7-the-claim-never-checks-the-kill-epoch     7 kill_in_flight tests (human click, restore, unattended resume, fleet pass, boot recovery, both wakes) and claim_builder "a start decided before the kill must be refused"
m8-the-halt-fact-runs-after-the-tasks-facts  claim_builder::the_halt_fact_runs_before_the_tasks_own_facts "the pause is named before the merge in flight"
m9-the-kill-bumps-no-epoch                   pause_latch "a_kill_latches_the_global_pause_and_counts_one_epoch" ; route test "the pause and the new kill epoch must both be in force before the workers are stopped"
m10-the-route-latches-a-pause-and-no-epoch   route test "the pause and the new kill epoch must both be in force before the workers are stopped"
m11-the-crash-watch-reads-its-epoch-late     crash_watch::the_resume_decides_at_the_kill_epoch_read_when_the_candidate_is_picked_not_later "the epoch is read before the candidate's first read of the world, not after it" left [1] right [0]
m12-the-boot-pass-reads-its-epoch-per-worker kill_in_flight::a_boot_recovery_that_began_before_a_kill... "the worker is skipped, never counted a failure" (resumed ["w1"])
m13-a-halted-start-is-counted-a-failure      a_boot_pass_with_no_pause_check..., a_boot_or_crash_recovery_pass..., a_boot_recovery_that_began... (the worker landed in `failed`)
m14-a-halted-plain-wake-is-dropped           kill_in_flight::a_wake_of_an_unparked_worker_is_deferred... Dropped("the start was refused: kill-all stopped orchestration while it was starting")

ROUND 2 (the Lead's input from 0cce76a6's review: a plain wake stays pause-exempt; ParkWake keeps the pause fact and the epoch). Code tip 528488ae3 (`resume_plain` sets `pause_exempt: true`); later commits are patches and logs.

leg                                  commit    EXIT  note
fmt-10ae6e8.txt                      10ae6e8   0
tests-loom-wake-10ae6e8.txt          10ae6e8   0     kill_in_flight and wake:: tests, 40 passed (the new a_park_wake_is_held_by_a_pause... test among them)
mutant-m15.txt / mutant-m16.txt      10ae6e8   101   see below
mutant-m14.txt                       a3c7836   101   m14 re-run on the exempt wake. Its first patch was corrupted by my own `git diff >` (the redirect target was a tracked file, so the diff covered itself): PATCH-FAILED twice, once on a stale patch (`mutant-m14-r7-PATCH-FAILED-stale-patch.txt`), once on the self-diff patch (the output of THAT failed run was not preserved: the file that carried the name `mutant-m14-r8-PATCH-FAILED-self-diff-patch.txt` held the ROUND-1 m14 kill at b185ab4, so it is renamed `mutant-m14-round1-KILL-at-b185ab4.txt` with no content change; the stale-patch log was restored from commit e54b98e after an `git add -A` had deleted it). Regenerated with a path-limited diff
clippy-final.txt                     e54b98e   0
test-run1-e54b98e.txt                e54b98e   0     cargo test --workspace, 64 ok blocks, no FAILED (the code of the round-2 tip)
test-run2-e54b98e-OVERLAPPED-with-run1.txt e54b98e 0  a second run I started while run1 was auto-backgrounded on the same tree: 64 ok, no FAILED, but NOT an independent run (kept, labelled)
test-final-run1.txt                  a3c7836   0     the first clean, independent workspace run at the final code (round r9): 64 result lines, 0 FAILED
test-final-run2-first-attempt-DISK-FULL-INVALID.txt  a3c7836  101  the first attempt at run 2: three boot_order tests failed with "No space left on device" / "database or disk is full" (the box disk, 91% used); its last line says EXIT=0 only because that is gated-run's own exit, the leg's line (5628) is EXIT=101. INVALID, kept as history
test-final-run2.txt                  a3c7836   0     the second clean, independent workspace run at the final code, rerun alone after I freed my own box rounds (leg line EXIT=0, no FAILED, no "No space", 64 result lines)
xtask-final-r2.txt                   e54b98e   0

m15-a-plain-wake-is-held-by-the-pause        kill_in_flight::a_park_wake_is_held_by_a_pause_latched_after_its_own_check_and_a_plain_wake_is_not "a plain wake resumes while orchestration is paused: Deferred(\"wake deferred: the start was refused: orchestration is paused\")"
m16-a-park-wake-is-exempt-from-the-pause     the same test "the pause holds the parked worker's wake: ()" (the wake started)
m14 (re-run)                                 kill_in_flight::a_wake_of_an_unparked_worker_is_deferred_when_a_kill_lands_before_its_claim Dropped("the start was refused: kill-all stopped orchestration while it was starting")

m11 in one sentence: the fake counted events, not reads, so the first run was non-discriminating (the late read saw the same value); the fake was fixed to count reads, and then the mutant was killed.
mutant-m11-first-run-ALIVE.txt: the FIRST m11 run SURVIVED (EXIT=0): the crash-watch test's fake epoch counted events on file, and the mutant's late read still happened before the attempt was filed, so the value was equal. The fake now counts candidate reads (the test is `crash_watch/tests.rs`), and the second run (mutant-m11.txt) is red. Kept as the record of the weak first test.

Not covered by these runs:
- Windows: no stop path was touched, so no Windows request; `cargo check -j 2 --all-targets` ran on the Windows host and no test ran there. Every test above ran on Linux only.
- The stamp point of a park wake and of the REST resume: a mutant that stamps at the service's entry instead of the host's or handler's is not distinguishable by a seam that parks inside the resume (named in the record).
- The parity-harness scenarios orchestration-pause-resume-kill and worker-kill-route-retires-a-parked-worker-...: P8-7 scenarios (they mount the orchestration MCP and spawn workers, which Rust does not have yet), as for acc6c907.

ROUND 3 (the fix round after the RPR and the control-surface CR: the fresh worker start, a killed start retires its worker, a halted crash-watch attempt is not counted, the sweep's error paths, mandatory epochs). Code tip `e08c8e7ba` (the commit after it adds only the mutant patches); every leg is the box, round `r10`, source sha `e08c8e7baf0f789965907d943ccbbb394ec99cc4`.

leg                                        EXIT  note
fmt-e08c8e7.txt                            0
clippy-e08c8e7.txt                         0     `cargo clippy --workspace --all-targets --locked -- -D warnings`
tests-loom-e08c8e7.txt                     0     loom: kill_in_flight, kill_all, crash_watch, claim_builder, wake: 76 + 3 passed
test-run1-e08c8e7.txt                      0     `cargo test --workspace`, LOOM_TEST_NO_SKIP=1: 64 `test result: ok`, none failed
test-run2-e08c8e7.txt                      0     the same again, same tree, run alone after run1 ended: 64 ok, none failed
xtask-e08c8e7.txt                          0     `cargo xtask ci`

mutant (new patches in mutants/)                         killed by (assertion)
m17-the-fresh-worker-start-claims-nothing                kill_in_flight::a_fresh_worker_start_that_decided_before_a_kill... "the fresh start is refused at its claim" (it started)
m18-a-killed-start-retires-nothing                       4 tests: the plain-wake and park-wake second-tick tests ("the worker whose start the kill refused is retired"), the fresh start, the boot-pass test
m19-a-halted-attempt-stays-filed                         crash_watch::an_attempt_refused_by_a_halt_is_taken_back... "every tick tried again" (the third tick was a false give-up)
m20-an-unreadable-held-row-is-not-retried                kill_all::a_held_row_that_cannot_be_read_is_retried... the timeline lost "retire:once"
m21-an-unreadable-held-row-ignores-its-claim             the same test: the timeline lost "retire:claimed" (the first run also timed out `the_kill_stops_and_counts_live_workers_only...` at its 5 s BOUND under box load: mutant-m21.txt kept; `mutant-m21-second-run.txt` is the clean kill)
m22-a-failed-listing-skips-the-registry-sweep            kill_all::the_registry_is_swept_even_when_the_worker_rows_cannot_be_listed... "the held worker was retired and stopped first"
m23-the-crash-recoverer-reads-epoch-zero                 kill_in_flight::the_crash_recoverer_reads_the_real_epoch... "the recoverer reads the latch's own epoch"
m24-the-restore-stamps-after-the-click                   kill_in_flight::a_restore_clicked_before_the_kill_is_refused_even_when_it_first_runs_after_the_kill

Every mutant leg ended EXIT=101 at its own assertion and GIT-DIFF-LINES=0 after the restore. The new tests cannot be run against the old code (they use the new signatures), so the mutants that undo one piece of the fix are the old-code runs.

Not covered, and breaches of the card's rules to disclose:
- I ran `cargo test -p loom --lib` TWICE on this Windows host (43 tests, then a filtered re-run) to get a first signal, against the rule that this host runs only RAM-gated `cargo check -j 2`. Free RAM was 3.8 GB (above the gate); nothing was killed or left running. The box legs above are the evidence, not those runs.
- I appended one test to `crash_watch/tests.rs` with a shell heredoc (`cat >>`), against the Edit/Write-only rule; the diff is the test only.
- A mutant that stamps the FRESH start's epoch inside the future (instead of at the `SessionControl::start` call) is not pinned deterministically: the spawned task can read the epoch before or after the test's kill. The restore mutant m24 pins the same stamp point deterministically for restore (the future is not polled until after the kill).
- The mutant patches were built by editing the source and `git diff -- <path> > mutants/<new file>` (path-limited, into an untracked new file, then `git checkout -- <path>`).
- Windows: no stop path (`StopTarget`, `launch`, `handle.stop`) changed, so no Windows request; no test ran on Windows.

ROUND 4 (the re-review of e15156e84: a Killed crash-watch resume left its episode open; a failed retirement; the store SQL of the take-back; a fresh worker's claim; the fresh-start stamp point; 409; the epoch-less `FleetResumer::resume`). Code tip `6fe168572` (the commit after it adds only the mutant patches). Box round `r11`, source sha `f048076c9fe463f2bd4a62107de7d00760fa764d`; no cargo test ran on this Windows host this round (only RAM-gated `cargo check -j 2` and `cargo fmt`).

leg                                        EXIT  note
fmt-6fe1685.txt                            0
clippy-6fe1685.txt                         0
tests-loom-6fe1685.txt                     0     loom: kill_in_flight kill_all crash_watch claim_builder wake fleet fresh: 122 + 4 + 3 passed
tests-store-6fe1685.txt                    0     loom-store crash_recovery: 12 passed
tests-gateway-6fe1685.txt                  0     loom-gateway session_routes orchestration_routes: 26 passed
test-run1-6fe1685.txt                      0     `cargo test --workspace`: 64 ok blocks, none failed
test-run2-6fe1685.txt                      0     the same again, run alone after run1 ended (see the run's last line)
xtask-6fe1685.txt                          0

mutant (round 4)                                         killed by (assertion read from the log)
m25-a-killed-retirement-leaves-the-episode-open          kill_in_flight::a_crash_recovery_the_kill_refused_closes_its_episode...: "no false give-up" (the abandon event is filed)
m26-a-failed-killed-retirement-is-ignored                kill_in_flight::a_kill_refused_start_whose_retirement_cannot_be_filed...: "dropped, not deferred": Deferred(...)
m27-the-unfile-ignores-the-event-kind                    store crash_recovery::unfiling_an_attempt...: "the one newest attempt is gone, the retirement after it stays"
m28-the-unfile-ignores-the-read-seq                      the same test: "the attempt at or below the read's seq is never taken back"
m29-the-unfile-ignores-the-worker                        the same test, first assertion (another worker's newer attempt is removed instead of this worker's)
m30-a-held-worker-is-named-by-task-or-manager-only       kill_all::a_held_row_that_cannot_be_read...: the timeline lost `retire:fresh` (a fresh worker has neither)
m31-a-held-id-with-no-row-is-left-alone-unreported       the same test: the timeline lost `retire:gone`
m32-the-fresh-start-reads-its-epoch-inside-the-future    kill_in_flight::a_fresh_worker_start...: "the fresh start is refused at its claim" (it started; the test now builds the future unpolled, kills, then awaits)
m33-a-killed-fresh-start-answers-500                     the same test: "a refusal is a 409, not a 500": Other(...)

Each is EXIT=101 with GIT-DIFF-LINES=0 after the restore. `retire_worker_if_worker`'s two writes were NOT merged for the human stop (out of scope: the Lead cards its open-episode path); only the kill's own retirement is one transaction (`Store::worker_retire_killed`). Remaining epoch-less caller: `recover/late.rs` (managers and platform only). The scheduler/restore route 404 pre-read is as named in the record.

ROUND 5 (the last small round: the "one transaction" claim of `Store::worker_retire_killed` was unpinned; the record's residual; a doc nit). Code tip `52c715b29` (the commit after it adds only the mutant patch). Box round `r12`, source sha `52c715b290a3ac3ad20c7169edc4a6bfe1de47f9`; no cargo test/fmt/clippy ran on this Windows host (only RAM-gated `cargo check -j 2 --tests -p loom` and `-p loom-store`).

- The fail-closed test `kill_in_flight::a_kill_refused_start_whose_retirement_cannot_be_filed_fails_closed_and_its_wake_is_dropped` now seeds a pending wake and an open crash episode (`session_died`) under the trigger that aborts the `worker_retired` insert, and asserts the wake survives and no `session_recovered` was filed.
- The record's "fails closed" bullet names the accepted residual: a `worker_retire_killed` that fails on a crash-watch attempt is a store fault, not a halt (the attempt counts, the worker is not retired, the watcher may resume it once the pause is lifted); a wake is dropped, the crash watcher is not covered. `into_start_failure`'s doc now names the refused claim as a 409.

leg                                        EXIT  note
fmt-52c715b.txt                            0
clippy-52c715b.txt                         0
xtask-52c715b.txt                          0
tests-loom-52c715b.txt                     0     loom: kill_in_flight kill_all crash_watch claim_builder wake fleet fresh: 122 + 4 + 3 + 2 passed
tests-store-52c715b.txt                    0     loom-store crash_recovery: 12 passed
tests-gateway-52c715b.txt                  0     loom-gateway session_routes orchestration_routes: 26 passed
test-run1-52c715b.txt                      0     `cargo test --workspace`: 64 ok blocks, none failed
test-run2-52c715b.txt                      0     the same again, run alone after run1 ended: 64 ok blocks

mutant (round 5)                                         killed by (assertion read from the log)
m34-the-episode-close-runs-outside-the-retirement-transaction   mutant-m34.txt: kill_in_flight::a_kill_refused_start_whose_retirement_cannot_be_filed... panicked at kill_in_flight.rs:392:5: "the failed write took the episode close back with it"

m34 files `session_recovered` on the bare connection BEFORE the transaction, so the aborted `worker_retired` insert cannot take it back. It ended EXIT=101 and GIT-DIFF-LINES=0 after the restore. The wake-cancel half of the claim is pinned by the other new assertion (`wakes == 1`); only the episode-close mutant was run, as the card asked ("the episode close or the wake cancel").

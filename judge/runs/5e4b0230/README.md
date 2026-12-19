# 5e4b0230 (P8-5 3c-4b-2c): the session resume service and the resume and restore routes

Scope and verdicts: `docs/decisions/5e4b0230-resume-service.md`; cutover notes: `docs/cutover-notes.md`, "the session resume service and routes". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout). The tip every log below judged is `7058a1342ad79b3ead156c01adaf459fcbd159b0`; the commits after it only add these logs and this file. This Windows host ran NO cargo and no judge leg (a full merge gate was running on it); the Windows half is the Lead's: `request-cargo-1.json` (15 full test paths in `expectTests`, `expectOses: ["windows"]`) and `request-scenarios-1.json` (target `rust`, both OSes). Both pass `judge/ci/request.mjs`'s `validateRequest` (it returned no problems). **Not run: the Windows cargo leg and the Windows scenarios leg.**

## Legs on the tip

| Log | Result |
|---|---|
| `fmt-1.txt` | EXIT=0, `cargo fmt --all -- --check` |
| `clippy-1.txt` | EXIT=0, `cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings` |
| `test-1.txt` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`: every `test result` line `ok`, no `FAILED` |
| `xtask-1.txt` | EXIT=0, `cargo --locked xtask ci` |
| `mutants-1.txt`, `mutants-2.txt` | EXIT=0; the ten granted ids m6651-m6660, each KILLED with `ran=1 failed=1` on its named test, a control run of the unmutated tree first for each |
| `scenarios-1.txt` | EXIT=1: 1 of 9 resume and restore scenarios green, see below |

The first runs of each leg went red before this tip and are not committed (their logs live only in my scratch directory): rustfmt (12 hunks, applied by hand), clippy (`too_many_arguments` on `wiring::app_state`, 16 `err_expect` in new tests), and `cargo test` (the gateway's tier tables did not name the two new routes, and my route test's fixture lacked its project row). Each was fixed in a commit of this branch and the leg re-run.

## The mutants (`mutants.json`, run by `mutate.mjs`, a copy of `judge/runs/cc7649ae/mutate.mjs` with a `timeout -k 20 1200` on every cargo run)

| Id | Mutation | Killed by |
|---|---|---|
| m6651 | `/restore` answers a barred or other failure 409 instead of 400 | `a_restore_answers_each_failure_with_its_own_status` |
| m6652 | the codex and assistant row refusal is dropped | `a_codex_or_assistant_row_is_refused_before_anything_is_written` |
| m6653 | the human override no longer lifts the recycled refusal | `a_recycled_session_is_refused_to_an_automatic_caller_and_resumed_for_a_human` |
| m6654 | the working-directory check is skipped | `a_missing_working_directory_stamps_the_row_dead` |
| m6655 | a refused claim re-archives with the time of the refusal | `a_worker_whose_task_is_held_by_a_live_worker_is_refused_and_its_row_is_untouched` |
| m6656 | a failed resume archives a row that was never archived | `a_failed_spawn_of_a_session_that_was_not_archived_does_not_archive_it` |
| m6657 | the row is never flipped live | `a_resume_flips_the_row_live_spawns_with_the_engine_id_and_clears_what_it_must` |
| m6658 | the retirement lift is never filed | `a_retired_worker_needs_a_human_who_then_files_the_lift_only_after_the_spawn` |
| m6659 | the halted partner is never exempt from the second-manager refusal | `the_halted_partner_of_a_recycle_may_run_beside_its_predecessor_but_not_a_third_manager` |
| m6660 | a join error after `Started` reads as a failed start | `a_start_task_that_fails_after_the_session_started_reports_it_started` |

Tests with no mutant of their own: the `FsProbes` path-escape test, the `ResumeError` mapping tests (the set pin, `unstarted`, the Classify kinds), the already-alive no-op, the recycled-successor-retired and no-engine-id refusals, the setup-sibling and platform refusals, and the dead-restore short-circuit. They ran green, and none was shown to fail on a seeded bug.

## The judge scenarios of resume and restore (`scenarios-1.txt`, Linux box, Rust target, `request-scenarios-1.json` for the Windows run)

Nine scenarios were chosen from the 35 that name `/resume` or `/restore` (one per distinct family: task claim, retired successor, spawn failure, barred manager, setup singleton, archive restore, plain stop and resume, and `seq-finding-resume-ignores-the-task-holder`). **None of the resume behaviour was judged by them.** Eight FAIL at their own setup with `session start failed 404: {"error":"not found"}`: the judge starts its sessions through `POST /api/agents/:id/sessions` and `worker_spawn`, neither of which exists in the Rust daemon until P8-7. The ninth, `db-a-resume-that-throws-leaves-the-session-exited-and-keeps-its-archive-state-and-lineage`, is PARTIAL (1 check, its synchronous-engine-failure part SKIPPED on POSIX by the scenario itself). `seq-finding-resume-ignores-the-task-holder` is the card's named case: it fails at its first `c.worker(mgr)`, before any resume, so what it expects of the Rust resume (409 naming the live holder) is covered only by the service test `a_worker_whose_task_is_held_by_a_live_worker_is_refused_and_its_row_is_untouched` and the claim-builder's own tests.

## Round 5: the merge of `rust-port` (`2db207c1c`, after the squash landing of `d1f7da42`)

Merged tip `c9b2b129f` (merge commit `d77961c2d`, plus one commit removing a test the merge duplicated). Per conflicted path: `--ours` for `loom-gateway/src/lib.rs`, `loom/src/{fleet_signals.rs, main.rs, spawn/run_end.rs, spawn/sources.rs, wiring.rs}` and `loom/tests/boot_order.rs` (rust-port held exactly the `b2fd5febc` version I had merged, so my side is that version plus my edits); `--theirs` for `judge/runs/d1f7da42/README.md` (rust-port's is newer, mine unchanged since the merge) and for `loom-keys/src/credential_env.rs` (not in the Lead's list: my side was the `310e1572` version, rust-port's `fix(keys)` is newer); `docs/cutover-notes.md` a union (my "Live session runs end" bullet and the resume section kept, rust-port's `25252186` section kept, nothing dropped). The merge also duplicated `the_boot_built_sources_resolve_from_the_boot_environment_and_store` in `start/tests.rs`; one copy removed. No conflict markers remain. Legs on `c9b2b129f` (gated-run, judgebox): `fmt-r5.txt`, `clippy-r5.txt`, `test-r5.txt`, `xtask-r5.txt`, all EXIT=0. The mutants were not re-run (no `src` change since round 4's evidence beyond the merge). The RAM-gated local `cargo check -j 2` did NOT run: free memory was 2196540 KB, under the 2621440 KB floor.

## Round 4: shutdown parity, the closed flag, the exit-window test

Code tip `94c3ba327` (the legs ran on the docs commit after it; `crates/` is identical). Changes: `end_all` sets a `closed` flag; `RunEndRecorder` ends a shutdown-caused run (files removed) but writes no exit row and sends no signal, so the rows stay `live` for the next boot's `recover_stale` (reference `gracefulShutdown` stops no session; obligation: a ported `snapshotAllLive` runs before `end_sessions`); `reserve` refuses a start once `closed` (`StartError::Closed`, row restored); the manager and platform scans read `listAllSessions`' row set; `close_store` bounds `fleet.shutdown()`; `boot_order.rs` tears down through `end_sessions_then_close_store`.

Legs (gated-run, judgebox, straight into this folder): `fmt-r4.txt`, `clippy-r4.txt`, `test-r4.txt`, `xtask-r4.txt`, all EXIT=0. Mutants, each with a control run first (diffs in `m6694.diff.txt`, `m6695.diff.txt`, `m6696.diff.txt`): m6694 KILLED (`mut-r4-m6694.txt`), m6695 KILLED and m6696 KILLED (`mut-r4-m6695-m6696.txt`). m6696 is the earlier no-op variant, now killed by the exit-window test; the round-3 `mut-r3-noop.txt` survivor (against the pin test) stays as recorded. Windows request: `request-cargo-4.json`. Not covered: the scans' archive and join filters have no test of their own; the snapshotAllLive obligation is a record, not a check.

## Combined round: the merge of `d1f7da42`, the run-ending teardown, and the committed evidence

Code tip `9f079b829` (tree of the last `crates/` change: the merge `335e45498` plus the weak-registry test rig fix). Merged `loom/d04182afc566` (`b2fd5febc`) locally: ONE `wiring::Live{hooks, fleet, control}` (`wiring::Sessions` deleted; built at `main` and at the four `boot_order.rs` sites, `wired()` kept in step with `main`), and a new teardown: `fleet_signals::end_sessions_then_close_store` (called by `main`) ends every live run (`SessionRegistry::end_all`, hard) before the start context is dropped and `close_store` runs. `d1f7da42`'s MINOR-2 is closed by that order (the registry is still alive at each exit, so the run's files go) and a failed `WeakRegistry` upgrade is logged on its own line (no test for that log line).

Legs, all through `gated-run --remote judgebox` with `leg.sh` on `9f079b829` (Linux only; written straight into this folder by `gated-run`, never copied or edited): `fmt-r3.txt` EXIT=0, `clippy-r3.txt` EXIT=0 (`-D warnings`), `test-r3.txt` EXIT=0 (`LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`, every `test result` ok), `xtask-r3.txt` EXIT=0 (`cargo --locked xtask ci`). A first clippy run on the merge commit was red (the resume test rig still handed the late registry a strong handle); fixed in a commit, log not kept.

Mutants, each with a control run first and `timeout -k 20 1200` per cargo run; the seeded edit of each is in `<id>.diff.txt` beside its log:

| Id | Log | Result |
|---|---|---|
| m6689 | `mut-r3-m6689.txt` | KILLED by `a_session_alive_at_stop_is_ended_and_its_files_removed_before_the_store_closes` (the `end_sessions` step removed) |
| m6679, m6680, m6678, m6654 | `mut-r3-a.txt` | each KILLED, `ran=1 failed=1` on its named test |
| m6660 (re-run) | `mut-r3-b.txt` | KILLED |
| m6677 (the lock) | `mut-r3-lock-a.txt`, `mut-r3-lock-b.txt` | KILLED by the concurrent-resume test and by the two-managers test |
| m6677 on `a_resume_that_arrives_while_the_first_is_still_starting...` | `mut-r3-b.txt` | **SURVIVED** |
| m6677 VARIANT (no-op asks `is_reachable`; a second mutation under this id) | `mut-r3-noop.txt` | **SURVIVED** |
| m6660 VARIANT (join error reports any live slot of the id; a second mutation under this id) | `mut-r3-own-handle.txt` | KILLED |

**The test `a_resume_that_arrives_while_the_first_is_still_starting_is_the_already_alive_no_op` is a pin, not a proof:** the lock alone passes it and `is_live_or_starting` alone passes it; it goes red only with BOTH removed, which no mutant tried. The lock is proven by the other two tests.

Windows: not run here. The request for the Lead's Windows cargo leg is `request-cargo-3.json` (16 full test paths: the teardown test, the resume tests of the fix round, the start tests and the route tests); `request-cargo-2.json` is superseded. A Windows workspace run is the Lead's.

## Fix round (the lock, the detached call, the held-id rollback)

Two reviews found the first build not mergeable on one cause: the reference's `resume()` is synchronous and this port is not. This round adds one service-wide lock, the already-alive no-op on `is_live_or_starting`, no row write on `Duplicate` or `ExitPending`, the `SessionControl` impl running on its own task, a start join error that reports only its own registered run, the reference's two scans, and a panicking probe that does not stamp `dead`. See the record.

Legs on the code tip `d2295c3ce` (the last change under `crates/`; the legs ran on `ab81590f0`, whose `crates/` tree is identical, and the commits after it only add docs). All through `gated-run --remote judgebox` with `leg.sh` (the `mutants` leg now takes the spec file first): `fmt-r2.txt` EXIT=0 (a first fmt run was red on two hunks, fixed in a commit; log not committed), clippy `-D warnings` EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` EXIT=0 (loom 918 passed, 0 failed), `cargo --locked xtask ci` EXIT=0. Those first-pass logs were scratch-only and are NOT committed (nothing was reconstructed): every leg and every mutant of this section was re-run on the combined tip below and those logs (`*-r3.txt`) are the committed evidence.

| Id | Spec file | Mutation | Killed by |
|---|---|---|---|
| m6677 | `mutants-r2-lock-a.json` | the lock is released before the resume runs | `two_concurrent_resumes_of_one_session_start_it_once_and_leave_the_row_live` (`ran=1 failed=1`) |
| m6677 | `mutants-r2-lock-b.json` | the same | `two_managers_of_one_agent_resumed_together_start_exactly_one` (`ran=1 failed=1`) |
| m6677 | `mutants-r2.json` and `mutants-r2-noop.json` | the same; and the no-op asks `is_reachable` | **SURVIVED** `a_resume_that_arrives_while_the_first_is_still_starting_is_the_already_alive_no_op`: under the lock the second call sees a `Live` slot, and with no lock the `Starting` slot still reads as alive, so either defence alone passes it. It is red only with BOTH removed, which no mutant tried. The test is a scenario pin, not a proof of either |
| m6678 | `mutants-r2.json` | a `Duplicate` or `ExitPending` start rolls the row back | `a_start_refused_because_another_start_holds_the_id_does_not_write_the_row` (KILLED) |
| m6679 | `mutants-r2.json` | the resume runs on the caller's own future | `a_caller_that_is_dropped_after_the_flip_still_gets_its_session_started_and_its_bookkeeping_done` (KILLED) |
| m6680 | `mutants-r2.json` | a panicking probe reads as "not there" | `a_probe_that_panics_refuses_without_stamping_the_row_dead` (KILLED) |
| m6654 | `mutants-r2.json` | re-run: its target line changed | `a_missing_working_directory_stamps_the_row_dead` (KILLED) |
| m6660 | `mutants-r2.json` | re-run: its target line changed | `a_start_task_that_fails_after_the_session_started_reports_it_started` (KILLED) |
| m6660 | `mutants-r2-own-handle.json` | **a second mutation under this id** (no other id was granted): a join error reports any live slot of the id | `a_start_task_that_fails_while_another_run_holds_the_id_does_not_report_that_run_as_its_own` (KILLED) |

Every mutant run had a control of the unmutated tree first (`ran=1 failed=0`) and a `timeout -k 20 1200` per cargo run. `m6677`'s first spec (a two-line `old`) was BAD-SPEC on the box (CRLF in the archive); the specs use a one-line edit. The tests were not run on the previous tip `eece3875f` (they use APIs this round adds); the mutants are their red proofs.

The Windows cargo request is `request-cargo-2.json` (16 full test paths, `expectOses: ["windows"]`; `request-cargo-1.json` is superseded); `request-scenarios-1.json` is unchanged. Both pass `validateRequest`. Windows and the scenarios leg were not run here.

## Round 6: concurrent shutdown stops, the shared shutdown flag, the scan-filter test

Code tip `39815d1a9ce42f38b2c1826ef501e10658fdba6f` (every leg below ran on it; later commits only add these logs and this file). Changes: `SessionRegistry::end_all` asks every stop at once (a stop replies after its tree kill, so the bound covers the slowest kill, not the sum); `WeakRegistry::is_shutting_down` reads the shared `closed` flag (or a dropped registry) without the upgrade, and `RunEndRecorder` ends a run by id (`SessionRuns::on_exit_of_id`) and writes neither the exit row nor the spawn-failure event in that state; the two scan lists share one `listed` source over `query_items` and order by `last_activity DESC`; stale comments and the interim `recover_stale` state recorded in the decision and cutover notes; the open-on-drop guard on the Condvar hold of the resume shutdown test.

Legs (gated-run, judgebox, `leg.sh` on the tip, Linux only): `fmt-r6.txt`, `clippy-r6.txt`, `test-r6.txt` (`LOOM_TEST_NO_SKIP=1`), `xtask-r6.txt`, all EXIT=0. Mutants (`mutants-r6.json`, each preceded by a control run of the unmutated tree; diffs `m6697.diff.txt` to `m6699.diff.txt`, log `mut-r6.txt`): m6697 (sequential stops) KILLED, m6698 (neither the flag nor a gone registry is a shutdown) KILLED, m6699 (archived rows not excluded) KILLED. A first m6697 survived because the test held only one kill and `end_all`'s order is a HashMap's; the test now holds both kills and asserts both began. m6698 mutates both halves at once; the halves were not mutated separately. This Windows host ran only `cargo check -j 2 --all-targets` for `loom`, `loom-store` and `loom-session` (RAM-gated, free memory 3215672 KB), plus the targeted tests of the new code while developing.

Windows evidence collected from the Lead's w3 downloads, for `b27f48dd1` (source tree `b31c4157981f993107ed0da8231b24754a0132be`), which PREDATES this round's code: `win-w3-1/` (cargo, both OSes) and `win-w3-ws/` (the Windows workspace leg: 3686 passed, 0 failed), copied byte-identical (`cmp`). They are not evidence for this round's tip. The Windows request for this tip is `request-cargo-6.json` (16 full-path `expectTests`, `expectOses: ["windows"]`, valid under `validateRequest`).

**Windows evidence for the final tip `0d344dc1c`** (source tree `2bdf7d3c94e7b53a617700b0120b6b767476f4a0`), collected from the Lead's w4 downloads and `cmp`-identical to them: `win-w4-1/` (run 48456278144, `request-cargo-6.json`, Windows only: EXIT=0, 68 passed, 0 failed, all 16 `expectTests` ok) and `win-w4-ws/` (run 48456356852, the whole workspace on Windows: EXIT=0, 3690 passed, 0 failed). These are the Windows evidence for the tip; the earlier rounds' evidence above is unchanged.

Not covered: the shutdown tests use the fake backend's held kill, not a real tree kill; the `record_spawn_failure` gate has no mutant of its own; nothing reads the registry's flag from another thread under load.

## What the checks do not cover

- No real `claude` was spawned: the backend is the in-memory fake, so `--resume <engine id>` is asserted on the arguments only.
- The REST routes are tested through the gateway with a stub session layer, and the service with a recording backend; no test goes from an HTTP request to a started session.
- The platform singleton (`PlatformSecondLive`), a `starting` stored row, and the reference's no-state-filter platform scan are untested (the registry cannot be given a slot for an id the service did not start); the already-alive no-op on a `Starting` slot and an `ExitPending` start have no test of their own.
- Windows: nothing ran here.

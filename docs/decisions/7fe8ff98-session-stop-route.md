# 7fe8ff98: the human session stop, `POST /api/sessions/:id/stop`

Scope: the route and the tracked stop behind it. TS (this repo's reference copy): the route `gateway/server.ts:7297-7306`, `PtyHost.stop` `pty/host.ts:16457` with `escalateGracefulStop` `:16532`, `retireWorkerSessionIfWorker` `sessions/service.ts:12629` over `retireWorkerSession` `:12613`. Code: `crates/loom-gateway/src/session_routes.rs` (`stop`), `session_control.rs` (`StopMode`, `SessionControl::stop`), `crates/loom/src/session_stop.rs`, `start.rs` (`spawn_stop`, `end_sessions`), `crates/loom-store/src/wakes.rs` (`cancel_for_session`). Evidence: `judge/runs/7fe8ff98/`.

## Do not

- Do not write a second kill path: the stop is `SessionHandle::stop`, whose actor runs `ProcessTree::kill` (graceful Ctrl-C schedule, then the kill at six seconds; or the hard kill; then the tree is reaped).
- Do not await the kill in the route, and do not run it untracked: the answer is immediate (as in TS), and `StartCtx::end_sessions` waits for every answered stop that has not finished.
- Do not move the worker retirement after the answer: it is written before it (TS: before the `{ok:true}`).
- Do not turn an unknown or already-stopped session into a 404: the reference answers `200 {ok:true}` for both.
- Do not retire a non-worker, and do not cancel another session's wakes.

## Behaviour (the contract the tests pin)

- Body `(req.body ?? {})`; only `mode: "hard"` is hard, any other value (absent, other text, not text, an array body) is graceful.
- `200 {ok:true}` for a live session, an unknown id and an already-exited one. A failed retirement write is Fastify's default 500 with the message.
- A stopped session leaves `GET /api/sessions` and stays resumable; the stop never touches the engine id or `resumability`. The exit row, the archive and `intended` are the recorder's, as for any exit.
- A worker stop files `worker_retired {reason:"human_stop", cancelledWakes:n}` (manager = `parentSessionId`, task = its task) and deletes the worker's wakes, whether or not it was live. That bars an AUTOMATIC resume for the retirement epoch; the human resume is not barred.

## Decision verdicts

| TS record | Verdict |
|---|---|
| 710a34fa host-shell 409 | OBSOLETE here: Rust serves no host-shell terminals. Recorded grep: `grep -rn "api/terminals" crates` has no hit; the same pattern on `packages/daemon/src/gateway/server.ts` hits at lines 573, 8168 and 8175. If host terminals are ported, the 409 returns with them. |
| 4ee527d1 a human stop of a worker is a retirement | KEEP, except the two timer clears (below). |
| 5683c2e3 the first graceful write guards on `killed` | KEEP as behaviour, for queued turns: entering `Stopping` clears the message queue, so no queued turn is written after a stop (`actor.rs` tests). It does not cover the stop's own Ctrl-C: a graceful kill's thread writes its Ctrl-C itself. The flag does not exist. |
| bb3d9005, ac20c8e7 the `killed` guards on the escalation timers | OBSOLETE: there are no escalation timers. Each stop (hard or graceful) takes its own blocking kill thread through the actor; a second stop is not queued behind the first (`a_hard_stop_during_a_graceful_one_kills_promptly` pins it: the graceful kill alone takes six seconds, the test allows three). A graceful thread can still write a Ctrl-C after a hard kill has run; that is harmless, because `PtyWriter::write` is a channel send whose error is ignored and `terminate_tree` is idempotent. |
| 8882e2ca kickoff-confirm window | N/A: those timers are not ported. `retireWorkerSession` clears them in TS; the clear is carried as a deferred item onto card dc73ad7a. |

## Named gaps

- The kickoff-confirm and report-nudge timer clears (above).
- `reapOrphanedDescendants` and `verifyRootDeadOrForceKill` are not ported as such: `ProcessTree::kill` reaps through its containment and reports survivors. An unclean `StopReport` (`exited:false`, or `survivors` other than `Some(0)`) is logged as a `tracing::warn` naming the session, `exited` and `survivors`, by `SessionHandle::stop_and_log`, the one place of the rule, used by the stop of a live session and by the stop applied when a start finishes (the reference logs `[pty-reap] ... STILL ALIVE`, host.ts:9495). The reference's durable `onProcessSurvivedKill` event is a NAMED FOLLOW-UP, not done here.
- The tracked stop task is logged, not surfaced, when the kill fails.
- `LOOM_GRACEFUL_*` knobs are not wired into `SpawnSpec.stop` (follow-up filed by the Lead).
- No Windows run of the cargo tests from this host: the Windows cargo request carries them. The judge scenario PASSES on the Windows RUST target (run 48934891549, card 66761a5b's merged tree: 2/2 scenarios green, 15 stop checks, 0 engines outlived a stop; which win32 `engineGone` branch ran is not shown by the log); the TS-target Windows run (48706811013) and the Windows cargo run (48706661138) are green on the trial tree 43bd9f7ca.

## Stop during a start (fix round)

A stop for an id whose slot is `Starting` (the row is already flipped live, the engine is not yet registered) used to find no handle and answer 200 while killing nothing, so the session booted and stayed live. The reference cannot lose it: its start is synchronous from the live flip through `pty.spawn`.

- `SessionRegistry::stop_target` routes a stop under one write lock: a live slot returns its handle, a `Starting` slot records the mode in `pending_stop` (a hard stop outranks a graceful one, in either order), an unknown id is `Absent`. `launch` takes `pending_stop` from the slot it replaces and asks the new handle to stop; the slot stays registered until the exit is recorded, so `end_all` waits for it.
- A start that fails drops the slot with its pending stop, so a stop cannot follow the id to the next session. The retirement of a worker still happens before the answer.
- Chosen over making the stop await the in-flight start: the route must answer at once, and the pending record cannot outlive the slot that holds it.
- The route's half is pinned by `resume::tests::stop::a_stop_during_a_resumes_start_kills_the_engine_that_comes_up_and_files_the_retirement_first` (a held spawn, `SessionControl::stop`, mutant m7003). The rig's exit recorder writes no row, so that test asserts the exit write reaching the recorder, not the row's `exited`.
- Pinned by `start_with.rs`: `a_hard_stop_during_a_start_kills_the_engine_once_it_is_up`, `a_graceful_stop_during_a_start_reaches_the_engine_once_it_is_up`, `a_hard_stop_outranks_a_graceful_one_recorded_for_the_same_start`, `a_start_that_fails_after_a_pending_stop_ends_clean_and_leaves_no_stop_behind`.

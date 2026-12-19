# be7cda6f: a worker or Platform Lead recycle successor inherits its predecessor's usage-cap park

## Narrative

`198fcd14` made a MANAGER recycle successor inherit the predecessor's park (`rate_limited_until`, `rate_limit_deadline`, `last_error`) before `pty.spawn`, so the spawn-time hold (`isRateLimitParkedAtStart`, `ae410650`) starts it held and its handoff kickoff is delivered once after the lift (`Live.kickoffPending`). `recycleWorker` and `recyclePlatformLead` minted an unparked successor, so a StopFailure-parked predecessor's handoff was submitted straight into the capped account.

## Decisions

1. **Platform Lead:** `recyclePlatformLead` calls `db.inheritRateLimitPark(oldLeadId, fresh.id)` between `setProcessState(fresh, "live")` and `pty.spawn`, inside the spawn try. The old Lead's pty is stopped by the deferred settle, so its park is still on the old row.
2. **Worker: the park is snapshotted BEFORE the stop.** `recycleWorker` hard-stops and awaits the predecessor before it mints the successor, and the exit handler (`index.ts`, `db.clearRateLimit`) clears the park columns. A bare `inheritRateLimitPark` after the stop finds nothing and silently no-ops. `Db.getRateLimitParkSnapshot` is read next to the durable-queue read (synchronously ahead of the stop) and `Db.applyRateLimitParkSnapshot` stamps it on the fresh row after `insertSession`, before `pty.spawn`, inside the spawn try. `inheritRateLimitPark` itself is unchanged.
3. **No replay of the predecessor's killed turn.** `rateLimitKilledTurn` is Live-only and dies with the predecessor. The successor is a fresh Live with `kickoffPending` set, so on the lift `resumeAfterRateLimit` replays nothing and drains: its own handoff is the one turn.
4. **Claude harness only.** A codex session has no park detector (the `9a9e6249` review), so a codex predecessor is never parked and a codex successor has no held seed. Out of scope. This record is the only place that fact lives (a text scan of `codex-host.ts` was tried and dropped: the park writers are not in the host).
5. **The CAP INSTANT is carried, on all three recycle paths** (product decision): the snapshot also holds `rate_limit_loop_last_cap_at`. The watcher compares the global usage latch against it (`decideClaudeRateLimitClear(now, lastCapAt)`). Without it a successor's lift sees an unknown cap instant and keeps the latch (`window-ahead` inside the 6 h recency window, else `park-instant-unknown`), so the latch the predecessor's own lift would have cleared at the reset lingers. The loop-breaker cannot misfire on it: `stepLoopBreaker` counts a cap as quick only from `lastResumedAt`, and the successor has none until the watcher resumes it, so `recapCount` stays 0 on its first cap; `lastCapAt` is only written, never compared, there. `recapCount`, `lastResumedAt` and the bailed marker are NOT carried. A BAILED predecessor passes nothing (a bail NULLs `rate_limited_until`, so there is no park to snapshot; same as the manager path, `sha:6198ae6a`).
6. **One column set.** `inheritRateLimitPark` is `apply(successor, snapshot(predecessor))`; the manager path and the two new paths share it.
7. **`reconcileFailedSpawn` clears the park** (`clearRateLimit` + the loop-breaker state, mirroring the exit handler) for every role, so a failed successor spawn leaves no parked archived row.

## The snapshot-to-apply window (worker)

Between the snapshot (next to the durable-queue read) and the apply sit the stop poll (up to ~5 s), `verifyRootDeadOrForceKill` and `retireSiblingSessionsForTask`. A lift of the predecessor inside that window (watcher or a human clear on a session already being killed) leaves the successor holding a park the predecessor no longer has. The three bounded outcomes: (a) the successor's own `rate_limit_deadline` is armed, so the watcher resumes it at the resume-at (already past ⇒ the next tick), or bails it at the deadline, leaving the human clear routes; (b) a human clear on the successor lifts it at once; (c) the cost is a handoff delayed until then, never a lost or doubled one. No re-read is possible (the exit handler cleared the predecessor).

## Do not

- Do not read the worker's park after the stop: the exit handler has already cleared it, and the copy silently no-ops.
- Do not copy `recapCount`, `lastResumedAt` or `rate_limit_bailed_at`: a new episode on the successor starts clean. Do carry the cap instant (decision 5), or the latch is never cleared at the successor's lift.
- Do not drop the park clear from `reconcileFailedSpawn`: an inherited park would stay on the archived failed row.
- Do not apply the park after `pty.spawn`: the start hook reads the row once.
- Do not refuse the recycle for a parked predecessor (`198fcd14`: a refused teardown is a one-way door under a cap).
- Do not replay `lastPrompt` for a successor; the kickoff latch owns delivery.

## Rust port

The same three changes apply to `loom-rust` (card `b9352b96`): the worker snapshot-before-stop, the Lead inherit, and the claude-only (codex has no park) fact.

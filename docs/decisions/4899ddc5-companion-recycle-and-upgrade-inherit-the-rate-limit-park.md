# 4899ddc5: a companion recycle and a companion capability upgrade keep their usage-cap park

## Narrative

`be7cda6f` (record `be7cda6f-worker-and-lead-recycle-successors-inherit-the-rate-limit-park.md`, read it first) made a worker, Platform Lead and manager recycle SUCCESSOR inherit the predecessor's usage-cap park, so the successor starts held and its kickoff is delivered once after the lift. A companion differs in one way: `recycleCompanion` and `upgradeCompanionCapabilities` keep the SAME session id and row (`79e030d9`), so there is no successor row and nothing to `inherit` from. The old pty's exit handler (`index.ts`) still clears `rate_limited_until`, `rate_limit_deadline`, the loop-breaker state (the cap instant) and the bailed marker during the stop, before the new pty is spawned. The new pty then read an unparked row (`isRateLimitParkedAtStart`) and started UNHELD: the recycle's persona/memory kickoff (`recycleCompanion`), or the carried queued messages (`upgradeCompanionCapabilities`, a `--resume` that injects no kickoff), were submitted into the capped account.

## Decisions

1. Both paths use the `be7cda6f` pair unchanged: `Db.getRateLimitParkSnapshot(sessionId)` synchronously BEFORE the stop (in `recycleCompanionInner` right after the guards, in `upgradeCompanionCapabilitiesInner` right after the repin), and `Db.applyRateLimitParkSnapshot(sessionId, snapshot)` onto the same row immediately before the spawn (`recycleCompanion`: inside the spawn `try`, after `clearEngineSessionId`; upgrade: right before `resume()`). The snapshot carries `until`, `deadline`, `lastError` and the cap instant; `recapCount`, `lastResumedAt` and the bailed marker are NOT carried.
2. The spawn-time hold, the queued kickoff (`Live.kickoffPending`), the watcher lift and the usage-latch clear are all role-generic and unchanged; every companion channel path (chat inbound, heartbeat, reminders, attention push, capability nudges) already goes through `enqueueStdin`, which a held pty queues. Held means queued, not lost and not bypassed.
3. `recycleCompanion` clears the exhaustion mark with `setContextExhausted(id, null, null)`, which also nulls `last_error` and so the banner just stamped. The park banner is put back right after (only when it is not itself the `Context exhausted` text, since that text is what the clear removes on purpose). The park columns were never touched by the clear.
4. A failed spawn leaves no parked row: the recycle's `reconcileFailedSpawn` already clears the park (`be7cda6f`); the upgrade clears it itself when `resume()` throws, because `resume()` can refuse before it spawns and the exit handler will never run for a pty that never existed.
   - The upgrade reads the park a SECOND time, synchronously after the busy-wait's final `drain()` and before `stop(graceful)` (nothing awaited between), and uses it when non-null, else the early read (a pty that died on its own during the wait). A cap can land on the in-flight turn inside that wait.
   - When the snapshot's banner is the exhaustion text (exhaustion stamped after the park overwrote it), a fresh `usage limit — resumes <until>` banner is written. The `Context exhausted` prefix is the module export `CONTEXT_EXHAUSTED_LAST_ERROR_PREFIX` in `db.ts`, never a copied literal.
   - A resume-at already past at the apply is still applied; the next watcher tick resumes it (the deadline, not the resume-at, decides a bail).
5. A stop that times out aborts both paths before anything is persisted; the old pty never exited, so its park is intact. Nothing to do there.

## Third-path sweep

A search of `sessions/service.ts` for a function that both calls `pty.stop(` and respawns (`this.resume(` / `this.pty.spawn(`) finds exactly three: `recycleWorker` (`be7cda6f`), `recycleCompanionInner` and `upgradeCompanionCapabilitiesInner` (this card). Every other `this.resume(` caller resumes a session that is ALREADY exited (restore, wake, boot, `worker_resume`, crash recovery), where there is no park to carry because the exit handler cleared it long before. Named residual, not fixed here: `recycleManager`'s halted-recycle recovery resumes the PREDECESSOR after a failed successor, and that predecessor's own park was cleared by its stop; the park lives on the successor row only (carried by `198fcd14`).

## Do not

- Do not read the park after the stop: the exit handler has already cleared it and the copy silently no-ops (`be7cda6f`).
- Do not apply the park after `pty.spawn` / `resume()`: the spawn reads the row once.
- Do not refuse a recycle or an upgrade for a parked companion: a refused teardown is a one-way door under a cap (`198fcd14`).
- Do not copy `recapCount`, `lastResumedAt` or the bailed marker; do carry the cap instant, or the latch is never cleared at the lift.
- Do not drop the banner restore after the exhaustion clear, or a parked recycled companion shows no usage-limit banner.
- Do not drop the clear-on-throw around the upgrade's `resume()`: an exited row would stay parked.

## Rust port

The same two changes apply to `loom-rust` (sibling of card `b9352b96`): snapshot the companion's park before the stop in the companion recycle and the capability upgrade, apply it before the spawn / resume, restore the banner after the exhaustion clear, clear it when the resume throws. Append to the Rust card `4b5e2fa5`.

## Tests

`packages/daemon/test/companion-recycle-inherits-rate-limit-park.mjs` (recycle: C1-C3, C5, C6; upgrade: U1-U3).

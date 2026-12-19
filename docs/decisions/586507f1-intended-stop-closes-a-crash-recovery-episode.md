# 586507f1 — an intended stop closes an open crash-recovery episode

## Context

`CrashRecoveryWatcher` only filed `session_recovered` from its live+stable branch. An INTENDED stop
(`worker_stop`, session stop, auto-retire, recycle predecessor; every `pty.stop()`) records no
`session_died` (`recordUnexpectedExit` returns early), so a session auto-resumed after a crash and then
stopped on purpose looked like a re-death: the old `session_died` had no later `session_recovered`, the
row was `exited` and under the cap, so the tick resumed it again, up to `crashRecoveryMaxAttempts`, then
paged a false `[loom:crash-loop]` banner and the parent manager.

## Fix

`recordIntendedStop` files ONE `session_recovered {afterAttempts, reason: SESSION_RECOVERED_REASON_INTENDED_STOP}`
only when an episode is open (the tick's own position-based test), and clears a `[loom:crash-loop]` lastError.
It is idempotent and has TWO hooks, because `pty.stop()` returns early on a session that is no longer alive and
so never reaches onExit for a stop of an already-DEAD session:
1. onExit's intended branch (`recordUnexpectedExit`, index.ts) for a LIVE pty stopped via `pty.stop()`;
2. the durable stop intent in `SessionService`: `retireWorkerSession` (worker_stop, killAllWorkers, auto-retire,
   merge-confirm, sibling sweep) and `recordHumanStop` (human/Lead/companion stop, including an exited
   manager). `recordHumanStop` is the ONE path under BOTH `stopSession` and the REST `POST /api/sessions/:id/stop`
   route: a worker goes through `retireWorkerSessionIfWorker` (which closes via `retireWorkerSession`), any other
   role calls `recordIntendedStop` directly. The REST route used to call only `pty.stop` + the worker retirement,
   so a human stopping an already-DEAD manager/Lead never closed its episode and the watcher kept resuming it.
   `retireWorkerSessionIfWorker` stays a no-op for a non-worker.
A genuine second crash exits with `intended:false`, files a fresh `session_died` after the marker, and is
counted from there as before.

## Named residual

A graceful daemon stop never reaches onExit, so an episode open across it is not closed; the boot-time
fleet resume and then the watcher resume it. Wanted behaviour.

## Do not

- Do not fix this by requiring a fresh trigger after the last attempt: a resume that never starts files no
  exit, so the watcher would stop counting and retry every tick without a bound.
- Do not file the marker unconditionally on every intended stop; only when an episode is open.
- Do not file it for an `intended:false` exit; that is the genuine crash the cap exists to bound.

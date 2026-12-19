# 9249904c — a failed busy-column write reaches reconcile's heal, through a write-only repersist

## What was wrong

`SessionService.handleBusyEdge` (the `events.onBusy` implementation) wraps `db.setBusy` in its own try/catch (`f18a2201`) so the manager notify/purge always runs. That swallow also hid the failure from `PtyHost.persistBusy`, whose catch is the only place `busyPersistDirty` is set. So a failed busy write (e.g. SQLITE_BUSY) left the `busy` column stale for an idle session, and `reconcile()`'s heal (`if (live.busyPersistDirty) …`, claude and codex loops) never ran. Readers of the DB row (idle-watcher, busy-worker-watcher, context-watcher, `worker_list`, REST rows, boot crash-recovery reads) saw a false mid-turn. Delivery was unaffected (it gates on in-memory `live.busy`).

## What changed

- `handleBusyEdge`'s write catch calls `pty.markBusyPersistDirty(sessionId)`. The notify/purge below still runs; nothing is rethrown.
- `PtyHost.markBusyPersistDirty` is a pure flag write on the session's `Live`/`CodexLive`, and a no-op when the session has no live entry (a stale mark must not outlive the session).
- `persistBusy` clears `busyPersistDirty` BEFORE the `onBusy` callout instead of after, so the mark set during the callout is not erased by a successful return. A throw still sets it.
- `reconcile()`'s heal (both loops) goes through the new optional `events.onBusyRepersist` → `SessionService.repersistBusyColumn` (`db.setBusy` only; throws on failure so the mark stays). Absent the event it falls back to the old `persistBusy` retry.
- Rejected: rethrowing from `handleBusyEdge`. `reconcile()`'s retry would re-run the whole callback, duplicating the idle nudge and re-stamping `workerTurnStartedAtMs`. The same duplicate already existed for a non-DB `onBusy` throw; the write-only heal removes it.
- The trade: the write-only heal also no longer retries a failed notify / purge / timer-clear / `armWorkerReportNudge` after a SUCCESSFUL write (pinned by case B of `pty-busy-write-failure-heals.mjs`). Acceptable because those are best-effort edge side effects whose retry was never reliable (a late nudge for a turn that ended ticks ago is stale, and a re-stamped `workerTurnStartedAtMs` is wrong), while a stale column is read forever by every DB-row reader.
- The heal also runs the guarded, idempotent `clearContextExhaustedOnResume` when the CURRENT `live.busy` is true, since a failed rising-edge `setBusy` skips it (same try). Otherwise it stays write-only.

## Finalize window (1cfe617c)

`handleBusyEdge` runs inside the per-session finalize window. The additions there are one synchronous flag write (`markBusyPersistDirty`: two map lookups, one boolean assignment) in a catch that is already on the failure path. It enqueues nothing, awaits nothing, and neither reads nor writes `finalizingSessions`. `repersistBusyColumn` runs only from `reconcile()`, outside any finalize window.

## Exhaustion mark (gap closed)

`clearContextExhaustedOnResume` shares `handleBusyEdge`'s try with `setBusy`, so a failed rising-edge write left `context_exhausted_at` stale on a turning session (wrong `worker_list.contextExhaustedAt`, `workerContextWarningFor`, an undismissed companion notice). `repersistBusyColumn` now calls it when `busy` is true. Pinned by cases E (claude) and F (codex) of `pty-busy-write-failure-heals.mjs`.

## Do not

- Do not rethrow from `handleBusyEdge` to reach the dirty mark, and do not make the heal call `onBusy`/`handleBusyEdge` again: it re-fires the manager nudge, purge and turn-start stamp.
- Do not remove the `markBusyPersistDirty` call from the write catch: without it `reconcile()` never heals a swallowed failure.
- Do not move the `busyPersistDirty = false` back to after the `onBusy` callout in `persistBusy`: it erases the mark `handleBusyEdge` sets during the call.
- Do not let `markBusyPersistDirty` create or touch state for a session with no live entry.
- Do not add an enqueue or an `await` to `markBusyPersistDirty` or the `handleBusyEdge` catch: they run inside the finalize window (`1cfe617c`).

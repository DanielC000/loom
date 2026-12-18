# 4508e750 — a rate-limit-parked session's restart-carried pending is replayed when its park resumes

## What was lost

`requestDaemonRestart` snapshots every live session's NON-durable pending (entries with no `onDeliver`) into the restart intent's `pending`. `resumeFleetOnBoot` then skipped a parked session (`isParked`) before `replayPending`, in both the main loop and the requester branch, and nothing else ever read the intent (it is cleared before the call). Those entries were silently lost.

Not affected:

- A DURABLE message to the parked session (a manager's `worker_message`, a worker report into a parked manager) is excluded from the snapshot on purpose (2ca18433) and redriven by `recoverUndeliveredMessagesOnBoot`. The card's own example was wrong about this; only the non-durable class (human composer turns, companion inbound, `[loom:*]` warnings, agent messages without a durable record) was lost.
- `recoverCrashOrphanedWorkers` takes no intent, so it has nothing to replay.
- A park that already elapsed during downtime is not `isParked`, so it replays at boot as before.

## Fix

`PtyHost.stashParkedRestartPending` holds the entries on the resumed `Live` (`parkedRestartPending`), not in `pending`: a boot-resumed Live is not `rateLimited`, so enqueueing at boot would drain straight into the capped account. `resumeAfterRateLimit` replays them after its own lastPrompt replay or the no-lastPrompt note (5b380bcb), with exactly `replayPending`'s `enqueueStdin` call (kind `agent`, route `system`, no senderId, hold and mintedAt restored). It is the one chokepoint for the watcher and both human clear routes.

Order, oldest first: the replay/note, then the stash, then whatever queued during the park. The newer entries are spliced aside BEFORE the replay/note and pushed back at the tail afterwards. Enqueueing the note onto a non-empty queue drains that queue's head, so without the splice a newer entry would be submitted ahead of the older stash.

The stash is also part of the queue everywhere else the host treats `pending` as the queue:

- `getPersistablePendingSnapshot` returns the stash ahead of `pending`, with holds and mintedAt re-indexed, so a bail then `daemon_restart` then boot keeps it.
- `flushPending` hands the stash back first, as `kind:"agent"`, source `system` entries, and consumes it. Every caller that flushes therefore carries it: the worker, manager and Platform Lead recycles (`carryPendingToSuccessor`, three call sites), the companion upgrades, and the redirect supersede (older direction is superseded, like any queued direction). No call site needed its own change.

## Who clears the stash

The stash lives on the `Live`, so it cannot be inherited by a later Live. It is also cleared on pty exit (the exit cleanup beside `pending.length = 0`) and on `stop()`. A bail (`bailRateLimitEpisode`, decision 6198ae6a) deliberately does NOT touch the Live and the pty stays held, so the stash stays with it for the human clear, which calls `resumeAfterRateLimit`; clearing it at bail would lose messages a held `pending` keeps.

## Residual and known gaps

- A second `daemon_restart` inside one park is covered: the snapshot includes the stash. What is still lost is a crash (no restart intent), for a parked session or any other, as before this card.
- Known gap, not built: the stash is invisible to `getPendingEntries` (so to the UI's queued list and the companion dedupers that read it) and to `consumePending`, `deleteQueued` and the other selective queue operations. It is visible only to the snapshot, `flushPending` and the resume replay.
- Closed by card ae410650 (see `ae410650-boot-resumed-parked-session-starts-held.md`): a boot-resumed parked Live now starts `rateLimited=true`, so other messages (including the durable redrive) are held instead of draining into the capped account.

## Do not

- Do not enqueue the carried entries at boot for a parked session; the resumed Live is not `rateLimited` and they would drain into the capped account.
- Do not replay them before the lastPrompt replay or the note.
- Do not replay them after entries that queued during the park: the stash is older and goes first (sha:6c039197's FIFO). Set the newer entries aside before the replay/note, not after it.
- Do not touch `live.rateLimited` here (6198ae6a).
- Do not drop the stash from `getPersistablePendingSnapshot` or `flushPending`; a snapshot or a recycle that ignores it silently loses entries a held `pending` would have kept.

Test: `packages/daemon/test/restart-parked-pending-replay.mjs`.

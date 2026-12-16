# 4508e750 — a rate-limit-parked session's restart-carried pending is replayed when its park resumes

## What was lost

`requestDaemonRestart` snapshots every live session's NON-durable pending (entries with no `onDeliver`) into the restart intent's `pending`. `resumeFleetOnBoot` then skipped a parked session (`isParked`) before `replayPending`, in both the main loop and the requester branch, and nothing else ever read the intent (it is cleared before the call). Those entries were silently lost.

Not affected:

- A DURABLE message to the parked session (a manager's `worker_message`, a worker report into a parked manager) is excluded from the snapshot on purpose (2ca18433) and redriven by `recoverUndeliveredMessagesOnBoot`. The card's own example was wrong about this; only the non-durable class (human composer turns, companion inbound, `[loom:*]` warnings, agent messages without a durable record) was lost.
- `recoverCrashOrphanedWorkers` takes no intent, so it has nothing to replay.
- A park that already elapsed during downtime is not `isParked`, so it replays at boot as before.

## Fix

`PtyHost.stashParkedRestartPending` holds the entries on the resumed `Live` (`parkedRestartPending`), not in `pending`: a boot-resumed Live is not `rateLimited`, so enqueueing at boot would drain straight into the capped account. `resumeAfterRateLimit` replays them LAST, after its own lastPrompt replay or the no-lastPrompt note (5b380bcb), with exactly `replayPending`'s `enqueueStdin` call (kind `agent`, route `system`, no senderId, hold and mintedAt restored). It is the one chokepoint for the watcher and both human clear routes.

## Who clears the stash

The stash lives on the `Live`, so it cannot be inherited by a later Live. It is also cleared on pty exit (the exit cleanup beside `pending.length = 0`) and on `stop()`. A bail (`bailRateLimitEpisode`, decision 6198ae6a) deliberately does NOT touch the Live and the pty stays held, so the stash stays with it for the human clear, which calls `resumeAfterRateLimit`; clearing it at bail would lose messages a held `pending` keeps.

## Residual

The stash is in memory. A SECOND `daemon_restart` before the park clears loses it: the second snapshot reads `live.pending`, which is empty. Closing that needs the park re-armed on the resumed Live (a separate card).

## Do not

- Do not enqueue the carried entries at boot for a parked session; the resumed Live is not `rateLimited` and they would drain into the capped account.
- Do not replay them before the lastPrompt replay or the note.
- Do not touch `live.rateLimited` here (6198ae6a).
- Do not read this as covering a second restart inside one park.

Test: `packages/daemon/test/restart-parked-pending-replay.mjs`.

# e6277d9c — park/unpark a worker, and a manager `worker_resume`, over ONE resume core

A manager can hold a worker through a planned wait (`worker_park`, or the worker's own `park_me`) and bring
it back as the SAME engine session (`worker_unpark`, the timed wake, or `worker_resume` for a worker it
stopped). A park is `worker_stop` WITHOUT the retirement: no `worker_retired` marker, wakes kept.

## State model

- Parked = the latest `worker_parked` event is newer than the latest `worker_unparked`, AND
  `parked.seq` > the latest `worker_retired` seq (a stop AFTER the park ends it, and it stays ended after
  the retirement is lifted), AND the row has no recycle successor (`Db.isWorkerParked`). Compared by
  `orchestration_events.seq`, never ts/rowid (same discipline as `worker_retired`, record 4ee527d1). No
  schema change.
- Do not compare against `isWorkerRetirementActive` here: that flag clears when `worker_resume` lifts the
  retirement, so a park -> worker_stop -> worker_resume worker would read as parked again while live.
- `worker_parked` is filed BEFORE `pty.stop`, so the exit handler (archive, strand notice) already sees it.
- `archiveOnExit` skips a parked worker: `listWorkers` hides archived rows, and capacity, the per-task
  mutex and `worker_list` all read it. `resume()` clears the park (`worker_unparked`) only after a
  successful spawn.
- A `worker_stop` on a parked worker retires it normally (wakes cancelled, bar armed) and wins.

## One resume core

`SessionService.resumeWorkerForManager` serves `worker_unpark` (source `unpark`, requires parked) and
`worker_resume` (source `resume_tool`). The timed wake goes through `resumeForWake`, which cap-checks a
PARKED worker only. Guards run before any mutation: lineage/adopted (service parent check after the MCP
lineage self-heal), same project, plain `worker` role, not live (verified pty liveness), not merged
(`merge_done`), no recycle successor, worktree and branch exist (stamped repoKey), no merge or gate in
flight, no other live holder of the task, and the cap. The cap check and `resume()` are synchronous and
adjacent after the one git await, so no in-flight cap claim is needed.

The stop's bar on automatic resume is lifted ONLY by an explicit manager `worker_resume`, via the narrow
`resume({liftWorkerRetirement:true})`, which files the existing `worker_retirement_lifted` event after a
successful spawn. It does NOT pass `allowSuperseded`.

## Capacity and the per-task mutex

- A parked worker is exited, so it is already outside `maxConcurrentWorkers` (the live count).
- Unpark/`worker_resume` at a full cap REFUSE (`cap-full`), never queue (the `worker_revive` posture).
- A due park wake at a full cap defers strictly: the wake is re-inserted (`WakeDeferredError`) and the
  manager gets ONE `[loom:park-wake-deferred]` nudge per episode.
- A parked worker still owns its task: `claimTaskWorktreeRefusal` (spawn/recycle/revive side) refuses a task
  with a parked worker, naming it, with "worker_unpark or worker_stop it first".

## Bounds, refusals and the pause rule

- Every park files a wake. With no window the default is the 24h maximum bound (`MAX_DELAY_SECONDS`), so a
  park can never strand a worker whose manager dies or forgets it. A park at the per-session pending-wake
  maximum refuses with reason `too-many-wakes` (both `worker_park` and `park_me`).
- `worker_recycle` refuses a PARKED worker (naming `worker_unpark`); a row that already has a recycle
  successor is never parked.
- `adoptOrphanedWorkers` covers parked workers (they are exited, so a live-only filter would miss them), and
  a parked-only fleet adopts as a check rather than a crash.
- A due park wake whose resume is blocked by something IN FLIGHT (a spawn/recycle, or a merge for the task)
  defers: the wake is re-inserted and retried next tick. The in-flight claim is a typed
  `TaskClaimResumeError` with `transient:true`; the defer keys on that, never on message text. Any other
  failure drops the wake and sends the manager one `[loom:park-wake-dropped]` notice (the manager is the only
  party that can still bring the worker back).
- At a full cap a park with no window stays parked until a slot frees or the manager acts, with ONE
  `[loom:park-wake-deferred]` notice per episode (the episode marker is in memory, so a restart re-notifies once).
- resume() deletes the park's OWN wake (read before the epoch ends) on EVERY resume path, so a human REST
  `/resume` or a restart mid-stop cannot leave a pending "timed park has ended" nudge for a live worker.
- Kill-all / pause: `killAllWorkers` retires parked workers too (cancels their wakes, ends the park), with
  no stray-process sweep (a parked worker has no process and cannot own a self-check gate, so `worker_stop`'s
  sweep is the only difference). A throw retiring one worker is logged and the rest still retire. And `resumeForWake` DEFERS a parked worker's wake while the global pause or its
  manager's pause is latched, so a pause also covers parks made after the kill; unpausing releases it.

## Do not

- Do not let `killAllWorkers` filter on `processState === "live"` only: a parked worker is exited yet holds a
  wake that would resume it and spend tokens after the owner's emergency stop.
- Do not classify a transient resume refusal by regex on its message; carry the typed kind.

- Do not add `worker_parked`, `worker_unparked` or `worker_park_wake_deferred` to the trigger, activity,
  gate-history or report-resolved event-kind lists: a park is audit-only, not manager activity, and must not
  resolve an awaiting-review report.
- Do not lift the retirement bar with `allowSuperseded` for a manager resume; that flag also bypasses the
  recycled-session and retired-successor refusals.
- Do not call `retireWorkerSession` from a park (it cancels the wakes the park depends on and arms the bar).
- Do not archive a parked worker on exit, and do not let a park cancel a gate or merge (a park refuses
  while one is live).
- Do not spawn from any of these tools: they resume an existing worker row only.
- Do not drop a parked worker from boot reconcile's protected-worktree set: it is exited by design, so without
  that entry Pass B would GC a clean worktree and the timed resume would find the cwd gone (row marked dead).
- Do not let `reparentLiveWorkers` re-parent only `process_state='live'` rows: a recycled manager would
  strand its parked workers (and capacity/deferral nudges would read the old manager).

## Amendment (card 69b631b8) — a park stops protecting a worktree once its task is terminal

The "parked worker keeps its worktree" protection now holds only while the parked worker's task is NOT in its project's
terminal column. A parked worker whose card is terminal is judged by the ordinary work check (clean, no commits ahead of its
base, no nested repo) like any other exited worker. A taskless parked worker, an unreadable project/task, and
parked-with-an-open-card stay protected exactly as before (`buildProtectedWorktreePaths`, `sessions/service.ts`).

- Do not widen this to "parked and anything": protection is dropped ONLY for a terminal task, and removal still requires the work check.

## Known residual

A worker caught MID-park (park filed, process not yet exited) when the daemon is restarted gracefully is
still captured by the restart intent as a live worker and resumed once; crash recovery and the boot archive
backstop DO skip it. The window is the graceful-stop duration.
- Do not make boot/crash recovery resume a parked worker: it is exited-and-parked, never live at capture.

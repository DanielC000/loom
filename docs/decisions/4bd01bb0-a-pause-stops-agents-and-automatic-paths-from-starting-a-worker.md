# 4bd01bb0 — while a pause stands, no agent and no automatic path starts a worker process

## The gap

`worker_spawn` refused under a pause, but `worker_resume`, `worker_unpark`, `worker_recycle` and a due wake did not, so a manager could put back workers the owner had just stopped. Waiting spawns in the cap queue survived a kill-all and started after the resume, and lifting a pause drained nothing.

## The rule

While a pause stands (global, or on that manager), no agent and no automatic path starts a worker process where none is running; turns for running workers go on. A kill-all latches the global pause, so the same rule covers it.

## Decision

**Where the check lives: the entry points, not `resume()`.** The owner resumes through REST, which calls `resume()` directly, so `resume()` stays pause-blind. The check is in `resumeWorkerForManager` (on entry and again right before `resume()`), `recycleWorker`, `resumeForWake`, the companion's `session_resume` (workers only) and `spawnWorker`. A flag cannot tell the owner from an agent: internal recycle recovery passes `allowSuperseded` too.

**Recycle.** Whether the predecessor was running (live and not retired) is read once, on entry. A running one is being replaced, which adds no worker, so a plain pause never refuses it, even if someone stops it during the call. A stopped or retired one is refused on entry, before any teardown, and again after the teardown if the pause arrived meanwhile.

**Wakes.** A wake that would start a worker is deferred, not dropped. It fires once after the pause is lifted and says it is late. The pause is stored (b4256302); the set of late wakes is in memory, so a wake deferred before a restart does not say it is late. A worker that a boot HELD is the exception: lifting the pause does not release its wake, which fires once after the worker was resumed explicitly (b4256302).

**Cap queue.** A kill-all drops every waiting entry, with one notice per manager; a manager that is gone gets a log line. The drop runs after the live workers are stopped and barred, is guarded, and reports a failure through `incomplete`. `worker_stop` on a dropped entry answers `killed`. Lifting a pause drains the queue from a listener that runs on a later microtask, so it cannot throw into the resume route; a still-paused manager's drain returns at its own check. The 30-minute expiry still runs under a pause, and its notice says so.

**A popped entry still counts as queued, for a kill and for a lift.** While a drain's spawn is running the entry is in no registry, and a refused taskless spawn awaits its cleanup there. The drain reads the kill count before the pop; if it changed, no re-queue path (pause, usage limit, lost cap race) puts the entry back: it is dropped with the kill-all's notice. The kill route's result makes no claim about the queue. A pause that was lifted during that window drained without the entry, so the drain runs again after putting it back.

**The pause follows the manager.** `pause(managerId)` resolves the recycle lineage once, from one read of the links, and `OrchestrationControl` holds it in memory as two plain lists per paused lineage: every covered id, and the chain of ids it can list (oldest first). No read walks the database.

- A successor joins in `Db.insertSession`, the one place every recycle passes, before the row is written: a failure there refuses the successor and leaves the manager paused.
- A deleted or unlinked session stays covered and only stops being listed, so deleting any generation never lifts the pause.
- Any covered id pauses or lifts the whole lineage. `pausedScopes()` lists the newest generation still linked and not deleted; after a halted recycle that is the successor, though both halves are paused.
- The expiry history holds the same lists, so a successor born after a lift is still covered for the time before it.
- The scheduler, event triggers, polls and the refusal text read `isGloballyPaused()`.

No ws frame is sent when a recycle changes the listed id.

A kill-all since the pop also owns a popped entry whose spawn failed for any other reason. A manual spawn that releases its claim without going live drains the queue, since a lift during it found the slot taken.

## Agent-callable paths that reach plain `resume()`

- Companion `session_resume`: checked (workers only).
- Webhook, event-trigger and poll wake targets (`resolveWakeDeliveryTarget`): checked (workers only).
- `daemon_restart` (manager, Platform Lead) then the boot resume: the pause is stored and held workers are not restarted (b4256302).
- No Platform Lead tool and no MCP fork or restore tool reaches it; fork and restore are human REST only.

## Named gaps

- The web app lifts only the global pause; a per-manager pause is lifted over REST.
- A usage-limit replay and queued direction still give a running worker its turn.
- A predecessor deleted before the manager is paused cuts the chain there: older generations are not covered.
- A manager that adopts a paused manager's orphaned workers is another lineage, so it is not paused.

## Do not

- Do not add the pause check to `resume()`: it would refuse the owner.
- Do not refuse, under a plain pause, a recycle whose predecessor was running when the call came in.
- Do not move a stopped predecessor's recycle refusal after its teardown: only a pause that arrived during the call is refused late.
- Do not drop a deferred wake.
- Do not put the kill-all queue drop before the live workers are stopped and barred, or leave it unguarded.
- Do not call the resume listener synchronously from `resume()`.
- Do not read the database in `isPaused`, `wasPausedAt`, `pausedScopes` or a global pause.
- Do not insert a recycle successor except through `Db.insertSession`, or register it after the row is written.
- Do not remove an id from a paused lineage's covered set when its session is deleted or unlinked.
- Do not null `recycled_from` on a session that lives on.
- Do not put a drained entry back on the queue except through the one check of the kill count read before the pop.
- Do not return from a pause re-queue without draining again if the pause is already gone.
- Do not offer an immediate retry after a recycle that a pause or kill-all refused.
- Do not put a card or decision id in the refusal text or a tool description.

Tests: `packages/daemon/test/paused-resume-recycle.mjs`, `packages/daemon/test/paused-manager-recycle.mjs`.

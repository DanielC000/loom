# 35564f3c — a halt or hold that lands during an await still stops what is being created

## The gap

`spawnWorker` checked the pause and the card hold only before the worktree cut, which can take minutes. Kill-all pauses and then stops the workers it can see; a worker still being created is not one of them, so it went live while the manager was paused. A held card, a worker recycle's teardown, an in-place resume and an Agent Run's snapshot had the same shape.

## Decision

**Worker spawn.** The late point of `81321f54` (after the last await, synchronously before the row insert) also re-checks, in this order: a kill-all since entry, the card (deleted, terminal, held), the pause, then the usage limit. A refusal creates no row, leaves the card where it is and releases every claim. A tasked spawn keeps its worktree; a taskless one discards it only if untouched. The pause covers the calling manager's whole recycle lineage (`4bd01bb0`).

**A pause re-read is not enough for a kill.** A resume during the cut lifts the latch. `OrchestrationControl` therefore counts kill-alls; each create or replace path snapshots the count before its first await. The count is global because the only kill (`killAllWorkers`, the `/api/orchestration/kill` route) is global: no kill targets one manager, so no lookup of the caller's lineage is needed. It is bumped before the worker list is read, with no await between.

**Cap-queue drain.** Every re-queue (plain pause, usage limit, lost cap race) goes to the front of the queue under the current owner: a recycled manager never drains its own key again. None happens if a kill-all ran since the pop (`4bd01bb0`). A spawn refused by a kill-all, a hold, or a deleted or terminal card is dropped and the manager is told which card and why. Re-queueing a killed spawn would start it again on resume.

**Failed-spawn notice.** It offers `retryOpId` replay after a pause or usage limit, never after a kill, hold, deleted or terminal card.

**Worker recycle and in-place resume of a running worker: only a kill-all refuses.** A plain pause lets the replacement finish (a recycle of a running worker called while already paused succeeds too; a recycle of a stopped one is refused, see `4bd01bb0`). On a kill, the predecessor is retired as the kill would retire it, so no automatic path resumes it. A recycle creates no successor, records `recycle_failed`, and sends the manager the flushed queue and the handoff text. `worker_resume` brings the predecessor back.

**Explicit `worker_resume` / `worker_unpark` in flight.** It awaits the plan and the branch check, then lifts the stop's retirement, so a kill-all landing inside it was undone. It now snapshots the count on entry and refuses (`killed`) right before `resume()`, leaving the worker as the kill left it.

**Kill-all's own reach.** It also retires every exited worker that an automatic path would still resume: parked, a pending wake (the wake ignores a pause for an unparked worker), an open crash-recovery episode (the watcher runs once the pause lifts; a closed episode is not barred), or in the resume set of a boot that has not resumed yet (`expectBootResume`, called before listen; nothing in the DB names that set). The candidates come from those sources, not from the session list: an exited worker is normally archived, and every automatic resume un-archives it. Already-retired, superseded and merged rows, other roles, and workers with none of those four are left alone. Both boot paths honour it because `resume()` reads the bar live. An explicit `worker_resume` or an owner resume still works.

**Nothing that can fail stands before the bar.** Order: pause, count, stop and bar the live workers, issue their gate cancels, then select and bar the exited ones. Each source, each row in a source, each stop and each retire is guarded on its own; a row that cannot be judged is barred. What could not be done is logged and returned as `incomplete` by the kill route, which still succeeds. The gate cancels are issued before the selection but awaited after it: an await in between would let a wake tick or a boot resume bring an exited worker up before it is barred.

**A barred exited worker's gate is cancelled too.** A crashed worker's `run_gate` outlives its process; one that still holds a gate entry goes through the same cancel-then-sweep as a live one.

**Usage park.** Both the early and the late usage check park the current owner, never a recycled caller.

**Agent Run.** The API key is re-read after the snapshot: it must exist, be active and allowlist the agent. The per-key kill switch cancels run rows, and a run inside its snapshot has none yet.

## Named gaps

- Card policy is not re-evaluated at the late point: it is async, and an owner changing a policy mid-cut is rare.
- A key paused and re-activated inside one snapshot is not noticed.
- A boot resume refused by the bar is still reported as a failed resume (the boot summary and the fleet-resume failure page).
- An event trigger or poll job that targets a long-exited worker session with none of the four sources above is not barred.
- The boot resume set is filled by one line in `index.ts` that no test executes.
- The web kill button does not show `incomplete`.
- If the session list itself cannot be read, the kill fails as a whole (the pause and the count are already set).
- A gate held by an exited worker that was already barred before the kill is not cancelled by it.
- After the late check the spawn reaches `pty.spawn` synchronously, so a later kill sees the row. That a hard stop takes effect on a just-spawned Windows pty (deferred connect) is **unverified**: no hermetic test covers it.
- A killed recycle does not restore the predecessor's usage-limit park; a parked exited row could be resumed by the rate-limit machinery.
- The once-per-tick pause reads in the scheduler, event triggers and pollers are left to their own card. Calls made while already paused are covered by `4bd01bb0`.

## Do not

- Do not add an `await` between the late checks and the row insert or the resume.
- Do not replace the kill count with a pause re-read: a resume would un-kill the spawn.
- Do not read the count after a path's first await.
- Do not select kill-all's exited workers from the unarchived session list alone.
- Do not put an unguarded read, or an await, between the kill and a bar.
- Do not re-queue a drained spawn under the manager id the drain was started with.
- Do not re-queue, or offer replay of, a spawn refused by a kill-all or a card cause.
- Do not make a plain pause refuse an in-place resume, or a recycle whose predecessor was running when the call came in: a refused replacement after the predecessor stopped loses the worker's turn.
- Do not drop a killed recycle's handoff: the manager's notice and the `recycle_failed` event are its only copies.

Test: `packages/daemon/test/spawn-late-halt-recheck.mjs`.

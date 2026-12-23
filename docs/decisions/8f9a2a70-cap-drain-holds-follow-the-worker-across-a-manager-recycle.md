# 8f9a2a70: cap-queue drain holds follow the worker across a manager recycle

`recycleWorker` and `resumeWorkerInPlace` stop a worker and re-claim its slot with no cap-admit, so both hold the cap-queue drain for the window. The hold used to be a count keyed on the manager id read at the start. A manager recycle inside the window reparents the worker (if still live) and the cap queue, so the exit hook drained the successor, which was not suppressed, and a queued spawn landed it at cap+1. The window is about 5 s for a worker recycle and up to about 70 s for the in-place resume.

## Hold model

`capDrainHolds` is a set of hold objects `{managerSessionId, workerSessionId}`. Each swap releases its own object in a `finally`. `isDrainHeld(id)` is true when any hold matches `id`'s cap scope:

- the hold's start manager id counts for the scope (`scopeKeyCounts`: a member, or its `resolveSpawnOwner` is one), the rule in-flight spawn claims already use (`5a6607be`); or
- the held worker row's current `parentSessionId` is in the scope (adopt, self-heal relink, failed-successor recovery).

`maybeDrainCapQueue` and `drainCapQueueOf` both use it, and `drainCapQueueOf` re-checks before each pop. A session that a hold is keyed on also counts as holding cap-scope load, so a halted predecessor that exited with only the mid-swap worker stays paired. After release, the start id, its owner and the worker's parent are drained.

Holds are in memory and die with the process, so a restart cannot leave a stale one.

## Why nothing is transferred on reparent

At least four paths move a worker between managers (recycle and reattempt, failed-successor recovery, adopt, self-heal). Moving a count at each would need every one of them, present and future, to remember it, and each release to find where its count went. A hold read at drain time follows all of them.

## The in-place relink

`reparentLiveWorkers` moves only live or parked rows, so a manager change that runs after the stopped worker exited skips its row, and `resume()` would revive it under a retired manager: uncounted by the real owner (cap+1 even with nothing queued). `resumeWorkerInPlace` therefore relinks the row with no await before `resume()`, and again in its `finally` for the abort paths. `relinkToRecycleOwner` picks the owner in this order:

1. `resolveSpawnOwner(parent)`, when that is live. This covers a completed recycle. A hand re-parent to a live manager stays put.
2. When that is not live, `resolveSpawnOwner` of the hold's start id, when live. This covers a failed successor: the worker moved to a successor while live, exited, and the successor died before ready. `recoverFleetAfterFailedRecycleSuccessor` unlinks it and moves only live rows back, so the parent is a dead session with no link to anyone.
3. Otherwise the parent stays. A halted recycle keeps it.

`recycleWorker` needs no relink: its successor row is already parented to `resolveSpawnOwner` of its start id (`5d392e49`).

## Residual

All left to card `f01af4cb`.

- Spawn admission does not consult holds, so a manual `worker_spawn` inside the window can take the vacating slot and the swap then lands at cap+1. This predates the card.
- A drained spawn popped before the swap began can likewise pass the cap check while it awaits. The hold is re-checked before each pop, not after it.
- Two manager recycles in one window, the second one halted, with the earlier managers exited: no hold matches the live half's scope, so its queue can drain into the vacating slot.

## Do not

- Do not go back to a per-manager-id count, or move holds in the ownership transfer.
- Do not release by manager id; release the exact hold object, in a `finally`.
- Do not add an await between `relinkToRecycleOwner` and `resume()`.
- Do not add a second copy of the scope rule; go through `capacityScopeIds` and `scopeKeyCounts`.

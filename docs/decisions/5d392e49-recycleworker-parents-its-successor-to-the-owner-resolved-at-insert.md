# 5d392e49: `recycleWorker` parents its successor row to the owner resolved at the insert

Sibling of `5a6607be` (see `docs/decisions/5a6607be-spawn-settling-across-a-manager-recycle-is-owned-by-the-successor.md`, not edited here). `recycleWorker` captured `managerSessionId` as a parameter and stamped `parentSessionId: managerSessionId` AFTER up to three awaits (the predecessor exit poll, `verifyRootDeadOrForceKill`, `retireSiblingSessionsForTask`). A manager recycle completing in that window retired the manager, so the fresh worker was inserted under the retired id: invisible to the successor's `worker_list` (exact-parent query) and uncounted in its cap.

## Fix

- `const ownerSessionId = this.resolveSpawnOwner(managerSessionId)` is read synchronously right before `fresh` is built, with no await between it and `insertSession`/the live flip. It reuses 5a6607be's `resolveSpawnOwner` (a halted recycle keeps the caller; a chain walks to the live head).
- The row's parent, the post-insert nudges, and the `recycle_failed` / `recycle_complete` events and discovery-block record are keyed to that owner.
- `recycleWorker` holds no `inFlightSpawnCountByManager` claim (only the task-keyed `inFlightSpawnTaskIds` claim, `c30293ae`, and a drain hold, `8f9a2a70`), so there is no claim accounting to re-key.
- The final drain runs under the original id AND, when different, the owner (a manager recycle reparents the cap queue to the successor).

## Do not

- Do not add an await between `resolveSpawnOwner` and the insert/live flip in `recycleWorker`.
- Do not release the drain hold by manager id: release the exact hold this call took (`8f9a2a70`).
- Do not drop the original-id drain: a halted recycle keeps the predecessor as the owner and the queue stays there.
- Do not use a bare `hasSuccessor` for the owner; `resolveSpawnOwner` uses `isSupersededByRecycle` so a halted recycle is not treated as a handoff.

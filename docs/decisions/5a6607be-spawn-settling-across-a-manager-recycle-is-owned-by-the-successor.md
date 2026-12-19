# 5a6607be: a worker spawn that settles across a manager recycle is owned by the successor

Incident (2026-12-19, Lead gen 586 -> 587): gen 586 called `worker_spawn`, then `recycle_me`. The spawn settled as worker 366d6bd3 AFTER the recycle's `reparentLiveWorkers` had run, so the row was inserted with `parentSessionId` = the retired predecessor. `worker_list` (exact-parent query, `db.listWorkers`) omitted it, and the successor's cap admission and capacity counted one worker too few. Both of the manager's `worker_list` reads came BEFORE its first `worker_status(366d6bd3)` call; that call self-healed the link (`selfHealWorkerLink` relinks a lineage-owned row), which is why `worker_status` later showed the successor. The second capacity read (`live:1`) was the frozen snapshot a `reused:true` cache hit replays (computed at the original settle for the predecessor id), not a second counting query.

## Fix

- `spawnWorker` stamps the row's parent with `resolveSpawnOwner(managerSessionId)`, read synchronously beside `insertSession`/`setProcessState("live")`: it walks forward from the caller WHILE the current session `isSupersededByRecycle`, takes the first session that is not superseded, and uses it if it is live, else the last live node seen on the walk, else the caller (a live-but-superseded middle generation is never an owner; the shared `liveLineageSuccessor` returns the first LIVE session forward and would stamp it, so it is not used). Sound because `recycleManager` links the successor (`insertRecycleSuccessor`) BEFORE `attemptManagerOwnershipTransfer`, in one synchronous block with no await between: a row inserted before the link is live and is reparented by the transfer; a row inserted after reads the link.
- The in-flight spawn claim and the pending op stay keyed to the id that started the spawn. The owner reads (`getWorkerCapacity`, spawn admission, `listPendingSpawns`) are driven by the keys that actually hold claims (the keys of `inFlightSpawnCountByManager` and the RUNNING spawn ops, via `pendingOps.listRunning`): a key counts for caller X when `key === X` (short-circuit: a live superseded predecessor also counts its own claim, harmless because a superseded caller is refused a spawn) or `resolveSpawnOwner(key) === X`, so admission, capacity and the stamp agree by construction. An earlier version walked the whole recycle lineage on every read (each hop parses every event of that session); a measured ~0.5-0.9 s per call at gen 587, on worker_list and spawn-admission hot paths. The cost now scales with in-flight spawns, not chain length.
- A `worker_spawn` cache hit re-reads capacity live for the caller.
- After a spawn the cap-queue clear runs under BOTH the caller and the owner (a recycle reparented the queue to the owner), and the worker's sibling-name set is read from the owner.

## Verification mutants

Each keeps the API and disables one behaviour; the test `worker-spawn-settles-across-recycle.mjs` is BEHAVIOURAL-RED on each (negative-control --mutant): n1 the owner is always the caller; n2 the owner reads count only the caller's own key; n3 a cache hit replays the settle snapshot; n4 an extra whole-lineage `isSupersededByRecycle` walk in the in-flight count (depth check); n5 the old `liveLineageSuccessor` owner (3-generation case); n6 `isSupersededByRecycle` replaced by bare `hasSuccessor` in the owner walk (halted case); n7 cap-queue clear under the caller only; n8 a dead head falls back to the caller instead of the last live node (P0 to P1 to P2, P2 dead).

## Do not

- Do not move the in-flight claim counter or the pending-op owner to the successor in the ownership transfer: a release that fires afterwards would decrement a key it never incremented, and a HALTED recycle (predecessor still the owner) would double-count.
- Do not use a bare `hasSuccessor` here: a halted recycle keeps the predecessor as the live owner, so the row must stay on it. `isSupersededByRecycle` is the predicate.
- Do not walk the whole lineage (or call `isSupersededByRecycle` per generation) in the owner reads: each hop parses all that session's events. Drive them from the claim keys instead; the depth check counts `listEventsForSession` calls through a seam, never wall-clock time.
- Do not use `liveLineageSuccessor` for the owner: with a chain of 3 or more it can return a live-but-superseded middle generation.
- Do not stamp a dead successor: with nothing live forward of the superseded caller, keep the caller.
- Do not add an await between `resolveSpawnOwner` and the insert; the ordering argument above depends on it.
- Do not make `worker_list` self-heal as part of this (out of scope, decided by the manager).

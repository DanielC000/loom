# 683d7f60: a halted manager recycle shares ONE worker cap between predecessor and successor

Builds on [5a6607be](5a6607be-spawn-settling-across-a-manager-recycle-is-owned-by-the-successor.md) (spawn ownership and claim-key counting follow a COMPLETED recycle).

## Defect

`recycleManager` runs `attemptManagerOwnershipTransfer` with "workers" as its FIRST step. A later step (wakes, questions, eventTriggers, pollJobs, webhooks, pendingOwnerMessage, capQueue) or the pending-queue carry can then fail twice and HALT the recycle with the workers already on the successor S while the predecessor P stays un-retired and spawn-capable (a halted P is deliberately NOT `isSupersededByRecycle`). P counted `listWorkers(P)` = 0 and S counted its n, so with cap 4 and 4 workers on S, P could still spawn up to 4 more (8 live). `recycle_reattempt` only moves things forward (and a later forward move or a reclaim can leave either side above the cap).

## Fix

`SessionService.capacityScopeIds(managerId)` returns the ids sharing one cap: the manager plus, while a halt (`recycle_ownership_transfer_failed`, via `currentHaltedSuccessor`) is unresolved, its partner (successor from the predecessor, predecessor from the successor). `spawnWorker` admission, `getWorkerCapacity`, `listPendingSpawns` and the resume paths that read capacity count live workers and in-flight claim keys over that scope. A claim key counts ONCE for the scope (`scopeKeyCounts`: it is a member, or `resolveSpawnOwner(key)` is a member).

- `worker_list` ROWS stay exact-parent: each manager lists only its own workers. A manager sees the partner's load through the `capacity` field (`live`, `inFlight`, `free` are pair-wide while the halt is unresolved), so `capacity.live` can exceed the count of rows listed, and an empty `worker_list` can sit beside a full cap (the tool descriptions say so).
- After `recycle_reattempt` resolves (or a reclaim unlinks the pair) the scope collapses to the single owner.
- **The cap queue drains across the pair.** `maybeDrainCapQueue(id)` drains every scope member, interleaved oldest-queued-entry first, one entry at a time, so a spawn refused and queued under one half fires when a slot frees on the OTHER half (every drain trigger calls this one method). A refused spawn is queued under the id that was refused; without this it stranded until the queue's 30-minute TTL (the daf7dfa1 shape). For a scope of one id the drain is unchanged.
  - **Suppression is scope-wide.** recycleWorker's drain suppression is keyed to one manager, but the cap is shared: if ANY member is suppressed the whole drain is skipped (re-checked every step), or the other half would refill the slot recycleWorker's uncapped insert is about to use (3 live at cap 2). recycleWorker's finally catch-up `maybeDrainCapQueue` covers the whole scope.
  - **Never spawn under an exited manager.** The halted predecessor may be exited (its entries and workers still count). At drain time its queued entries are re-keyed onto a live half (`capQueue.reparent`, the semantics recycle completion applies) and fired owned by that live half; only live members are drained. With no live member everything stays queued. A lone exited manager (scope of one) keeps its legacy behaviour.
  - **A UsageLimitError ends the whole interleaved drain**: the limit is account-wide, so moving on would rate-limit-park the other half too (a parked worker's row stays `process_state` live, so `holdsWorkerLoad` still sees it).

## The halted predecessor may have EXITED

A halted P is not guaranteed live: it can exit while the halt stays unresolved (the halt is event-based), and its workers stay live under it (a workers-step-failed halt, adoption, anything spawned during the halt). So the partner gate is "the other half is live OR still holds load", where load is a live or parked worker row (`Db.holdsWorkerLoad`, two sessions lookups) or a cap-queue entry. A COMPLETED recycle reparents every live/parked worker and the cap queue, so its exited predecessor holds nothing and the scope stays a single id.

## Cost (the crux of 5a6607be's blocking review)

Cheap facts come first: the indexed `recycled_from` link in either direction (`getSuccessor`, the `recycledFrom` row), then the partner's liveness/load, and only then `currentHaltedSuccessor`'s event parse. Reads per scope call: no link 0; completed recycle 0; a halted pair 1; an ordinary settle window (head with a live immediate predecessor) 1; an exited halted predecessor with no load 0; at most 2 structurally (a live middle node whose successor AND predecessor both pass the gate opens both branches). Pinned by seam-counted tests, never wall-clock.

## Do not

- Do not move the in-flight claim or pending-op owner to the partner (5a6607be's Do-not still holds); only the COUNT is shared.
- Do not parse events (`currentHaltedSuccessor`) before the link and liveness/load gates; every worker_list/admission/capacity call runs this.
- Do not count a claim key twice for the scope: the key is a member AND its resolved owner is a member, so two independent predicates summed (one for the key, one for the resolved owner) double count it. (Mutant m3 was exactly that two-predicate sum; an earlier per-member sum could not fail because a halted pair's key never resolves to two members.)
- Do not gate the partner on liveness alone (a halted predecessor can be exited while holding live workers) and do not use "halted predecessor is live by definition" as a premise.
- Do not treat a resolved halt as a pair (`currentHaltedSuccessor`, never bare `hasSuccessor`): the retired predecessor must stop sharing.
- Do not make `worker_list` rows pair-wide, and do not refuse the predecessor's spawns while halted (strands the fleet when the workers step itself failed) or roll the workers step back on halt (the rollback can fail and strands carried reports).
- Do not drain only the id a slot freed on: the pair shares the cap, so the other half's queue must be drained too (oldest first across both, never a double fire).

## Verification

`packages/daemon/test/halted-recycle-shared-worker-cap.mjs`: halted-after-workers, dedupe, workers-step-failed halt, the exited-predecessor repro (C2), cap-queue drains both directions plus FIFO (F1-F3), `recycle_reattempt` completion, and the seam-counted event reads (E). Mutants, each BEHAVIOURAL-RED via `negative-control --mutant`: scope is always the caller only; in-flight claims ignore the partner; a claim counted by two predicates; a resolved pair still shares; the cheap gate dropped; liveness-only partner gate; the drain stays single-id.

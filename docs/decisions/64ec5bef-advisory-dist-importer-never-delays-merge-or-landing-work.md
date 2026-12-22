# 64ec5bef — an advisory dist-importer check never delays merge or landing-check work: it is held out of admission while such work is queued, and preempted when that work needs its slot

## The incident (2026-12-22 ~00:37Z, gate cap 1)

The automatic advisory (`distImporterCheckOnly`, fired by interval-ungated landings) was admitted and held the ONLY slot for 11+ minutes under host load. A Klokk merge (high tier) waited 38 minutes and Loom's own landing check (`landingCheckOnly`) 20 minutes behind it. The advisory never refuses a landing, yet once admitted it blocked real work for its whole run: tier priority orders the queue and never preempts. A manager had to `gate_cancel` it, and a new advisory was already queued.

## Options weighed

- (a) Never admit an advisory while real work is queued. Alone it does NOT fix the incident: the advisory was already running when the merge arrived.
- (b) A queued merge/landing check preempts a running advisory. Cheap: a daemon restart already cancels advisories and re-fires one (`c9a21e8f`), and the advisory has no durable effect.
- (c) A separate lane outside the cap. Rejected: the cap exists to bound host load (an advisory is a full build plus a test run in an isolated worktree); a lane outside it adds exactly that load on the loaded host the incident happened on.

## Decision: (a) + (b) together, in `GateSemaphore`

- **Real work** = any `high`-tier entry (merge/deploy) or any `landingCheckOnly` entry (low tier, but a landing waits on it). Never a plain low-tier worker self-check (it is a worker's own DoD check, not a landing) and never an advisory.
- **Hold (a):** while any real-work entry is queued, `acquire()`'s fast path and `grantNext()` skip advisories. A queued advisory is marked `advisoryDeferred` (snapshot + `gate_queue`) so it reads as waiting by design. Cancelling a queued real-work entry re-runs `grantEligible()` so held advisories are not stranded.
- **Preempt (b):** when a real-work entry queues and the cap is full, ONE running advisory is aborted with reason `preempted by queued <kind> <id8>` (`ADVISORY_PREEMPT_REASON_PREFIX`). The abort is a request: the advisory leaves at its next phase boundary and its own `finally` frees the slot, which `release()` hands to the real work.
- **Settle:** `SessionService.runOneDistImporterCheck` recognises the reason and records the run as `cancelled:true, preempted:true` (event + tombstone `cancelled`), never a failure and without a manager nudge (nothing was lost and the re-run reports a real result). `runDistImporterCheckLoop` folds the landing back at the FRONT of the pending batch so the drain re-queues it at the same sha and modules; it then waits behind the real work. An idle queue runs it as before, so it is never lost and never starved forever by a one-off.
- `gate_queue.restartSafe` is untouched: an advisory (queued, running, or preempted-and-requeued) is still `distImporterCheckOnly` and still excluded from it.

## Refinements after the code review (6f8dbb06)

- **ONE hold predicate.** `advisoryHeld(entry)` (advisory AND real work queued) is used at all three sites: the `acquire` fast path, `grantNext`, and `hasAdmissibleForeignWaiter`. Before this a held advisory still counted as an admissible foreign waiter, so it capped another project's real work at `ceil(cap/2)` beside an idle slot.
- **Preempt only for a waiter that can use the slot.** `preemptForAdmissibleRealWork` aborts one running advisory per queued real-work waiter that passes `worktreeFree && mergeRepoFree && projectSlotFree`, beyond free slots and aborts already in flight. A same-repo merge that is repo-blocked behind a running merge no longer kills the advisory for nothing. It is re-evaluated in every `grantNext`, so a waiter that becomes admissible later still preempts.
- **Fair share is judged without the project's own advisory.** The preempt asks `projectShareHeadroom(..., discountAdvisories)`: a waiter blocked only because its OWN project's running advisory fills that project's `ceil(cap/2)` share must still preempt it (that advisory is what is about to leave). Mutually exclusive waiters count once: one per repo (a merge excludes every same-repo entry), one per worktree, and at most the project's free fair-share slots, so two same-repo merges abort one advisory, not two.
- **A manager's explicit `gate_cancel` after a preempt wins.** If the canceller is recorded when the preempted run settles, it is recorded as `manualCancelAfterPreempt` and is not re-queued.
- **Scope and starvation (stated plainly).** The hold is daemon-global and cross-project: any queued merge, deploy or landing check of ANY project holds back every project's advisory. An advisory can therefore wait indefinitely under steady real work, and repeated preemption is unbounded (each preempt is cheap and loses only that run's progress). Both are accepted: the advisory is advisory, and an idle queue always runs it.
- **Preempt latency.** The abort is observed at phase boundaries. The worktree cut ignores it for up to `DIST_IMPORTER_CHECK_PROVISION_TIMEOUT_MS` (300 s), so a merge can still wait up to about 5 minutes behind an advisory that is mid-cut (the build, run-set scan and the test run all observe the abort promptly). An abort race on the cut was tried and rejected: racing the cut leaves it running unobserved, and an advisory exiting mid-cut would skip the restart pre-empt's derived-path reap of that cut's worktree (`c9a21e8f`); that is not worth a cheaper latency.
- **Restart race.** A preempt that settles while a restart pre-empt is in force rides the restart's refire set. If the refire list was already sealed, the existing "landing not covered" nudge may fire even though the run's paths were already captured (a duplicate nudge, never a lost landing).

## Do not

- Do not preempt anything other than a RUNNING `distImporterCheckOnly` entry. `24642c3d` (no pre-empting a running gate) and `c9a21e8f` still hold for every merge, deploy, worker self-check and landing check.
- Do not settle a preempted advisory as a failure, a mechanism failure or a bare cancel nudge: it is a cancelled-and-requeued record.
- Do not drop a preempted advisory: its landing must go back into the coalescing queue (front of the pending batch) or the check is silently lost.
- Do not widen "real work" to plain low-tier worker self-checks, or the advisory would be starved by routine worker traffic.
- Do not put the advisory outside the cap to "fix" this (option c).
- Do not add `advisoryDeferred` to every `gate_queue` entry: it is present only (as `true`) on a held advisory so every other entry's key set stays unchanged.

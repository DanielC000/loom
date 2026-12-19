# b9cb561b — finishing a claimed but unrecovered Rust recycle hand-back

Extends `bd882a5e-halted-recycle.md` (whose "named gap" this closes). Code: `crates/loom/src/recycle/finish.rs`, `crates/loom/src/recycle/{settle,reattempt}.rs`,
`crates/loom-store/src/{recycle_finish,recycle_guard}.rs`. Reference copy: `packages/daemon/src`; evidence index: `judge/runs/b9cb561b/README.md`.

## The state TS cannot have

`recoverFleetAfterFailedRecycleSuccessor` (sessions/service.ts:18763-18804) is one synchronous turn: unlink + archive (:18772), seven reparents (:18779-18789), cap-queue
(:18791), carry (:18794), `recycle_fleet_recovered` (:18795), the nudge (:18802). It cannot stop between the retirement and the completion marker, and it reads
`pty.isAlive(oldId)` live on every call (:18764), so a dead predecessor gets one `recycle_fleet_unresolved` and nothing is ever finished later.

A Rust claim (`recycle_claim_reclaim`) commits the retirement (link cut, archived, dead, `recycle_successor_retired`) before the hand-back's fallible steps, so a stop, a
crash or a store fault in between leaves a retired successor whose fleet never came back. Before this card three paths stranded it: the boot's halted reconcile skips a cut link
(`recover/halted.rs:98`), the halted watch ends at `SuccessorReady` (`watch.rs:89-91`) so a later death has no watcher, and the live settle's own recovery was never retried while
`settle()` cleared its marker on `SuccessorDied` whatever the recovery did.

## The key

A hand-back is OWED when a `recycle_successor_retired` event (manager = the predecessor, worker = the successor) has none of: a `recycle_fleet_recovered`,
`recycle_fleet_stranded_across_restart` or `recycle_split_lineage_consolidated` naming it (`detail.deadSuccessorId`, manager = the predecessor); a
`recycle_ownership_transfer_resolved` naming it (worker = the predecessor, `detail.successorId`); a `recycle_settle_pending_for` or `halted_recycle_pending_for` marker on the predecessor
naming it (the boot's reconcile owns a marked pair). A predecessor row that no longer exists is not listed. The key is events only: no new column, no marker of its own.

`loom_store::finished_for` (Rust, over one predecessor's events) and `list_unfinished` (SQL, over the whole log) share the completion test (the same kind list, the same naming
rule); the SQL adds three exclusions the Rust function cannot see, because it reads one predecessor's events: a marked pair (the boot's reconcile owns it), a predecessor row
that no longer exists, and a predecessor a later recycle superseded (a session linked to it other than the pair's own successor). A test runs both over every completion shape and
asserts they agree, and another pins each SQL-only exclusion.

**The boot's read** is `Store::recycle_list_unfinished`, one anti-join, not a scan filtered in Rust: the outer set is the `recycle_successor_retired` rows (`idx_orch_events_kind`, a
retirement is filed only by a reclaim, so it is the reclaims ever made, rare), and each row runs its probes: the predecessor's own events by `idx_orch_events_mgr`, the
successor-keyed resolved marker by `idx_orch_events_worker`, two single-row primary-key lookups in `sessions` (the predecessor exists; no marker names the pair) and one pass over
`sessions` for a later successor (no index on `recycled_from`). Cost: O(retirements × (events of that predecessor + sessions)); a test reads `EXPLAIN QUERY PLAN` of the real statement and
asserts it starts from `idx_orch_events_kind` and that its one table scan is that `sessions` probe, never the log.

## The finish

`Recycler::finish_hand_back(predecessor, fresh)` takes the lineage lock (`Lineages::hold`) and then, under it: re-reads the predecessor's events (`finished_for` → `Settled`),
reads the successor's liveness (`alive_now` → `SuccessorLive`, never touched), answers a pair nothing can finish any more (`Obsolete`, below), reads the predecessor's liveness (dead or ARCHIVED → `PredecessorGone`: one `recycle_fleet_unresolved successor-died`, filed by one store job
that files it only when no OPEN `successor-died` alert naming THIS successor stands (open: no later recovered, stranded, consolidated or resolved event names it; never the latest fleet event of the predecessor, which another pair's alert would hide), never a resurrection), and otherwise runs `Settler::reclaim`, which is the existing guarded hand-back:
the claim answers `AlreadyRetired`, `hand_back_finished` is false, and every idempotent step runs again, ending in the propagated `recycle_fleet_recovered` and then the best-effort
died nudge. Nothing of the hand-back is copied.

Triggers, all through that one function:

1. **Boot** (`spawn_boot_finish`, called from `main` with `RecoveryTask::ended()`): after the crash-recovery pass has ended (the fleet is resumed, so the predecessor's liveness is read
   after its resume; the early reconcile's moment always reads it dead), a deduped background finisher per owed pair. No `resume.rs` edit.
2. **`recycle_reattempt`** under its own lineage lock: a caller with no halted successor whose own retired successor is owed finishes it and is answered `Reclaimed`
   (`finish_owed`, one `recycle_unfinished_for(predecessor)` read). A fault there, and a fault of the reattempt's own down-successor reclaim, start a finisher: the claim may
   have committed before the fault, the link is cut, so nothing else would find the pair.
3. **The live settle**: `Fleet::recover` answers whether the hand-back is done; `Settled::HandBackFailed` starts a finisher for the pair. The recovery takes the lineage lock for its whole
   hand-back (it used to take none), so a reattempt or the boot's finisher never runs beside it.

**The background finisher** (`spawn_finisher`): one per (predecessor, successor) (a set; a second trigger starts nothing), tracked in `settles` (a daemon stop waits for it and a
stop ends it between attempts: it never holds a marker, the next boot's key finds the pair), retries at `slow_poll` until the finish answers (`Done`, `Settled`, `Obsolete`, `SuccessorLive`) or the stop, logs the first failure and then one in 20. A dead predecessor
(`PredecessorGone`) is NOT an answer: the finisher keeps polling at the slow poll, with the same log throttle, until the predecessor is live again (then it finishes in-process) or the pair
is resolved; the alert was filed once. The dedupe set is released by a drop guard, so a panic never leaks a pair. The workers scope is not a parameter of any trigger: it belongs to the
pair (next section).

## The workers step: the scope belongs to the PAIR (rulings G1, K2, K5)

A retirement filed before this process booted (`boot_seq`, the event log's highest `seq`, captured once in `main` before the gateway serves, compared with the retirement row's own `seq`: ruling Q4)
was followed by the
crash pass of that boot, which may already have counted the dead successor's workers as failed (exited), so a live-only reparent would strand them on the archived successor. Such a pair
uses the BOOT scope whichever path finishes it (the boot finisher, a recycle's or a reattempt's `finish_owed`, a background finisher, a halted reclaim of an already retired pair): it
reparents EVERY child with the same store call as `recover/late/settle.rs` (`session_reparent_all_children`). A pair retired in this process keeps `session_reparent_live_workers`. The
scope is read in `Settler::hand_fleet_back`, once the claim answers `AlreadyRetired` (a fresh `Claimed` is always live), so no caller can choose it. Like late/settle (the accepted
08c81809 trade-off, "unavoidable"), exited workers land on the predecessor's rail for re-dispatch; resuming them is card `49cbe119`. The completion nudge is honest: it says how many
workers came back live, how many are parked (a parked worker is on the rail by design: it is never counted as exited, never asked to be re-dispatched) and how many exited and need
re-dispatch, and `recycle_fleet_recovered` carries `exitedWorkers` and `parkedWorkers` on the boot scope. A retried hand-back reports what its last run moved.

## Obsolete pairs (rulings G10, K1, K7)

Only a predecessor that is MISSING or SUPERSEDED (a later recycle: a session linked to it other than the pair's own successor) can never finish the pair. An ARCHIVED predecessor is NOT
obsolete: the boot's crash pass archives every manager it recovers (`recover/archive.rs`), and only a successful resume clears it, so the pair waits like a dead predecessor's.
No event closes an obsolete pair (ruling K7 asked for an existing completion kind; none fits without a false alarm): the store's list excludes a superseded or missing-predecessor pair
by state, so it never reaches a finisher after the first boot of the new build, and a finish that meets one answers `Obsolete` and files nothing: no nudge, no alert, no event.
**Reopening is intended (ruling Q2).** The exclusion is state, not an event: when the superseding successor G loses its link (a reclaim of G cuts it), the predecessor owns the fleet again, so
the pair (P, F) it had set aside is owed again and listed again. Nothing is stale about the reopening. The nudge of a reopened finish does not present F's death as fresh news: it names F as
the earlier successor that died before becoming ready and the lost replacement G. G is derived from link-loss state by `loom_store::replacement_of` (ruling S2): the LATEST event after F's
retirement that names another successor, by either way a link is lost. A reclaim files `recycle_successor_retired` (worker G); the halted reconcile's cut of G's link (`recycle_reparent_halted_lineage`, run
from `recover/halted.rs`) files nothing, and when the late retirement of G then fails the only trace in the predecessor's events is G's halt (`recycle_ownership_transfer_failed`: manager G, worker the
predecessor), so both name it, and "the first retirement after F's" is no longer the rule: two reopenings name the latest. A store test lists F again after G's link is cut (by a plain cut and by G's own retirement), and a
rig test finishes F and compares the nudge. The candidates and why each was refused:

| Kind | TS producer | What its consumers do | Verdict |
|---|---|---|---|
| `recycle_fleet_stranded_across_restart` | `stampStranded` (sessions/service.ts:18071) | attention-push (companion/attention-push.ts:257, :592) pushes "settle lost to a daemon restart, no automatic owner exists for its fleet, human intervention needed"; `latestRecycleFleetEvent` reads it | false alarm for a missing or superseded predecessor |
| `recycle_fleet_recovered` | `recoverFleetAfterFailedRecycleSuccessor` (:18795) | attention-push :246/:567 pushes it as a fleet fault; `finished_for` and the recovery test read it as "the fleet came back" | false claim: nothing came back |
| `recycle_fleet_resolved` | the settle's late resolution | attention-push, the case after `recycle_fleet_unresolved` ("resolved late, the successor took over") | false claim |
| `recycle_split_lineage_consolidated` | the both-dead consolidation | attention-push, both of its switches ("human must intervene") | false alarm |
| `recycle_ownership_transfer_resolved` | `recycle_reattempt` | `halted_successor` reads the LATEST halt-family event of the predecessor: filing one for a superseded pair would hide a genuine halt of the later successor | corrupts the halt read |

## A recycle over an owed hand-back (rulings G4, K3)

`recycle_manager` takes the predecessor's lineage lock, finishes what is owed first (`finish_owed`) and refuses only while a pair whose finish FAULTED is still owed, naming it: a
second successor is never started over a fleet half moved onto the retired one. A pair whose successor is alive, whose predecessor is dead, or that another path finished never blocks,
and is never logged or answered as finished. A pair that keeps faulting refuses at most three recycles in a row per EPISODE (rulings Q12, S1, S6). The boundary of an episode is the durable PROCEED-PAST-BOUND marker and nothing else: a `recycle_self_recycle_blocked` event
with `detail { owedSuccessorId, proceeded: true }`, written only once the recycle is certain to proceed (every faulting pair is past its bound and its alert stands) and before it proceeds. The stranded alert
cannot be the boundary: it is filed once per pair and stands while it is open, so episodes after the first never wrote a new one and the third episode's first recycle proceeded with no refusal. Only the refusals
filed after the pair's latest marker count, so a pair a lost successor reopened gets a fresh three each time. No new kind (K7): the marker reuses `recycle_self_recycle_blocked`; its consumers key on
`detail.blockedSuccessorId` (TS `notifyPredecessorOfBlockedSelfRecycle`, service.ts:19915-19935; the store's `recycle_guard` reads at :39 and :151), which neither refusals nor the marker carry, and the web, webhooks,
attention-push and `GET /api/events?kinds=` read the kind by name only (registered in `loom-contract` `event_kinds.rs`). If the marker cannot be written the recycle refuses and says so. **Case 1 (S6):** an alert
filed while ANOTHER pair refuses is no boundary, and that recycle did not proceed, so no marker is written for either pair: the first pair's count stands. **Case 2:** the marker is written, then the guard
or the start fails before a successor is linked; the count resets, by design: the recycle proceeded (a refusal count is for refusals), the next recycle is refused from refusal 1 again, and nothing is stuck. Each refusal is a durable `recycle_self_recycle_blocked` event whose `detail.owedSuccessorId` names the pair (no kind of its own exists, and the TS consumer of that
kind keys on `blockedSuccessorId`, so the two never collide); the event carries no `workerSessionId` (ruling Q13: the kind's worker field is the session that was refused, and the count reads only the
predecessor's events). `recycle/owed.rs` is the one place:
- A refusal is worded "refusal N of 3" only once its event is appended; if the append fails the text says the refusal could not be counted (Q1b).
- The recycle after the bound proceeds only once the `recycle_fleet_unresolved` (`reason: "hand-back-stranded"`) alert naming the stranded pair is durable, or one already stands for it (at most one open
  alert per pair, Q1c); if the alert cannot be filed the recycle is refused and says so (Q1a).
- Each faulting pair is counted on its own: `finish_owed` tries every owed pair and returns every fault, so a second faulting pair is never hidden behind the first (Q1d).
- A state or a count that cannot be read still reaches the alert (Q11): the alert (`stateReadable: false`; `deadSuccessorId` only when the pair is known, never `null`: every consumer
  that reads it (attention-push `consolidatedLineageKey`, the lineage reads, `crash-orphaned-workers.ts:162,:174`) compares it with a string, and an alert that names no pair is true of a state that could not be read; ruling S4) is filed and the recycle proceeds; only when that append also fails does it refuse,
  and the text says both the state and the alert are unwritable.

A reattempt in which one pair finishes and another faults answers a refusal that names BOTH (the finished pair as reclaimed, the faulting pair as retried in the background), never a bare store fault
(ruling S3); `finish_owed` returns the finished answer beside the faults. The shape is the refusal (an MCP error) whose text names both pairs: a Rust-only shape, since TS has no owed pairs and
so no partial pass (ruled: keep the refusal rather than a success that carries a fault).

`finish_owed` answers `Reclaimed` for the first finished pair, and the reattempt's own settled refusal for a pair another path finished. A pair whose predecessor is gone also answers `Reclaimed`
(`next_answer`): checked against TS, `reattemptManagerOwnershipTransfer` calls `recoverFleetAfterFailedRecycleSuccessor` (a void call that returns early for a dead predecessor) and answers
`reclaimed` unconditionally (service.ts:20025-20026), and `down_successor` makes the same mapping, so it is parity.

## The settle marker and the crash window

`claim_reclaim` clears `recycle_settle_pending_for` of exactly this (predecessor, successor) in the SAME transaction that retires the successor, and `settle()` no longer clears it
after a failed hand-back (`Settled::HandBackFailed`). The live settle's recovery now takes the guarded claim too (it used to retire through `unlink_and_archive_dead_successor`,
three separate jobs). Consequences: the retirement committed ⇒ marker gone AND the retired key exists ⇒ the finisher owns the pair; the retirement did not commit ⇒ the marker is still
set ⇒ the boot's settle reconcile re-runs its `finalize_recovery` over a lineage that is genuinely not yet retired. The boot's key excludes a marked pair, so the two never both act.
A claim for a successor with no row retires nothing and does NOT clear the marker (ruling G6): the boot's settle reconcile keeps that lineage, and "the retirement committed ⇒ the retired key
exists" holds only for a claim that actually retired a row. The other clears of this marker (a halt, the boot's late settle phase, a hard-deleted predecessor) are unchanged.

## Deviations from TS (none is silent)

- D1. A finish exists at all: boot, reattempt and a background finisher. TS's hand-back is one turn, so it has no unfinished state (service.ts:18763-18804).
- D2. The boot's finish runs after the crash-recovery pass and is keyed on events, not markers; TS's boot reconciles only marker-keyed lineages (`reconcileHaltedRecycleSuccessorsEarly`,
  halted-recycle-reconcile.ts:45; `reconcileStrandedRecycleSettlesEarly`).
- D3. `recycle_reattempt` from a predecessor with no halted successor answers `Reclaimed` for its own retired-but-unrecovered successor; TS answers "you are not a halted recycle
  predecessor" (mcp/orchestration.ts:6261, service.ts:19992-20025).
- D4. A dead predecessor's owed pair files `successor-died` once, deduped by the open alert; TS files it on every call that finds the predecessor dead (service.ts:18764-18770).
- D5. A hand-back that fails after the claim is retried in the background; in TS an exception in the hand-back ends the call.
- D6. The live settle's recovery is retried through a finisher and takes the guarded claim; TS runs it once, unguarded, without a lock.
- D7. The boot's hand-back moves every child, exited ones included (TS has no boot hand-back; this is the late/settle shape, 08c81809).
- D8. A finisher waits for a dead (or archived) predecessor instead of ending; an obsolete pair is closed by state, with no event (ruling K7: no existing kind fits); `recycle_manager` finishes
  what is owed, refuses at most three times over a pair whose finish faults and then proceeds with an alert. None exists in TS.
- D9. The boot nudge text (live, parked and exited counted separately, the exited ones named as needing re-dispatch) and `recycle_fleet_recovered`'s `exitedWorkers` / `parkedWorkers` exist only
  on the boot scope; `reparentedWorkers` there counts every child moved (TS: live workers only).
- D10. `recycle_manager`'s refusal text over a faulting owed pair ("the hand-back of your dead successor X is not finished ... (refusal n of 3)"), its durable refusal events
  (`recycle_self_recycle_blocked` with `detail.owedSuccessorId`), the `hand-back-stranded` alert (`stateReadable` in its detail) and the reopened-pair nudge text; TS has no owed pair to refuse over.
  Owed for the attention-push port: attention-push (companion/attention-push.ts:570-579) renders the `hand-back-stranded` reason of `recycle_fleet_unresolved`; the Rust port of it must render that reason too.
- D11. The boot scope is decided by the log's order, never the wall clock (ruling Q4): `boot_seq` is the event log's highest `seq` at boot and a retirement row with `seq <= boot_seq` is a pre-boot pair. A
  wall-clock `ts` comparison would misplace a retirement when the clock steps backwards or forwards across a boot (an NTP step, a restored backup, a manual change); `seq` is never reused and only grows.
  A test plants a pre-boot retirement stamped after the boot instant.
- D12. Every read of a predecessor's events whose order decides an episode, an open alert, a latest halt or a replacement is in the log's order (`ORDER BY seq, rowid`: `event_reads::for_session`); TS
  `listEventsForSession` is `ORDER BY ts, rowid` (db.ts:9881). The same clock-step hazard as D11. The migration backfills `seq = rowid` for older rows (migrate/additive.rs), so only a row a test inserted by hand without a `seq` lacks one; it sorts first, in rowid
  order (rulings S5, T4). The store's owed-pair list (`UNFINISHED`) is ordered the same way, `r.seq, r.rowid` (ruling T5).
- D13. The boot's wait on the recovery pass is `Recycler::recovery_ended`, tested by one poll (pending while the pass runs, ready after, "stop" when the daemon stops first). The boot finish's body is
  `Recycler::boot_finish(recovered, owed)`, a future of its own whose list of owed pairs is a parameter: a test polls it once under a pass that has not ended and asserts the list was never polled, so a
  call site that drops the wait fails deterministically (ruling T1). The wiring of `spawn_boot_finish` into it and of `main.rs` (`recovery.map(RecoveryTask::ended)`) is a named gap: no crate test boots
  `main`, and the end-to-end test is a best-effort consequence check.
- D14. Every pair's proceed marker is written in one transaction (`Store::event_append_all`), so a marker that fails for one pair never leaves another pair's episode ended by a recycle that refused (ruling T2).
  `replacement_of`'s retirement arm requires the predecessor's own retirement, like its halt arm (ruling T3).

## Verdicts

KEEP: e07b1b1a (never resurrect a dead predecessor), fcf8a0f8 (a stopping predecessor is a valid destination), 1e5dd7c4. UPDATE: 08c81809 (a marker is cleared only once the step it stands for is
durable: the claim clears it in the retiring transaction), both Do-nots reconciled: (1) "do not run the reparent after the crash pass": the boot finish does run it after, with the late/settle all-children step and an honest nudge, because
the resume that tells the branches apart needs the session service; (2) "do not clear the marker before every step that can throw succeeded": the claim clears it in the retiring
transaction, the ownership moves to the finisher and the retired key, and a failed hand-back is not a terminal outcome (`settle()` no longer clears it).
OBSOLETE: none.

## Not covered (named)

- A crash between `recycle_fleet_recovered` and the died nudge loses the nudge (the recovery is the completion marker; the nudge is best effort in TS too).
- A predecessor that stays dead or archived keeps its owed pair listed on every boot and keeps one finisher polling for it; the alert is filed once, nothing else happens.
- A pair retired before this build existed and never completed, whose predecessor was later superseded, is no longer listed and so is never reported: the state closes it silently.
- The superseded-exclusion probe scans `sessions` once per retirement row (no index on `recycled_from`); the retirement rows are the reclaims ever made, so the pass stays small.
- A retried hand-back's nudge and `reparentedWorkers` count only what its last run moved; workers moved by an earlier faulted run are not re-counted.
- The died-alert dedupe closes the await window between the finisher's check and the reclaim's own liveness read (one store job), but no test forces a death inside that window.
- The boot's wait for `RecoveryTask::ended()` is not asserted by a negative test (a fixed wait would prove nothing); the mutant that drops the wait is not claimed killed.
- The exited-worker count is not carried across a Boot-scope retry, so a retry after a later-step fault nudges "no workers were moved" (follow-up card `00f196c2`).
- Reopening has no mutant: it is the absence of a permanent exclusion, so the store test (`a_pair_is_listed_again_...`) pins it and no one-line change of the code under test reverses it. The dropped
  `workerSessionId` of the refusal event (Q13) is pinned by no test.
- The boot-instant comparison is never exercised across a real restart: tests set `boot_seq` explicitly.
- Windows is covered by the cargo request of this card, not by a local run.

## Do not

- Do not clear the settle marker in a statement of its own, before or after the claim's retirement: the pair would be unowned (marker gone, no retired key) or owned twice.
- Do not run the finish without the lineage lock, or read the key before holding it.
- Do not finish a pair whose successor is alive, or whose predecessor is dead (a dead predecessor is reported once, never resurrected, and its finisher waits rather than ends).
- Do not reparent only the live workers for a pair retired before the boot, whichever path finishes it, and do not claim "your workers are back on you" when none are live or count a parked worker as exited.
- Do not treat an ARCHIVED predecessor as obsolete: the crash pass archives every manager it recovers.
- Do not register an event kind for the finish or add an unregistered kind to the log: `GET /api/events?kinds=` rejects it (loom-contract `event_kinds.rs`).
- Do not block a recycle forever over a faulting pair, and do not block it over a pair whose successor is alive.
- Do not word a refusal as "refusal N of 3" before its event is appended, and do not proceed past the bound before the alert is durable or already stands.
- Do not bound an episode of refusals by the stranded alert (it is filed once and stands), and do not write the proceed marker for a recycle that refused for another pair; proceed only once the marker is durable.
- Do not read a predecessor's events ordered by wall-clock `ts` for an episode, an open alert or a replacement: use the log's order. Do not derive a replacement from the retirement event alone.
- Do not decide the boot worker scope by comparing wall-clock timestamps: use the log's order (`boot_seq`).
- Do not dedupe the died alert against an alert of another reason, or in a read apart from its write.
- Do not clear the settle marker for a claim that retired no row.
- Do not copy the hand-back's steps into the finisher: `Settler::reclaim` is the one implementation.
- Do not list owed pairs by loading every event and filtering in Rust.

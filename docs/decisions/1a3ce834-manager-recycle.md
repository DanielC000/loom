# 1a3ce834 — the Rust manager recycle (`recycle_me`)

Port of TS `SessionService.recycleManager` (`sessions/service.ts:19530-19903`) and `settleRecycleHandoff`. Code: `crates/loom/src/recycle.rs` and its
`recycle/{transfer,carry,continuation,settle}`, `crates/loom/src/resume/recycle.rs`, the `recycle_me` tool in `crates/loom-mcp`.
The step-by-step map and the evidence index are `judge/runs/1a3ce834/README.md`.

## What a recycle does

1. Start a linked successor (`session_insert_recycle_successor`: the link and the settle marker in one transaction).
2. Move what the predecessor owns onto it: eight steps, the failed ones retried once.
3. Carry the predecessor's pending queue (skipped while `workers` failed).
4. File `recycle_complete`, always naming the failed steps.
5. Complete: the settle task stops the predecessor once the successor is ready, or hands the fleet back when the successor dies first.
   Incomplete: HALT. Both managers stay live, the predecessor is never stopped, the settle marker is cleared (no settle will run), and
   `recycle_ownership_transfer_failed` is filed under the successor with `workerSessionId` = the predecessor (the boot's halted reconcile keys on it).
   The tool answers `{newManagerSessionId, gen, halted: true, failedSteps}`.

## Verdicts

KEEP: f1969787 (retry only the failed steps; the flush is never re-run; no carry while `workers` failed; the predecessor is never retired on a halt),
08c81809 (the marker is stamped with the link and cleared on every terminal outcome), 4be56c33 (unlink only in the failed-spawn path), 08320d02 (the
failure is filed under the predecessor), 1e5dd7c4 (the settle is never gated on the successor's stop latch), db4b778c, e07b1b1a, 92c20eb9, 4d9f7471,
1c47454b, af995d1d, f907c8c4, 248abf9b, acd3c688 (grants are carried from the old row, never re-resolved), 4b2e0146, b3635c3b (the handoff goes through
`neutralise_relayed`, the `[loom:continuation]` prefix stays live).

UPDATE (deliberate): 8d4b4433 (harness re-resolve): only claude exists in the plan's matrix, so the successor takes the fresh resolution's harness. There is no
`old.harness` branch: a recycle whose agent is gone is refused with `agent not found` before any state changes, where TS recycles with a bare config. The
refusal is fail-safe and unreachable today (an agent delete cascades or refuses while sessions are live).
UPDATE: the anti-double-recycle check also runs before the project and agent reads (TS order); the halt's marker clear is best effort; a store failure is
wrapped as `the recycle could not be recorded: …`; `halted: true` comes from the recycle's own result, not from re-reading the halt event; a parked worker
rides the recycle (e6277d9c); a stale record with no flushed counterpart stays unresolved (TS ~19505-19508); the hand-back carries the whole queue directly.

UPDATE (fix round 2): a flushed durable entry that still has no record after the one re-read is re-armed on the predecessor AND reported failed, so the
recycle HALTS (ruling B). TS re-arms only a record whose re-mint threw and re-mints nothing for an entry without a record, so this halt is new. It is the
safe side: no record means nothing would ever resolve the entry on the successor, and the predecessor stays live to deliver it. The entry is matched to its
record by `logical_id` (the chain root); the producer that makes that key real is card 8d661ee4.
UPDATE (fix round 2): the live settle closes an alert with the GENERAL match (`loom_store::open_unresolved_fleet_alert`: any reason, halted ones too; TS
`openUnresolvedRecycleFleetAlert`, decision db4b778c), the one copy, also used by the halted boot reconcile. The narrow `latest_matching_unresolved_settle_event`
stays only where TS uses its narrow match. A re-mint appends nothing when the old record is already resolved (TS checks only through `resolveQueuedMessage`,
after the mint), and reports it as not carried. Deviation: such an `Ok(None)` re-mint still re-arms the held entry onto the predecessor and HALTS the recycle,
where TS completes (it mints, then `resolveQueuedMessage` no-ops). Latent: no production `.on_deliver(` producer exists. Owned by card 8d661ee4 item 5b. A durable read that fails on the hand-back carries nothing and files no recovered event and no nudge, as TS's
read throws there; the reparents before it have run and the settle still clears the marker.

OBSOLETE: none.

## Not here (named gaps)

- Card bd882a5e (the halt's extras): the halt nudges to both managers (`service.ts:19857-19890`), `watchHaltedRecycleSuccessor` (`:18634`, armed at
  `:19854`), `recycle_reattempt` (dfc3b014), the halted successor's ready-wait and unresolved alert, and 8d8a3647's refusal of a recycle by a halted
  successor (`:19554-19624`). Until it lands a halted lineage is reconciled only by the boot.
- Card 8d661ee4: delivery of the durable nudge rows this card writes (`recycle-failed`).
- 622f3886: the successor's exit path (`reconcileNeverStartedRecycleSuccessor`). When it is ported, "exited visible" and "recycle_failed filed" must be
  one transaction.
- The project-memory digest on the successor's prompt and its pool stamp (TS `service.ts:19725-19727`, :19738; the recall is matched against the raw
  handoff). Card 700606f3 landed the recall for a fresh start (`finish_startup_prompt`); the recycle uses `startup_prompt_for`, which composes
  without it. Wiring it also needs the recall read inside the launch's rollback window and the stamp on the new row, so it is left as a named gap
  (card 4f855270).
- The deploy-staleness note on the successor's prompt (empty, as on a fresh start).
- The recycler's own private `CapQueue` (`main.rs`): the `capQueue` transfer step and the hand-back's reparent are no-ops on it today, and the hand-back omits
  TS `maybeDrainCapQueue(oldId)` (~18792). Card b88639b7 shares one cap queue and adds the drain.
- Delivery of a flushed durable entry's own marker is the session layer's: no production producer queues one yet, so the re-arm of a failed re-mint, the
  late-record re-read and the hand-off resolve are pinned over a fake mailbox. Card 8d661ee4 owns the producer obligations: the `logical_id` key of a durable
  entry, the re-arm of a record that has no flushed entry (a record-only one is left unresolved today), the forward half of TS `enqueueDurableMessage` (the
  carry writes the record only), and the record and the enqueue as one atomic step. Item 5b of that card: an already-resolved record whose re-mint is
  skipped must not re-arm the held entry nor halt the recycle (TS completes); today it does both, and the re-armed copy could deliver twice.

## Do not

- Do not stop the predecessor on a halt, and do not leave the settle marker set: nothing would ever clear it.
- Do not re-run `flush_pending` once it succeeded: a second flush drains an empty queue and hides a lost carry.
- Do not fail a halted recycle closed (an `{error}` answer): the successor is already live and owns part of the fleet.

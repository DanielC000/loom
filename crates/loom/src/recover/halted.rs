//! The early, DB-only half of the boot recovery of a HALTED manager recycle whose successor cannot be resumed across the restart. TS:
//! `reconcileHaltedRecycleSuccessorsEarly` (sessions/halted-recycle-reconcile.ts:45). The later phase that completes each lineage (banner, archive,
//! completion event, marker clear) is `late::halted` (card e004f55a), so a marker survives this phase (decision 54434e27). The clears are a hard-deleted
//! predecessor's marker and a STALE marker; each reparent stamps `halted_recycle_pending_for` for the late phase.

use std::collections::HashSet;
use std::sync::Arc;

use loom_store::{open_unresolved_fleet_alert, PendingLineage, Store, StoreError};

use super::{short, Moved, Pair};
use crate::resume::{durably_resumable, Probes};

const HALT: &str = "recycle_ownership_transfer_failed";

#[derive(Debug, Default, PartialEq, Eq)]
pub struct HaltedEarly {
    /// The successor is not durably resumable: reparented back onto a resumable predecessor.
    pub recovered: Vec<Moved>,
    /// A durably resumable successor with a still-open unresolved alert (decision d9512de7): never resolved from this DB-only check.
    pub pending_resolution: Vec<Pair>,
    /// Both sides unresumable: reparented onto the predecessor as bookkeeping only, never served (decision a4c5f234).
    pub consolidated: Vec<Moved>,
}

/// A marker is STALE once its predecessor has moved on: it has a current successor, or its latest halt event names a different successor
/// (decision 54434e27). `has_successor` alone misses the second shape, a newer successor already unlinked again.
async fn marker_is_stale(store: &Store, pending: &PendingLineage) -> Result<bool, StoreError> {
    if store.session_has_successor(pending.predecessor_id.clone()).await? {
        return Ok(true);
    }
    let events = store.events_for_session(pending.predecessor_id.clone()).await?;
    let latest_halt =
        events.iter().rev().find(|e| e.kind == HALT && e.worker_session_id.as_deref() == Some(pending.predecessor_id.as_str()));
    Ok(latest_halt.is_some_and(|e| e.manager_session_id != pending.fresh_id))
}

/// Two passes, as in TS: the durable markers of a prior boot's reparent first (that lineage can no longer be found by its events, its link is
/// already cut), then every predecessor whose permanent halt event still has a current halted successor. A failing row is logged and left for the
/// next boot; only a read of the shared lists fails the call.
pub async fn reconcile_halted_recycle_early(store: &Store, probes: &Arc<dyn Probes>) -> Result<HaltedEarly, StoreError> {
    let mut out = HaltedEarly::default();
    let mut handled = HashSet::new();
    for pending in store.recycle_list_halted_pending().await? {
        if let Err(e) = marker_row(store, probes, &pending, &mut handled, &mut out).await {
            tracing::error!(
                "[halted-recycle-reconcile] early pass (pending marker) failed for predecessor {}: {e}",
                short(&pending.predecessor_id)
            );
        }
    }
    for predecessor_id in store.events_worker_ids_with_kind(vec![HALT.to_owned()]).await? {
        if handled.contains(&predecessor_id) {
            continue;
        }
        if let Err(e) = event_row(store, probes, &predecessor_id, &mut out).await {
            tracing::error!("[halted-recycle-reconcile] early pass failed for predecessor {}: {e}", short(&predecessor_id));
        }
    }
    Ok(out)
}

async fn marker_row(
    store: &Store,
    probes: &Arc<dyn Probes>,
    pending: &PendingLineage,
    handled: &mut HashSet<String>,
    out: &mut HaltedEarly,
) -> Result<(), StoreError> {
    let (predecessor_id, fresh_id) = (pending.predecessor_id.clone(), pending.fresh_id.clone());
    let Some(predecessor) = store.session_get(predecessor_id.clone()).await? else {
        store.recycle_clear_halted_pending(predecessor_id).await?; // hard-deleted: nothing to reconcile
        return Ok(());
    };
    // A stale marker is cleared WITHOUT acting and is not added to `handled`, so the event pass reconciles the predecessor's real current lineage.
    if marker_is_stale(store, pending).await? {
        tracing::error!(
            "[halted-recycle-reconcile] stale halted-recycle-pending marker for predecessor {} (named successor {}) — the predecessor has since moved on; clearing without acting",
            short(&predecessor_id),
            short(&fresh_id)
        );
        store.recycle_clear_halted_pending(predecessor_id).await?;
        return Ok(());
    }
    handled.insert(predecessor_id.clone());
    let moved = store.recycle_reparent_halted_lineage(fresh_id.clone(), predecessor_id.clone()).await?;
    let entry = Moved { predecessor_id, fresh_id, reparented_workers: moved.children.len() };
    if durably_resumable(probes, &predecessor).await {
        out.recovered.push(entry);
    } else {
        out.consolidated.push(entry);
    }
    Ok(())
}

async fn event_row(store: &Store, probes: &Arc<dyn Probes>, predecessor_id: &str, out: &mut HaltedEarly) -> Result<(), StoreError> {
    // Already resolved (a prior boot or the live watch reclaimed it): `has_successor` flips false the moment that happens.
    if !store.session_has_successor(predecessor_id.to_owned()).await? {
        return Ok(());
    }
    let Some(predecessor) = store.session_get(predecessor_id.to_owned()).await? else { return Ok(()) };
    // The halt event is permanent, so a cleanly re-recycled lineage still lists here: only the EXACT successor the latest halt named counts
    // (decision 386e4eb5); any other is an ordinary recycle, left to the settle reconcile.
    let Some(fresh) = store.session_halted_successor(predecessor_id.to_owned()).await? else { return Ok(()) };
    if durably_resumable(probes, &fresh).await {
        // @decision d9512de7 — recorded only when an unresolved alert is still genuinely open for the pair.
        let events = store.events_for_session(predecessor_id.to_owned()).await?;
        if open_unresolved_fleet_alert(&events, &fresh.id).is_some() {
            out.pending_resolution.push(Pair { predecessor_id: predecessor_id.to_owned(), fresh_id: fresh.id });
        }
        return Ok(());
    }
    // @decision 08c81809 — NEVER RESURRECT: both sides dead still consolidates (bookkeeping, not serving) rather than leave ownership split.
    let moved = store.recycle_reparent_halted_lineage(fresh.id.clone(), predecessor_id.to_owned()).await?;
    let entry = Moved { predecessor_id: predecessor_id.to_owned(), fresh_id: fresh.id, reparented_workers: moved.children.len() };
    if durably_resumable(probes, &predecessor).await {
        out.recovered.push(entry);
    } else {
        out.consolidated.push(entry);
    }
    Ok(())
}

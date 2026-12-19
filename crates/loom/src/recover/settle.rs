//! The early, DB-only half of the boot recovery of a manager or platform recycle whose settle was lost to a restart mid-window. TS:
//! `reconcileStrandedRecycleSettlesEarly` (sessions/recycle-settle-reconcile.ts:88). It only decides and writes rows: the later phase that archives the
//! dead successor, resumes the predecessor and clears the marker is `late::settle` (card e004f55a), so a marker survives this phase (decision 08c81809); the only
//! clear is a hard-deleted predecessor's.

use std::sync::Arc;

use loom_contract::maybe::Maybe;
use loom_store::{Lineage, PendingLineage, Store, StoreError};

use super::{short, Moved, Pair};
use crate::resume::{durably_resumable, Probes};

/// The predecessor cannot be resumed, so the successor's lineage is left untouched (NEVER RESURRECT).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stranded {
    pub predecessor_id: String,
    pub fresh_id: String,
    /// The successor DID durably reach ready but is no longer linked: a prior boot already retired it in favour of this predecessor (card 59bfc939).
    pub successor_reached_ready_but_unlinked: bool,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct SettleEarly {
    /// The successor never reached ready and the predecessor is resumable: already unlinked and everything reparented onto the predecessor.
    pub recovered: Vec<Moved>,
    /// The successor reached ready and is still linked: provisionally the owner, lineage untouched.
    pub deferred: Vec<Pair>,
    pub stranded: Vec<Stranded>,
}

/// Reads the pending markers once and sorts each lineage into a bucket. A row that fails is logged and left for the next boot: one bad row never
/// aborts the boot. Only the read of the marker list itself fails the call.
pub async fn reconcile_recycle_settles_early(store: &Store, probes: &Arc<dyn Probes>) -> Result<SettleEarly, StoreError> {
    let mut out = SettleEarly::default();
    for pending in store.recycle_list_settle_pending().await? {
        if let Err(e) = reconcile_one(store, probes, &pending, &mut out).await {
            tracing::error!("[recycle-settle-reconcile] early pass failed for predecessor {}: {e}", short(&pending.predecessor_id));
        }
    }
    Ok(out)
}

/// A row is pushed into `out` only after every write of its branch succeeded, so a throw leaves it in no bucket and its marker set.
async fn reconcile_one(store: &Store, probes: &Arc<dyn Probes>, pending: &PendingLineage, out: &mut SettleEarly) -> Result<(), StoreError> {
    let (predecessor_id, fresh_id) = (pending.predecessor_id.clone(), pending.fresh_id.clone());
    let Some(predecessor) = store.session_get(predecessor_id.clone()).await? else {
        store.recycle_clear_settle_pending(predecessor_id).await?; // hard-deleted: nothing to reconcile
        return Ok(());
    };
    let fresh = store.session_get(fresh_id.clone()).await?;
    let ready = fresh.as_ref().is_some_and(|f| f.reached_ready_at.as_deref().is_some_and(|at| !at.is_empty()));
    let linked = fresh.as_ref().is_some_and(|f| f.recycled_from.as_deref() == Some(predecessor_id.as_str()));
    // @decision 08c81809 — `deferred` needs the successor still LINKED, not `reachedReadyAt` alone: a row a prior boot already unlinked must never
    // re-qualify.
    if ready && linked {
        out.deferred.push(Pair { predecessor_id, fresh_id });
        return Ok(());
    }
    if !durably_resumable(probes, &predecessor).await {
        out.stranded.push(Stranded { predecessor_id, fresh_id, successor_reached_ready_but_unlinked: ready });
        return Ok(());
    }
    if linked {
        store.session_set_lineage(fresh_id.clone(), Lineage { recycled_from: Maybe::Null, ..Lineage::default() }).await?;
    }
    let children = store.session_reparent_all_children(fresh_id.clone(), predecessor_id.clone()).await?;
    store.recycle_reparent_wakes(fresh_id.clone(), predecessor_id.clone()).await?;
    store.recycle_reparent_questions(fresh_id.clone(), predecessor_id.clone()).await?;
    store.recycle_reparent_event_trigger_targets(fresh_id.clone(), predecessor_id.clone()).await?;
    store.recycle_reparent_poll_job_targets(fresh_id.clone(), predecessor_id.clone()).await?;
    store.recycle_reparent_webhook_targets(fresh_id.clone(), predecessor_id.clone()).await?;
    out.recovered.push(Moved { predecessor_id, fresh_id, reparented_workers: children.len() });
    Ok(())
}

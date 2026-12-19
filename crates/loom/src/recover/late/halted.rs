//! TS `finishReconcilingHaltedRecycleSuccessors` (sessions/service.ts:19052): finishes the lineages `recover::halted` sorted. A row whose finish throws is
//! logged and its marker stays set for the next boot (decision 54434e27).

use loom_session::short;
use loom_store::StoreError;
use serde_json::{json, Value};

use super::shared::{carry_pending, completed, event, unlink_and_archive_dead_successor};
use super::{Cx, Finished, LateResumer};
use crate::nudge::{Nudge, NudgeKind, Nudges};
use crate::recover::awaiting::derive_awaiting_review;
use crate::recover::execute::state_json;
use crate::recover::{HaltedEarly, Moved};

/// @decision 4775165f — caps the per-worker list of `recycle_split_lineage_consolidated`, so a very large fleet cannot grow that event without bound;
/// `workersTruncated` says so.
const CONSOLIDATED_WORKER_DETAIL_MAX: usize = 20;

pub(super) async fn finish<R: LateResumer, N: Nudges>(cx: &Cx<'_, R, N>, early: HaltedEarly, fin: &mut Finished) {
    for moved in early.recovered {
        if cx.cancel.is_cancelled() {
            return;
        }
        if let Err(e) = recovered(cx, &moved, fin).await {
            tracing::error!("[halted-recycle-reconcile] later pass failed for predecessor {}: {e}", short(&moved.predecessor_id));
        }
    }
    for moved in early.consolidated {
        if cx.cancel.is_cancelled() {
            return;
        }
        if let Err(e) = consolidated(cx, &moved, fin).await {
            tracing::error!("[halted-recycle-reconcile] consolidated pass failed for predecessor {}: {e}", short(&moved.predecessor_id));
        }
    }
    // @decision d9512de7 — NOT PORTED: the observer that files `recycle_fleet_resolved` once the successor reaches ready needs the live ready latch and
    // the resume-time re-arm hook (49107314). The alert stays open, the safe state; each pair is only named here.
    fin.halted.pending_resolution = early.pending_resolution.into_iter().map(|pair| pair.fresh_id).collect();
    if !fin.halted.consolidated.is_empty() {
        tracing::info!(
            "[boot] halted-recycle reconcile: {} both-dead lineage(s) consolidated onto their predecessor (check [loom:orphaned-fleet] banners)",
            fin.halted.consolidated.len()
        );
    }
    if !fin.halted.pending_resolution.is_empty() {
        tracing::info!(
            "[boot] halted-recycle reconcile: {} durably-resumable successor(s) with an open unresolved alert left open (the ready observer is not ported)",
            fin.halted.pending_resolution.len()
        );
    }
}

/// The predecessor is resumable: the dead successor is archived and the predecessor told. The completion event and the marker clear wait for a nudge
/// that is TAKEN OVER, queued live or recorded durably (decision 0d4effab, updated in card 8d661ee4); a nudge that is neither leaves the marker set
/// and the event unfiled, for a later boot.
async fn recovered<R: LateResumer, N: Nudges>(cx: &Cx<'_, R, N>, moved: &Moved, fin: &mut Finished) -> Result<(), StoreError> {
    let (predecessor_id, fresh_id) = (moved.predecessor_id.as_str(), moved.fresh_id.as_str());
    let store = cx.store;
    fin.retired.insert(fresh_id.to_owned());
    carry_pending(store, fresh_id, predecessor_id).await?;
    unlink_and_archive_dead_successor(store, predecessor_id, fresh_id).await?;
    // @decision 54434e27 — a partial earlier `consolidated` attempt may have stamped its own banner: clear ONLY that exact text, never a bare
    // `[loom:orphaned-fleet]` match (shared with `archiveOnExit`'s and the settle's banners).
    let ours = format!("A halted recycle's successor {}", short(fresh_id));
    if store.session_get(predecessor_id.to_owned()).await?.is_some_and(|s| s.last_error.as_deref().is_some_and(|text| text.contains(&ours)))
    {
        store.session_set_last_error(predecessor_id.to_owned(), None).await?;
    }
    let events = store.events_for_session(predecessor_id.to_owned()).await?;
    if completed(&events, "recycle_fleet_recovered", fresh_id) {
        store.recycle_clear_halted_pending(predecessor_id.to_owned()).await?;
        fin.halted.recovered.push(predecessor_id.to_owned());
        tracing::info!(
            "[halted-recycle-reconcile] predecessor {} recovered their unresumable successor {}'s fleet (continuation: already completed)",
            short(predecessor_id),
            short(fresh_id)
        );
        return Ok(());
    }
    let text = format!(
        "[loom:recycle-failed] a daemon restart found your halted recycle's successor {} unresumable — your workers/wakes/questions/pending (whatever had transferred) are back on you — re-read worker_list to continue.",
        short(fresh_id)
    );
    // The role stays `manager` whatever the predecessor is, as in TS (service.ts:18239).
    let nudge =
        Nudge { session_id: predecessor_id.to_owned(), role: Some("manager".to_owned()), text, task_id: None, kind: NudgeKind::Warning };
    // A nudge that is only recorded is complete: the predecessor is not live at this stage (the late pass runs before any resume), so a retry on the
    // next boot would write one more unresolved copy, and the record's own replay delivers it.
    if !cx.sink.send(nudge).dispatched().await.taken_over() {
        tracing::error!(
            "[halted-recycle-reconcile] nudge to predecessor {} was neither queued nor recorded — marker left set for a later boot to retry",
            short(predecessor_id)
        );
        return Ok(());
    }
    let detail = json!({ "deadSuccessorId": fresh_id, "oldStillLive": true, "reparentedWorkers": moved.reparented_workers });
    store.recycle_finish_halted_pending(predecessor_id.to_owned(), event(predecessor_id, "recycle_fleet_recovered", detail)).await?;
    fin.halted.recovered.push(predecessor_id.to_owned());
    tracing::info!(
        "[halted-recycle-reconcile] predecessor {} recovered their unresumable successor {}'s fleet",
        short(predecessor_id),
        short(fresh_id)
    );
    Ok(())
}

/// Both sides are dead: the fleet is consolidated onto the predecessor as bookkeeping only. It is never resumed, only made visible (decision a4c5f234).
async fn consolidated<R: LateResumer, N: Nudges>(cx: &Cx<'_, R, N>, moved: &Moved, fin: &mut Finished) -> Result<(), StoreError> {
    let (predecessor_id, fresh_id) = (moved.predecessor_id.as_str(), moved.fresh_id.as_str());
    let store = cx.store;
    fin.retired.insert(fresh_id.to_owned());
    carry_pending(store, fresh_id, predecessor_id).await?;
    unlink_and_archive_dead_successor(store, predecessor_id, fresh_id).await?;
    store.session_restore(predecessor_id.to_owned()).await?;
    store.session_set_process_state(predecessor_id.to_owned(), "exited".to_owned()).await?;
    // @decision 54434e27 — "child session(s)": the count is every CURRENT child, unscoped to role or task state.
    let children = store.session_children(predecessor_id.to_owned()).await?;
    let mut workers: Vec<Value> = Vec::new();
    let mut worker_count = 0;
    for child in children.iter().filter(|c| c.role.as_deref() == Some("worker")) {
        worker_count += 1;
        if workers.len() < CONSOLIDATED_WORKER_DETAIL_MAX {
            let review = derive_awaiting_review(&store.events_for_worker(child.id.clone()).await?);
            workers.push(json!({
                "workerSessionId": child.id, "taskId": child.task_id, "reportedState": state_json(review.reported_state),
                "awaitingReview": review.awaiting_review,
            }));
        }
    }
    let workers_truncated = worker_count > CONSOLIDATED_WORKER_DETAIL_MAX;
    let events = store.events_for_session(predecessor_id.to_owned()).await?;
    let already = completed(&events, "recycle_split_lineage_consolidated", fresh_id);
    let banner = format!(
        "[loom:orphaned-fleet] A halted recycle's successor {} is unresumable, and this predecessor is also not resumable this boot — its fleet ({} child session(s), plus whatever wakes/questions/pending had transferred) has been consolidated back onto THIS session as bookkeeping only. No automatic owner exists; a human must intervene (reassign the workers or start a new manager).",
        short(fresh_id),
        children.len()
    );
    store.session_set_last_error(predecessor_id.to_owned(), Some(banner)).await?;
    if already {
        store.recycle_clear_halted_pending(predecessor_id.to_owned()).await?;
    } else {
        let detail = json!({
            "deadSuccessorId": fresh_id, "childSessionCount": children.len(), "workers": workers, "workersTruncated": workers_truncated,
        });
        store
            .recycle_finish_halted_pending(predecessor_id.to_owned(), event(predecessor_id, "recycle_split_lineage_consolidated", detail))
            .await?;
    }
    // @decision 4775165f — unconditional: this lineage already has (or had) its own owner page this boot, so the crash pass's
    // `manager_crash_resume_failed` attempt for it would be a duplicate.
    fin.consolidated.insert(predecessor_id.to_owned());
    fin.halted.consolidated.push(predecessor_id.to_owned());
    Ok(())
}

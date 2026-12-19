//! TS `finishReconcilingRecycleSettles` (sessions/service.ts:18893): finishes the lineages `recover::settle` sorted, in order `recovered`, `deferred`,
//! `stranded`. A row whose finish throws is logged and its marker stays set, so the next boot retries it (decision 08c81809).

use loom_contract::maybe::Maybe;
use loom_session::short;
use loom_store::{latest_matching_unresolved_settle_event, Lineage, StoreError};
use serde_json::json;

use super::shared::{cancel_stale_escalation_questions, carry_pending, event, unlink_and_archive_dead_successor};
use super::{Cx, Finished, LateResumer};
use crate::nudge::{Nudge, NudgeKind, Nudges};
use crate::recover::{Moved, Pair, SettleEarly, Stranded};

pub(super) async fn finish<R: LateResumer, N: Nudges>(cx: &Cx<'_, R, N>, early: SettleEarly, fin: &mut Finished) {
    for moved in early.recovered {
        if cx.cancel.is_cancelled() {
            return;
        }
        if let Err(e) = finalize_recovery(cx, &moved, fin).await {
            tracing::error!(
                "[recycle-settle-reconcile] later pass (recovered) failed for predecessor {}: {e}",
                short(&moved.predecessor_id)
            );
        }
    }
    for pair in early.deferred {
        if cx.cancel.is_cancelled() {
            return;
        }
        if let Err(e) = deferred(cx, &pair, fin).await {
            // The marker is NOT cleared: a throw anywhere here leaves it set for the next boot (decision 08c81809, round 4 item 3).
            tracing::error!("[recycle-settle-reconcile] later pass (deferred) failed for predecessor {}: {e}", short(&pair.predecessor_id));
        }
    }
    for stranded in early.stranded {
        if cx.cancel.is_cancelled() {
            return;
        }
        if let Err(e) = stamp_stranded(cx, &stranded.predecessor_id, &stranded.fresh_id, reason(&stranded), fin).await {
            tracing::error!(
                "[recycle-settle-reconcile] later pass (stranded) failed for predecessor {}: {e}",
                short(&stranded.predecessor_id)
            );
        }
    }
    let (r, s, c) = (fin.settle.recovered.len(), fin.settle.stranded.len(), fin.settle.confirmed_live.len());
    if r + s + c > 0 {
        tracing::info!(
            "[boot] recycle-settle reconcile: {r} predecessor(s) recovered, {c} successor(s) confirmed the legitimate owner, {s} lineage(s) left with no automatic owner (check [loom:orphaned-fleet] banners)"
        );
    }
}

/// Card 59bfc939: the generic "never reached SessionStart" is false for a successor that reached ready and was unlinked by an earlier boot.
fn reason(stranded: &Stranded) -> &'static str {
    if stranded.successor_reached_ready_but_unlinked {
        "reached SessionStart and was already superseded by this predecessor in an earlier boot, but that boot's own recovery never completed, and this predecessor is no longer resumable either"
    } else {
        "never reached SessionStart"
    }
}

/// Makes a predecessor's stranded state visible: un-archives it (the archive backstop already ran), stamps the banner, files the event, clears the marker.
async fn stamp_stranded<R: LateResumer, N: Nudges>(
    cx: &Cx<'_, R, N>,
    predecessor_id: &str,
    fresh_id: &str,
    reason: &str,
    fin: &mut Finished,
) -> Result<(), StoreError> {
    let store = cx.store;
    store.session_restore(predecessor_id.to_owned()).await?;
    store.session_set_process_state(predecessor_id.to_owned(), "exited".to_owned()).await?;
    let banner = format!(
        "[loom:orphaned-fleet] A recycle settle for this session was lost to a daemon restart (card 08c81809) — its successor {} {reason}, and this predecessor is also not resumable. No automatic owner exists for its fleet; a human must intervene.",
        short(fresh_id)
    );
    store.session_set_last_error(predecessor_id.to_owned(), Some(banner)).await?;
    let stranded = event(predecessor_id, "recycle_fleet_stranded_across_restart", json!({ "deadSuccessorId": fresh_id }));
    store.recycle_finish_settle_pending(predecessor_id.to_owned(), stranded).await?;
    fin.settle.stranded.push(predecessor_id.to_owned());
    Ok(())
}

/// A `recovered` decision: archive the dead successor, then resume the predecessor. The pre-check that classified it cannot promise the resume works, so
/// a failure falls through to the stranded stamp. The retirement is recorded FIRST so the exclusion holds even when a later step throws, and the marker is
/// cleared LAST (decision 08c81809).
async fn finalize_recovery<R: LateResumer, N: Nudges>(cx: &Cx<'_, R, N>, moved: &Moved, fin: &mut Finished) -> Result<(), StoreError> {
    let (predecessor_id, fresh_id) = (moved.predecessor_id.as_str(), moved.fresh_id.as_str());
    retire_and_archive(cx, moved, fin).await?;
    if let Err(e) = cx.resumer.resume(predecessor_id, true).await {
        tracing::warn!("[recycle-settle-reconcile] predecessor {} also failed to resume: {e}", short(predecessor_id));
        return stamp_stranded(cx, predecessor_id, fresh_id, "never reached SessionStart", fin).await;
    }
    announce_recovery(cx, moved, fin).await
}

async fn retire_and_archive<R: LateResumer, N: Nudges>(cx: &Cx<'_, R, N>, moved: &Moved, fin: &mut Finished) -> Result<(), StoreError> {
    let (predecessor_id, fresh_id) = (moved.predecessor_id.as_str(), moved.fresh_id.as_str());
    fin.retired.insert(fresh_id.to_owned());
    carry_pending(cx.store, fresh_id, predecessor_id).await?;
    unlink_and_archive_dead_successor(cx.store, predecessor_id, fresh_id).await
}

/// The predecessor is already running: files the recovery, tells it, and clears the marker LAST.
async fn announce_recovery<R: LateResumer, N: Nudges>(cx: &Cx<'_, R, N>, moved: &Moved, fin: &mut Finished) -> Result<(), StoreError> {
    let (predecessor_id, fresh_id) = (moved.predecessor_id.as_str(), moved.fresh_id.as_str());
    let platform = cx.store.session_get(predecessor_id.to_owned()).await?.is_some_and(|s| s.role.as_deref() == Some("platform"));
    let fleet_note = if platform {
        "your wakes/questions are back on you"
    } else {
        "your workers/wakes/questions are back on you — re-read worker_list to continue"
    };
    let text = format!(
        "[loom:recycle-failed] a recycle settle for this session was lost to a daemon restart (card 08c81809) — your successor {} never reached SessionStart; {fleet_note}.",
        short(fresh_id)
    );
    // A fire-and-forget in TS too, and the marker clears whether or not the nudge is delivered: nothing here waits on it (a manager's nudge parks for its MCP).
    let role = if platform { "platform" } else { "manager" };
    drop(cx.sink.send(Nudge {
        session_id: predecessor_id.to_owned(),
        role: Some(role.to_owned()),
        text,
        task_id: None,
        kind: NudgeKind::Warning,
    }));
    // One call, where TS writes the event and the clear separately: a failed clear never leaves an event for the next boot to file again.
    let detail = json!({ "deadSuccessorId": fresh_id, "oldStillLive": true, "reparentedWorkers": moved.reparented_workers });
    cx.store.recycle_finish_settle_pending(predecessor_id.to_owned(), event(predecessor_id, "recycle_fleet_recovered", detail)).await?;
    fin.settle.recovered.push(predecessor_id.to_owned());
    Ok(())
}

/// A successor that durably reached ready: the legitimate owner when it actually resumes. Only that resume failing falls through to the predecessor;
/// a store failure after a good resume is an error (TS's catch-all would also fall through there, and reparent a live successor's fleet).
async fn deferred<R: LateResumer, N: Nudges>(cx: &Cx<'_, R, N>, pair: &Pair, fin: &mut Finished) -> Result<(), StoreError> {
    let (predecessor_id, fresh_id) = (pair.predecessor_id.as_str(), pair.fresh_id.as_str());
    let store = cx.store;
    if cx.resumer.resume(fresh_id, false).await.is_ok() {
        fin.settle.confirmed_live.push(fresh_id.to_owned());
        // @decision 92c20eb9 — only a GENUINE pre-restart alert is closed here, never unconditionally.
        let events = store.events_for_session(predecessor_id.to_owned()).await?;
        if let Some(unresolved) = latest_matching_unresolved_settle_event(&events, fresh_id) {
            store.event_append(event(predecessor_id, "recycle_fleet_resolved", json!({ "successorId": fresh_id }))).await?;
            cancel_stale_escalation_questions(store, predecessor_id, fresh_id, &unresolved.ts).await;
        }
        store.recycle_clear_settle_pending(predecessor_id.to_owned()).await?;
        return Ok(());
    }
    // NEVER RESURRECT: the predecessor must resume BEFORE the successor's lineage is touched at all.
    if let Err(e) = cx.resumer.resume(predecessor_id, true).await {
        tracing::warn!("[recycle-settle-reconcile] deferred predecessor {} also failed to resume: {e}", short(predecessor_id));
        return stamp_stranded(cx, predecessor_id, fresh_id, "reached ready durably but could not actually be resumed", fin).await;
    }
    fin.retired.insert(fresh_id.to_owned());
    if store.session_get(fresh_id.to_owned()).await?.is_some_and(|s| s.recycled_from.as_deref() == Some(predecessor_id)) {
        store.session_set_lineage(fresh_id.to_owned(), Lineage { recycled_from: Maybe::Null, ..Lineage::default() }).await?;
    }
    // @decision 08c81809 — the reparent runs AFTER the boot's stale reconcile and the derivations read the lineage: the crash pass of THIS boot may have
    // attributed these workers to the dead successor. Unavoidable: the resume that tells this branch apart needs the session service.
    let (from, to) = (fresh_id.to_owned(), predecessor_id.to_owned());
    let children = store.session_reparent_all_children(from.clone(), to.clone()).await?;
    store.recycle_reparent_wakes(from.clone(), to.clone()).await?;
    store.recycle_reparent_questions(from.clone(), to.clone()).await?;
    store.recycle_reparent_event_trigger_targets(from.clone(), to.clone()).await?;
    store.recycle_reparent_poll_job_targets(from.clone(), to.clone()).await?;
    store.recycle_reparent_webhook_targets(from.clone(), to.clone()).await?;
    store.session_reparent_pending_owner_message(from, to).await?;
    let moved = Moved { predecessor_id: pair.predecessor_id.clone(), fresh_id: pair.fresh_id.clone(), reparented_workers: children.len() };
    retire_and_archive(cx, &moved, fin).await?;
    announce_recovery(cx, &moved, fin).await
}

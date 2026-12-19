//! What both late phases do to a dead recycle successor and its predecessor. TS: `unlinkAndArchiveDeadRecycleSuccessor` (service.ts:18726),
//! `carryPendingToSuccessor`'s durable half (:15350), and `cancelStaleEscalationQuestions` (:18556). The unresolved-settle match is
//! `loom_store::latest_matching_unresolved_settle_event`, the one copy (decision 92c20eb9).

use loom_contract::event::OrchestrationEvent;
use loom_contract::maybe::Maybe;
use loom_session::short;
use loom_session::text::strip_possible_duplicate_frame;
use loom_store::{EventInput, Lineage, QuestionCancel, Remint, RetirementEvent, Store, StoreError};
use serde_json::{json, Value};

const PEER_FRAME_OPEN: &str = "[loom:from-manager · ";

pub(crate) fn event(manager: &str, kind: &str, detail: Value) -> EventInput {
    EventInput { manager_session_id: manager.to_owned(), kind: kind.to_owned(), detail, worker_session_id: None, task_id: None }
}

fn detail_str<'a>(event: &'a OrchestrationEvent, key: &str) -> Option<&'a str> {
    event.detail.as_ref().and_then(|d| d.get(key)).and_then(Value::as_str)
}

/// Whether `predecessor_id` already holds a `kind` event naming `fresh_id` as its dead successor (a re-run must not file a second completion).
pub(super) fn completed(events: &[OrchestrationEvent], kind: &str, fresh_id: &str) -> bool {
    events.iter().any(|e| e.kind == kind && detail_str(e, "deadSuccessorId") == Some(fresh_id))
}

/// The `lastError` a retired dead successor carries.
pub(crate) fn retirement_reason(predecessor_id: &str) -> String {
    format!(
        "[loom:recycle-failed] this session never reached ready — its recycle predecessor {} has recovered (or remains) the fleet owner; this session is not resumable.",
        short(predecessor_id)
    )
}

/// Cuts the dead successor's link to `predecessor_id`, stamps why, and archives it dead with the retirement marker the resume refusal reads
/// (decision 5a56bb0a). A successor with no row is nothing to do.
pub(crate) async fn unlink_and_archive_dead_successor(store: &Store, predecessor_id: &str, fresh_id: &str) -> Result<(), StoreError> {
    let Some(fresh) = store.session_get(fresh_id.to_owned()).await? else { return Ok(()) };
    if fresh.recycled_from.as_deref() == Some(predecessor_id) {
        store.session_set_lineage(fresh_id.to_owned(), Lineage { recycled_from: Maybe::Null, ..Lineage::default() }).await?;
    }
    store.session_set_last_error(fresh_id.to_owned(), Some(retirement_reason(predecessor_id))).await?;
    let marker = RetirementEvent {
        manager_session_id: predecessor_id.to_owned(),
        worker_session_id: fresh_id.to_owned(),
        kind: "recycle_successor_retired".to_owned(),
        detail: json!({ "predecessorId": predecessor_id }),
    };
    store.session_archive_dead_recycle_successor(fresh_id.to_owned(), marker).await?;
    Ok(())
}

/// A peer message's frame (decision f907c8c4): `[loom:from-manager · …]` and a newline, the bracket ending at the first `]`.
fn is_peer_frame(text: &str) -> bool {
    text.strip_prefix(PEER_FRAME_OPEN).and_then(|rest| rest.split_once(']')).is_some_and(|(_, after)| after.starts_with('\n'))
}

/// The text a record is carried under (decisions 248abf9b, f907c8c4): a peer frame is labelled as inherited, with any possible-duplicate tag kept FIRST;
/// anything else is carried as it is.
pub(crate) fn carried_text(text: &str, dead_id: &str) -> String {
    let stripped = strip_possible_duplicate_frame(text);
    if !is_peer_frame(stripped) {
        return text.to_owned();
    }
    let tag = &text[..text.len() - stripped.len()];
    format!(
        "{tag}[loom:inherited-by-recycle · predecessor:{}]\nThe manager session this peer message was originally addressed to recycled before it could deliver/read it — you are its successor and have no context on any earlier exchange in this thread. Read it accordingly.\n\n{stripped}",
        short(dead_id)
    )
}

/// What a carried record is named by when it did not move: its message id, or `unknown-durable-record:<event id>` for one that carries none.
pub(crate) fn record_ref(record: &OrchestrationEvent) -> String {
    detail_str(record, "msgId").map_or_else(|| format!("unknown-durable-record:{}", record.id), str::to_owned)
}

/// The id a live queue entry of this record is keyed by: the chain root (`logicalId`), which is the message's own id for a first message.
pub(crate) fn record_root(record: &OrchestrationEvent) -> Option<&str> {
    detail_str(record, "rootMsgId").or_else(|| detail_str(record, "msgId"))
}

/// The durable half of the carry: every unresolved record held for the dead successor is re-minted onto `to_id` and the old one superseded, BEFORE the
/// successor is archived (an archived recipient is what the boot's later retire pass looks for). A record that fails to re-mint is logged and left
/// unresolved on the dead successor. The in-memory flush half does not exist at boot: nothing queued survives a restart. Not ported: TS's re-arm of a
/// failed carry onto the DEAD successor: at boot TS's `enqueueStdin` on a pty-less session is dropped, so that re-arm is a no-op there as well.
pub(super) async fn carry_pending(store: &Store, dead_id: &str, to_id: &str) -> Result<(), StoreError> {
    let records = store.queued_messages_unresolved_for_worker(dead_id.to_owned()).await?;
    carry_records(store, records, dead_id, to_id).await;
    Ok(())
}

/// [`carry_pending`] for records the caller already read: each is re-minted onto `to_id` and its old copy superseded in one transaction, so a failed
/// mint leaves the old record unresolved where it was (decision f1969787). Returns the refs of the records that did not move: the old message id, or
/// `unknown-durable-record:<event id>` for a record that carries none.
pub(crate) async fn carry_records(store: &Store, records: Vec<OrchestrationEvent>, dead_id: &str, to_id: &str) -> Vec<String> {
    let mut failed = Vec::new();
    for record in records {
        let Some(text) = detail_str(&record, "text").map(|t| carried_text(t, dead_id)) else { continue };
        let reference = record_ref(&record);
        let carry = Remint { record, recipient: to_id.to_owned(), superseded_under: dead_id.to_owned(), text };
        match store.queued_message_remint(carry).await {
            Ok(Some(_)) => {}
            Ok(None) => {
                tracing::error!(
                    "[recycle] a carried durable message of {} was resolved before its re-mint — nothing was carried",
                    short(dead_id)
                );
                failed.push(reference);
            }
            Err(e) => {
                tracing::error!(
                    "[recycle] re-minting a carried durable message onto {} failed — it stays unresolved on {}: {e}",
                    short(to_id),
                    short(dead_id)
                );
                failed.push(reference);
            }
        }
    }
    failed
}

/// Cancels the predecessor's still-pending requests filed after the unresolved alert it escalated: the successor it alerted about is now the owner.
pub(crate) async fn cancel_stale_escalation_questions(store: &Store, old_id: &str, fresh_id: &str, alerted_at: &str) {
    let ids = match store.question_pending_ids_created_after(old_id.to_owned(), alerted_at.to_owned()).await {
        Ok(ids) => ids,
        Err(e) => {
            tracing::error!("[recycle] listing the stale escalation questions of {} failed: {e}", short(old_id));
            return;
        }
    };
    let reason =
        format!("your successor {fresh_id} reached SessionStart — it is now the legitimate fleet owner; stopping it would undo that");
    for id in ids {
        match store.question_cancel_for_agent(old_id.to_owned(), id.clone(), Some(reason.clone())).await {
            Ok(QuestionCancel::Cancelled) => {}
            Ok(QuestionCancel::Refused(why)) => {
                tracing::error!("[recycle] cancelling stale escalation question {} for {} failed: {why}", short(&id), short(old_id));
            }
            Err(e) => tracing::error!("[recycle] cancelling stale escalation question {} for {} threw: {e}", short(&id), short(old_id)),
        }
    }
}

#[cfg(test)]
mod tests;

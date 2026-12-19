//! The durable queued-message inbox (card 2ca18433): a held message is a `session_message_queued` event, and it is
//! resolved by a `session_message_delivered` marker paired with it by `detail.msgId`.
//!
//! TS: `listUndeliveredQueuedMessages`, `isQueuedMessageDelivered`, `listUnresolvedQueuedMessagesForWorker`,
//! `getQueuedMessageDeliveredAt`, `listCrossProjectMessagesFromTo` (db.ts 9766 to 9848) and the write half of the
//! service's `resolveQueuedMessage` (service.ts 14504). The marker is a hand-off stamp, not an engine-confirmed
//! delivery (decision 9da2a435).

use loom_contract::event::OrchestrationEvent;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::event_reads::query_events;
use crate::events::{append, NewEvent};
use crate::repo::{exists, in_tx};
use crate::{Store, StoreError};

/// A queued message with no delivered marker for its `msgId` (a missing id reads as `""`). The `INDEXED BY` is
/// load-bearing, not decoration (card db316c89): without it the planner picks `idx_orch_events_kind` for the inner
/// query and pays a table lookup per row, ~54 ms against ~4 ms on a real 83k-row database.
const UNRESOLVED: &str = "kind = 'session_message_queued'
  AND COALESCE(json_extract(detail_json, '$.msgId'), '') NOT IN (
    SELECT COALESCE(json_extract(detail_json, '$.msgId'), '')
      FROM orchestration_events INDEXED BY idx_orch_events_delivered_msgid
      WHERE kind = 'session_message_delivered')";

const DELIVERED_KIND: &str = "session_message_delivered";
const QUEUED_KIND: &str = "session_message_queued";
const GAVE_UP_KIND: &str = "session_message_gave_up";

/// Every held message never handed to its recipient, oldest first: the boot scan's work set.
pub(crate) fn undelivered(conn: &Connection) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(conn, &format!("WHERE {UNRESOLVED} ORDER BY ts, rowid"), [])
}

/// [`undelivered`] for one recipient. Origin accuracy is the caller's: a system nudge held mid-turn is in this list too.
pub(crate) fn unresolved_for_worker(conn: &Connection, worker_session_id: &str) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(conn, &format!("WHERE worker_session_id = ? AND {UNRESOLVED} ORDER BY ts, rowid"), [worker_session_id])
}

pub(crate) fn is_delivered(conn: &Connection, msg_id: &str) -> Result<bool, StoreError> {
    exists(
        conn,
        "SELECT 1 FROM orchestration_events WHERE kind = 'session_message_delivered' AND json_extract(detail_json, '$.msgId') = ? LIMIT 1",
        [msg_id],
    )
}

/// When the message was actually handed off, `None` while it is unresolved. A marker with a `reason` (superseded or
/// obsolete) never delivered the text, so it does not count.
pub(crate) fn delivered_at(conn: &Connection, msg_id: &str) -> Result<Option<String>, StoreError> {
    Ok(conn
        .query_row(
            "SELECT ts FROM orchestration_events
             WHERE kind = 'session_message_delivered' AND json_extract(detail_json, '$.msgId') = ? AND json_extract(detail_json, '$.reason') IS NULL
             ORDER BY ts, rowid LIMIT 1",
            [msg_id],
            |r| r.get(0),
        )
        .optional()?)
}

/// Every cross-project message from one project to another, whichever sessions sent and received it.
pub(crate) fn cross_project_from_to(
    conn: &Connection,
    from_project_id: &str,
    to_project_id: &str,
) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(
        conn,
        "WHERE kind = 'cross_project_message' AND json_extract(detail_json, '$.originProjectId') = ?
           AND json_extract(detail_json, '$.targetProjectId') = ? ORDER BY ts, rowid",
        [from_project_id, to_project_id],
    )
}

/// Who a resolution is for. `sender` is the real originating sender (decision 0f693dea), `recipient` the session the
/// message was held for, `reason` set when it was superseded or retired rather than handed off.
#[derive(Debug, Clone, Default)]
pub struct Resolution {
    pub sender: String,
    pub recipient: Option<String>,
    pub reason: Option<String>,
}

/// Marks a message handed off, once: true for the one call that wrote the marker, false when one already existed.
///
/// TS checks and appends in two synchronous steps. Two awaited calls could both pass the check, so here they are one
/// transaction. A hand-off (no reason) stamps the recipient's turn counter, never a resolution with a reason
/// (decision 343441bd).
pub(crate) fn resolve(conn: &Connection, msg_id: &str, resolution: &Resolution) -> Result<bool, StoreError> {
    in_tx(conn, |tx| resolve_in(tx, msg_id, resolution))
}

/// [`resolve`] for a caller that already holds the transaction.
fn resolve_in(conn: &Connection, msg_id: &str, resolution: &Resolution) -> Result<bool, StoreError> {
    if is_delivered(conn, msg_id)? {
        return Ok(false);
    }
    let reason = resolution.reason.as_deref().filter(|r| !r.is_empty());
    let mut detail = json!({ "msgId": msg_id });
    if let Some(reason) = reason {
        detail["reason"] = Value::String(reason.to_owned());
    } else if let Some(recipient) = resolution.recipient.as_deref().filter(|r| !r.is_empty()) {
        let turn_seq: Option<Option<i64>> =
            conn.query_row("SELECT turn_seq FROM sessions WHERE id = ?", [recipient], |r| r.get(0)).optional()?;
        if let Some(turn_seq) = turn_seq {
            detail["turnSeqAtDelivery"] = json!(turn_seq.unwrap_or(0));
        }
    }
    append(
        conn,
        &NewEvent {
            manager_session_id: &resolution.sender,
            worker_session_id: resolution.recipient.as_deref(),
            kind: DELIVERED_KIND,
            detail,
            task_id: None,
        },
    )?;
    Ok(true)
}

/// A held message carried onto another recipient: the record it came from, the recipient it goes to, the session the old record is superseded under
/// (`resolveQueuedMessage`'s `recipientId`), and the text to carry (labelled by the caller).
#[derive(Debug, Clone)]
pub struct Remint {
    pub record: OrchestrationEvent,
    pub recipient: String,
    pub superseded_under: String,
    pub text: String,
}

/// What a re-mint wrote: the new message id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reminted {
    pub msg_id: String,
}

fn carried_string<'a>(detail: &'a Value, key: &str) -> Option<&'a str> {
    detail.get(key).and_then(Value::as_str)
}

/// The durable half of TS `carryPendingToSuccessor` for one record (service.ts:15398): a fresh `session_message_queued` for the new recipient, the old
/// message resolved `superseded`, and (card af995d1d) a `session_message_gave_up` linking the old id to the new one so a sender holding the old id
/// reads it forward. The record's kind, chain root and depth, report id and parked-root flag are carried verbatim (decisions 4d9f7471, a5987cf3,
/// d09d58e7); its route and give-up hold are not (the TS call passes neither). Unlike TS, the three writes are one transaction. `None` when the old
/// message was already resolved by the time the transaction ran: nothing is appended, since a successor's copy of a delivered message would be
/// delivered twice.
fn remint(conn: &Connection, remint: &Remint) -> Result<Option<Reminted>, StoreError> {
    let detail = remint.record.detail.clone().unwrap_or(Value::Null);
    let sender = carried_string(&detail, "sender").filter(|s| !s.is_empty()).unwrap_or(&remint.record.manager_session_id).to_owned();
    let old_msg_id = carried_string(&detail, "msgId").filter(|id| !id.is_empty());
    let kind = if carried_string(&detail, "kind") == Some("warning") { "warning" } else { "agent" };
    let chain_depth = detail.get("chainDepth").and_then(Value::as_i64).unwrap_or(0);
    let msg_id = crate::migrate::new_id();
    let root = carried_string(&detail, "rootMsgId").map(str::to_owned);
    let mut queued = json!({
        "msgId": msg_id, "text": remint.text, "sender": sender, "kind": kind,
        "rootMsgId": root.clone().unwrap_or_else(|| msg_id.clone()), "chainDepth": chain_depth,
        "joinedOntoParkedRoot": detail.get("joinedOntoParkedRoot").and_then(Value::as_bool) == Some(true),
    });
    if let Some(report) = carried_string(&detail, "reportEventId") {
        queued["reportEventId"] = json!(report);
    }
    let task_id = remint.record.task_id.as_deref();
    in_tx(conn, |tx| {
        if let Some(old) = old_msg_id {
            if is_delivered(tx, old)? {
                return Ok(None);
            }
        }
        append(
            tx,
            &NewEvent {
                manager_session_id: &sender,
                worker_session_id: Some(&remint.recipient),
                kind: QUEUED_KIND,
                detail: queued,
                task_id,
            },
        )?;
        if let Some(old) = old_msg_id {
            let superseded =
                Resolution { sender: sender.clone(), recipient: Some(remint.superseded_under.clone()), reason: Some("superseded".into()) };
            resolve_in(tx, old, &superseded)?;
            let gave_up = json!({
                "msgId": old, "rootMsgId": root.unwrap_or_else(|| old.to_owned()), "chainDepth": chain_depth,
                "outcome": "reminted", "remintedAs": msg_id,
            });
            append(
                tx,
                &NewEvent {
                    manager_session_id: &sender,
                    worker_session_id: Some(&remint.recipient),
                    kind: GAVE_UP_KIND,
                    detail: gave_up,
                    task_id,
                },
            )?;
        }
        Ok(Some(Reminted { msg_id: msg_id.clone() }))
    })
}

/// A Loom nudge held for one session: the durable record the boot scan re-drives until the message is handed over. Delivery is another card's.
#[derive(Debug, Clone)]
pub struct NewNudge {
    pub recipient: String,
    pub text: String,
}

/// The write half of TS `enqueueDurableNudge` (service.ts:8887): a `session_message_queued` row from the `system` sender, kind `warning`, rooted at its
/// own id (service.ts:13599). Returns the message id.
pub(crate) fn record_nudge(conn: &Connection, nudge: &NewNudge) -> Result<String, StoreError> {
    let held = HeldNudge {
        msg_id: crate::migrate::new_id(),
        recipient: nudge.recipient.clone(),
        text: nudge.text.clone(),
        kind: "warning".to_owned(),
        task_id: None,
    };
    record_held(conn, &held)?;
    Ok(held.msg_id)
}

/// A system nudge whose live queue entry already exists under `msg_id`: the record is rooted at that id, so a recycle carry finds it by the entry's
/// `logical_id` (TS `enqueueDurableMessage`, service.ts:13598). `kind` is the wire word, `agent` or `warning`.
#[derive(Debug, Clone)]
pub struct HeldNudge {
    pub msg_id: String,
    pub recipient: String,
    pub text: String,
    pub kind: String,
    pub task_id: Option<String>,
}

pub(crate) fn record_held(conn: &Connection, held: &HeldNudge) -> Result<(), StoreError> {
    let detail = json!({
        "msgId": held.msg_id, "text": held.text, "sender": "system", "kind": held.kind,
        "rootMsgId": held.msg_id, "chainDepth": 0, "joinedOntoParkedRoot": false,
    });
    append(
        conn,
        &NewEvent {
            manager_session_id: "system",
            worker_session_id: Some(&held.recipient),
            kind: QUEUED_KIND,
            detail,
            task_id: held.task_id.as_deref(),
        },
    )?;
    Ok(())
}

impl Store {
    pub async fn queued_messages_undelivered(&self) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(undelivered).await
    }

    pub async fn queued_messages_unresolved_for_worker(&self, worker_session_id: String) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| unresolved_for_worker(conn, &worker_session_id)).await
    }

    pub async fn queued_message_is_delivered(&self, msg_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| is_delivered(conn, &msg_id)).await
    }

    pub async fn queued_message_delivered_at(&self, msg_id: String) -> Result<Option<String>, StoreError> {
        self.call(move |conn| delivered_at(conn, &msg_id)).await
    }

    pub async fn cross_project_messages_from_to(
        &self,
        from_project_id: String,
        to_project_id: String,
    ) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| cross_project_from_to(conn, &from_project_id, &to_project_id)).await
    }

    pub async fn queued_message_resolve(&self, msg_id: String, resolution: Resolution) -> Result<bool, StoreError> {
        self.call(move |conn| resolve(conn, &msg_id, &resolution)).await
    }

    pub async fn queued_message_remint(&self, carry: Remint) -> Result<Option<Reminted>, StoreError> {
        self.call(move |conn| remint(conn, &carry)).await
    }

    pub async fn queued_message_record(&self, nudge: NewNudge) -> Result<String, StoreError> {
        self.call(move |conn| record_nudge(conn, &nudge)).await
    }

    pub async fn queued_message_record_held(&self, held: HeldNudge) -> Result<(), StoreError> {
        self.call(move |conn| record_held(conn, &held)).await
    }
}

#[cfg(test)]
mod tests;

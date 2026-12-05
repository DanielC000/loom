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
    in_tx(conn, |tx| {
        if is_delivered(tx, msg_id)? {
            return Ok(false);
        }
        let reason = resolution.reason.as_deref().filter(|r| !r.is_empty());
        let mut detail = json!({ "msgId": msg_id });
        if let Some(reason) = reason {
            detail["reason"] = Value::String(reason.to_owned());
        } else if let Some(recipient) = resolution.recipient.as_deref().filter(|r| !r.is_empty()) {
            let turn_seq: Option<Option<i64>> =
                tx.query_row("SELECT turn_seq FROM sessions WHERE id = ?", [recipient], |r| r.get(0)).optional()?;
            if let Some(turn_seq) = turn_seq {
                detail["turnSeqAtDelivery"] = json!(turn_seq.unwrap_or(0));
            }
        }
        append(
            tx,
            &NewEvent {
                manager_session_id: &resolution.sender,
                worker_session_id: resolution.recipient.as_deref(),
                kind: DELIVERED_KIND,
                detail,
                task_id: None,
            },
        )?;
        Ok(true)
    })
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
}

#[cfg(test)]
mod tests;

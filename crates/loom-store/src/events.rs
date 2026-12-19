//! The `orchestration_events` log: the one append every aggregate shares, and the tail-poll reads.
//!
//! TS: `Db.appendEvent`, `deriveProjectIdForDurableEvent`, `nextEventSeq`, `listEventsSince` and `getMaxEventSeq` (db.ts 8738,
//! 8722, 8813, 8829, 8836). This is the one insert; the reads over the table live in `event_reads.rs`, `escalations.rs` and
//! `queued_messages.rs`. TS also notifies a listener and the fleet observer after the append; here the caller emits from the
//! returned values, and any notification must wait for the commit of the transaction the append ran in (decision 87b1c8a1).

use loom_contract::event::SequencedEvent;
use rusqlite::{named_params, Connection, OptionalExtension};
use serde_json::{Map, Value};

use crate::cascade::DURABLE_AUDIT_EVENT_KINDS;
use crate::event_reads::{event, COLUMNS};
use crate::migrate::new_id;
use crate::repo::{exists, in_tx};
use crate::time::iso_now;
use crate::{Store, StoreError};

#[derive(Default)]
pub(crate) struct NewEvent<'a> {
    pub manager_session_id: &'a str,
    pub kind: &'a str,
    /// `Value::Null` is TS `undefined`: stored as SQL NULL, and a durable kind then gets `{projectId}` when one is found.
    pub detail: Value,
    /// The session the event is about, when it has one: what [`has_worker_event_kind`] finds the marker by.
    pub worker_session_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
}

/// A [`NewEvent`] that owns its text, for a `Store` call that carries the event into the DB thread.
#[derive(Debug, Clone, Default)]
pub struct EventInput {
    pub manager_session_id: String,
    pub kind: String,
    pub detail: Value,
    pub worker_session_id: Option<String>,
    pub task_id: Option<String>,
}

impl EventInput {
    pub(crate) fn as_new(&self) -> NewEvent<'_> {
        NewEvent {
            manager_session_id: &self.manager_session_id,
            kind: &self.kind,
            detail: self.detail.clone(),
            worker_session_id: self.worker_session_id.as_deref(),
            task_id: self.task_id.as_deref(),
        }
    }
}

/// Appends the row and returns its `seq`, drawn from the never-reused `orchestration_event_seq` counter (a rowid is
/// reused after a delete, so it is not a safe tail-poll cursor). Run inside the caller's transaction when the append
/// belongs to a larger write.
pub(crate) fn append(conn: &Connection, event: &NewEvent<'_>) -> Result<i64, StoreError> {
    conn.execute("INSERT INTO orchestration_event_seq DEFAULT VALUES", [])?;
    let seq = conn.last_insert_rowid();
    conn.execute("DELETE FROM orchestration_event_seq WHERE n < ?", [seq])?;
    let detail = stamped_detail(conn, event);
    let detail_json = if detail.is_null() { None } else { Some(serde_json::to_string(&detail)?) };
    conn.execute(
        "INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, task_id, kind, detail_json, seq)
         VALUES (@id, @ts, @manager, @worker, @task, @kind, @detail, @seq)",
        named_params! {
            "@id": new_id(), "@ts": iso_now(), "@manager": event.manager_session_id, "@worker": event.worker_session_id, "@task": event.task_id, "@kind": event.kind,
            "@detail": detail_json, "@seq": seq,
        },
    )?;
    Ok(seq)
}

/// A durable kind outlives its session and agent (decision 9f7f2b50), so its detail names the project it belonged to,
/// unless the writer already did. The lookup is best-effort: a miss or a fault stamps nothing and never fails the append.
fn stamped_detail(conn: &Connection, event: &NewEvent<'_>) -> Value {
    let stampable = match &event.detail {
        Value::Null => true,
        Value::Object(detail) => !detail.contains_key("projectId"),
        _ => false,
    };
    if !stampable || !DURABLE_AUDIT_EVENT_KINDS.contains(&event.kind) {
        return event.detail.clone();
    }
    let Some(project_id) = derive_project_id(conn, event) else { return event.detail.clone() };
    let mut detail = match &event.detail {
        Value::Object(detail) => detail.clone(),
        _ => Map::new(),
    };
    detail.insert("projectId".into(), Value::String(project_id));
    Value::Object(detail)
}

fn derive_project_id(conn: &Connection, event: &NewEvent<'_>) -> Option<String> {
    let session = [event.worker_session_id, Some(event.manager_session_id)].into_iter().flatten().find(|id| !id.is_empty());
    session
        .and_then(|id| project_of(conn, "sessions", id))
        .or_else(|| event.task_id.filter(|id| !id.is_empty()).and_then(|id| project_of(conn, "tasks", id)))
}

fn project_of(conn: &Connection, table: &str, id: &str) -> Option<String> {
    let found = conn.query_row(&format!("SELECT project_id FROM {table} WHERE id = ?"), [id], |r| r.get::<_, Option<String>>(0));
    found.optional().ok().flatten().flatten().filter(|project| !project.is_empty())
}

/// Up to `limit` events with `seq` above `after_seq`, oldest first. `seq` is the cursor a tail-poller advances past
/// exactly what it consumed. A row with no `seq` (written before the counter existed) is never returned.
pub(crate) fn list_since(conn: &Connection, after_seq: i64, limit: i64) -> Result<Vec<SequencedEvent>, StoreError> {
    let mut stmt = conn.prepare(&format!("SELECT {COLUMNS}, seq FROM orchestration_events WHERE seq > ? ORDER BY seq LIMIT ?"))?;
    let rows = stmt.query_map([after_seq, limit], |r| Ok(event(r).and_then(|event| Ok(SequencedEvent { event, seq: r.get(7)? }))))?;
    rows.map(|r| r?).collect()
}

/// Whether the session has an event of `kind` (a narrow indexed point check, decision 5a56bb0a): the resume refusal of a
/// retired recycle successor reads it.
pub(crate) fn has_worker_event_kind(conn: &Connection, worker_session_id: &str, kind: &str) -> Result<bool, StoreError> {
    exists(conn, "SELECT 1 FROM orchestration_events WHERE kind = ? AND worker_session_id = ? LIMIT 1", [kind, worker_session_id])
}

/// The highest `seq` (0 when there is none): where a watcher that has never pushed seeds its cursor, so it never replays
/// history as a fresh alert.
pub(crate) fn max_seq(conn: &Connection) -> Result<i64, StoreError> {
    Ok(conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM orchestration_events", [], |r| r.get(0))?)
}

impl Store {
    /// Appends one event on its own and returns its `seq`.
    pub async fn event_append(&self, event: EventInput) -> Result<i64, StoreError> {
        self.call(move |conn| append(conn, &event.as_new())).await
    }

    /// Appends every event in ONE transaction: all of them are durable or none is, in the order given.
    pub async fn event_append_all(&self, events: Vec<EventInput>) -> Result<(), StoreError> {
        self.call(move |conn| {
            in_tx(conn, |tx| {
                for event in &events {
                    append(tx, &event.as_new())?;
                }
                Ok(())
            })
        })
        .await
    }

    pub async fn events_since(&self, after_seq: i64, limit: i64) -> Result<Vec<SequencedEvent>, StoreError> {
        self.call(move |conn| list_since(conn, after_seq, limit)).await
    }

    pub async fn events_has_worker_event_kind(&self, worker_session_id: String, kind: String) -> Result<bool, StoreError> {
        self.call(move |conn| has_worker_event_kind(conn, &worker_session_id, &kind)).await
    }

    pub async fn events_max_seq(&self) -> Result<i64, StoreError> {
        self.call(max_seq).await
    }
}

/// Every recorded event as (manager session, detail), oldest first. For tests.
#[cfg(test)]
pub(crate) fn recorded(conn: &Connection) -> Vec<(String, Value)> {
    crate::repo::query_all(conn, "SELECT manager_session_id, detail_json FROM orchestration_events ORDER BY seq", [], |r| {
        Ok((r.get::<_, String>(0)?, serde_json::from_str::<Value>(&r.get::<_, String>(1)?).unwrap()))
    })
    .unwrap()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testing::{insert_project, insert_row, mem, seed_session};

    fn event(detail: Value) -> NewEvent<'static> {
        NewEvent { manager_session_id: "", kind: "k", detail, ..Default::default() }
    }

    fn stamped(conn: &Connection, kind: &str, manager: &str, worker: Option<&str>, task: Option<&str>, detail: Value) -> Option<String> {
        append(conn, &NewEvent { manager_session_id: manager, kind, detail, worker_session_id: worker, task_id: task }).unwrap();
        conn.query_row("SELECT detail_json FROM orchestration_events ORDER BY seq DESC LIMIT 1", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn a_durable_kind_is_stamped_with_the_project_of_its_session_after_its_own_keys() {
        let conn = mem();
        seed_session(&conn, "s", &[]);
        let got = stamped(&conn, "merge_done", "s", None, None, json!({"b": 1, "a": 2}));
        assert_eq!(got.as_deref(), Some(r#"{"b":1,"a":2,"projectId":"p"}"#));
        assert_eq!(
            stamped(&conn, "merge_done", "", Some("s"), None, Value::Null).as_deref(),
            Some(r#"{"projectId":"p"}"#),
            "no detail becomes the stamp alone"
        );
    }

    #[test]
    fn the_worker_session_wins_over_the_manager_and_an_empty_id_is_skipped() {
        let conn = mem();
        seed_session(&conn, "w", &[]);
        insert_row(&conn, "projects", &[("id", "q"), ("name", "q")]);
        insert_row(&conn, "agents", &[("id", "qa"), ("project_id", "q"), ("name", "qa")]);
        insert_row(&conn, "sessions", &[("id", "m"), ("project_id", "q"), ("agent_id", "qa")]);
        assert_eq!(stamped(&conn, "merge_done", "m", Some("w"), None, json!({})).as_deref(), Some(r#"{"projectId":"p"}"#));
        assert_eq!(
            stamped(&conn, "merge_done", "m", Some(""), None, json!({})).as_deref(),
            Some(r#"{"projectId":"q"}"#),
            "an empty worker id is falsy"
        );
    }

    #[test]
    fn a_worker_id_that_is_set_but_unknown_is_not_replaced_by_the_manager() {
        let conn = mem();
        seed_session(&conn, "s", &[]);
        assert_eq!(
            stamped(&conn, "merge_done", "s", Some("ghost"), None, json!({"x": 1})).as_deref(),
            Some(r#"{"x":1}"#),
            "JS `worker || manager` picks the worker"
        );
    }

    #[test]
    fn a_session_row_with_an_empty_project_is_no_project_and_the_task_is_tried() {
        let conn = mem();
        seed_session(&conn, "s", &[]);
        conn.pragma_update(None, "foreign_keys", false).unwrap();
        insert_row(&conn, "sessions", &[("id", "blank"), ("project_id", ""), ("agent_id", "a")]);
        insert_row(&conn, "tasks", &[("id", "t"), ("project_id", "p")]);
        assert_eq!(stamped(&conn, "merge_done", "blank", None, Some("t"), json!({})).as_deref(), Some(r#"{"projectId":"p"}"#));
        assert_eq!(stamped(&conn, "merge_done", "blank", None, None, json!({})).as_deref(), Some("{}"), "an empty project stamps nothing");
    }

    #[test]
    fn the_task_is_the_fallback_when_no_session_resolves() {
        let conn = mem();
        insert_project(&conn, "p");
        insert_row(&conn, "tasks", &[("id", "t"), ("project_id", "p")]);
        assert_eq!(stamped(&conn, "merge_done", "gone", None, Some("t"), json!({})).as_deref(), Some(r#"{"projectId":"p"}"#));
        assert_eq!(
            stamped(&conn, "merge_done", "gone", Some("gone"), Some("none"), json!({"x": 1})).as_deref(),
            Some(r#"{"x":1}"#),
            "a miss stamps nothing"
        );
    }

    #[test]
    fn a_detail_that_names_its_project_or_a_kind_that_is_not_durable_is_left_alone() {
        let conn = mem();
        seed_session(&conn, "s", &[]);
        assert_eq!(
            stamped(&conn, "merge_done", "s", None, None, json!({"projectId": "other"})).as_deref(),
            Some(r#"{"projectId":"other"}"#)
        );
        assert_eq!(
            stamped(&conn, "merge_done", "s", None, None, json!({"projectId": null})).as_deref(),
            Some(r#"{"projectId":null}"#),
            "the key is present"
        );
        assert_eq!(stamped(&conn, "worker_cut_base_restamped", "s", None, None, json!({"a": 1})).as_deref(), Some(r#"{"a":1}"#));
        assert_eq!(stamped(&conn, "worker_cut_base_restamped", "s", None, None, Value::Null), None, "no detail is a NULL column");
    }

    #[test]
    fn the_kinds_this_crate_already_writes_are_unchanged_by_the_stamp() {
        for kind in [
            "commondir_trust_pinned",
            "worker_cut_base_restamped",
            "recycle_successor_retired",
            "session_message_queued",
            "session_message_delivered",
        ] {
            assert!(!DURABLE_AUDIT_EVENT_KINDS.contains(&kind), "{kind} is stamped now, so its detail changed from TS");
        }
        assert!(DURABLE_AUDIT_EVENT_KINDS.contains(&"mainline_moved_outside_loom"), "the mainline writers carry their own projectId");
    }

    #[test]
    fn seq_increases_and_is_never_reused_after_a_delete() {
        let conn = mem();
        let first = append(&conn, &event(json!({"b": 1, "a": 2}))).unwrap();
        let second = append(&conn, &event(json!({}))).unwrap();
        assert_eq!(second, first + 1);
        conn.execute("DELETE FROM orchestration_events", []).unwrap();
        assert_eq!(append(&conn, &event(json!({}))).unwrap(), second + 1);
        let counter_rows: i64 = conn.query_row("SELECT count(*) FROM orchestration_event_seq", [], |r| r.get(0)).unwrap();
        assert_eq!(counter_rows, 1);
    }

    #[test]
    fn detail_keeps_insertion_order_and_the_row_has_the_ts_shape() {
        let conn = mem();
        append(&conn, &event(json!({"b": 1, "a": 2}))).unwrap();
        let (detail, ts, worker): (String, String, Option<String>) = conn
            .query_row("SELECT detail_json, ts, worker_session_id FROM orchestration_events", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        assert_eq!(detail, r#"{"b":1,"a":2}"#);
        assert_eq!(ts.len(), 24);
        assert_eq!(worker, None);
    }

    #[test]
    fn the_tail_read_returns_events_after_the_cursor_oldest_first_with_their_seq() {
        let conn = mem();
        assert_eq!(max_seq(&conn).unwrap(), 0);
        let first = append(&conn, &event(json!({"a": 1}))).unwrap();
        let second = append(&conn, &event(json!({"b": 2}))).unwrap();
        let third = append(&conn, &event(json!({}))).unwrap();
        let all = list_since(&conn, 0, 10).unwrap();
        assert_eq!(all.iter().map(|e| e.seq).collect::<Vec<_>>(), [first, second, third]);
        assert_eq!(list_since(&conn, first, 1).unwrap().iter().map(|e| e.seq).collect::<Vec<_>>(), [second], "after the cursor, capped");
        assert!(list_since(&conn, third, 10).unwrap().is_empty());
        assert_eq!(max_seq(&conn).unwrap(), third);
        let json = serde_json::to_value(&all[0]).unwrap();
        assert_eq!(json["detail"], json!({"a": 1}));
        assert_eq!((json["workerSessionId"].clone(), json["taskId"].clone(), json["kind"].clone()), (json!(null), json!(null), json!("k")));
        assert_eq!(json["seq"], first);
    }

    #[test]
    fn a_row_with_no_detail_has_no_detail_key_and_a_row_with_no_seq_is_not_in_the_tail() {
        let conn = mem();
        conn.execute(
            "INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json, seq) VALUES ('a', 't', 'm', 'k', NULL, 5)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json, seq) VALUES ('b', 't', 'm', 'k', '', 6)",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json, seq) VALUES ('legacy', 't', 'm', 'k', NULL, NULL)", []).unwrap();
        let rows = list_since(&conn, 0, 10).unwrap();
        assert_eq!(rows.iter().map(|e| e.event.id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        assert!(serde_json::to_value(&rows[0]).unwrap().get("detail").is_none() && rows[1].event.detail.is_none());
        conn.execute("UPDATE orchestration_events SET detail_json = '{' WHERE id = 'a'", []).unwrap();
        assert!(matches!(list_since(&conn, 0, 10), Err(StoreError::Json(_))), "a malformed detail is an error, as JSON.parse throws");
    }
}

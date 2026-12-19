//! The run-scoped audit trail: events that have no run row of their own (a 429 cap rejection at `POST /api/runs`).
//!
//! TS: `insertRunEvent`, `listRunEvents` (db.ts 7653 to 7667). `detail_json` is read leniently; TS `toRunEvent` throws on a malformed one.

use loom_contract::run::RunEvent;
use rusqlite::{params, Connection, Row};

use crate::repo::{json_or_null, json_text, query_all};
use crate::{Store, StoreError};

/// The default page of [`list_run_events`].
pub const RUN_EVENTS_DEFAULT_LIMIT: i64 = 200;

fn event_from_row(r: &Row<'_>) -> rusqlite::Result<RunEvent> {
    Ok(RunEvent {
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        key_id: r.get("key_id")?,
        run_id: r.get("run_id")?,
        kind: r.get("kind")?,
        detail: json_or_null(r.get("detail_json")?),
        created_at: r.get("created_at")?,
    })
}

pub(crate) fn insert_run_event(conn: &Connection, e: &RunEvent) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO run_events (id,project_id,key_id,run_id,kind,detail_json,created_at) VALUES (?,?,?,?,?,?,?)",
        params![e.id, e.project_id, e.key_id, e.run_id, e.kind, json_text(&e.detail), e.created_at],
    )?;
    Ok(())
}

/// Newest first; events written in the same instant list in reverse insertion order.
pub(crate) fn list_run_events(conn: &Connection, project_id: &str, limit: i64) -> Result<Vec<RunEvent>, StoreError> {
    query_all(
        conn,
        "SELECT * FROM run_events WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
        params![project_id, limit],
        event_from_row,
    )
}

impl Store {
    pub async fn run_event_insert(&self, event: RunEvent) -> Result<(), StoreError> {
        self.call(move |conn| insert_run_event(conn, &event)).await
    }

    pub async fn run_events_list(&self, project_id: String, limit: Option<i64>) -> Result<Vec<RunEvent>, StoreError> {
        self.call(move |conn| list_run_events(conn, &project_id, limit.unwrap_or(RUN_EVENTS_DEFAULT_LIMIT))).await
    }
}

#[cfg(test)]
mod tests;

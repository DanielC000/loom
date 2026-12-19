//! The parked worker that still owns a task. TS: `listParkedSessionsForTask` and `isWorkerParked` (db.ts 9822, 9841), the parked half of the
//! per-task one-worker mutex: a parked worker is not `live`, yet a spawn or recycle of its task must refuse (decision e6277d9c). Read-only.

use rusqlite::{params, Connection, OptionalExtension};

use crate::{Store, StoreError};

/// The oldest parked, non-live worker session bound to `task_id`, other than `exclude`.
///
/// Parked means the latest `worker_parked` event of the session is not older than its latest `worker_unparked` or `worker_retired` (compared by
/// the never-reused `seq`, never by time), and no recycle successor points back at it. The park epoch ENDS at a retirement and stays ended after
/// the retirement is lifted, so the check is against the latest `worker_retired`, not whether a retirement is active.
pub(crate) fn parked_session_for_task(conn: &Connection, task_id: &str, exclude: Option<&str>) -> Result<Option<String>, StoreError> {
    let sql = format!(
        "SELECT s.id FROM sessions s
         WHERE s.task_id = ?1 AND s.process_state != 'live' AND s.role = 'worker' AND s.archived_at IS NULL AND s.resumability != 'dead'
           AND (?2 IS NULL OR s.id != ?2)
           AND {}
         ORDER BY s.created_at, s.rowid LIMIT 1",
        parked_clause("s")
    );
    Ok(conn.query_row(&sql, params![task_id, exclude], |row| row.get(0)).optional()?)
}

/// The one statement of the park epoch for the session aliased `alias`: a park, no later unpark or retirement, and no recycle successor.
fn parked_clause(alias: &str) -> String {
    let latest = |kind: &str| {
        format!("(SELECT seq FROM orchestration_events WHERE kind = '{kind}' AND worker_session_id = {alias}.id ORDER BY seq DESC LIMIT 1)")
    };
    let (parked, unparked, retired) = (latest("worker_parked"), latest("worker_unparked"), latest("worker_retired"));
    format!(
        "{parked} IS NOT NULL
           AND ({unparked} IS NULL OR {unparked} <= {parked})
           AND ({retired} IS NULL OR {retired} <= {parked})
           AND NOT EXISTS (SELECT 1 FROM sessions successor WHERE successor.recycled_from = {alias}.id)"
    )
}

/// Whether one worker is parked right now. TS: `isWorkerParked` (db.ts:9840). The same epoch rule as [`parked_session_for_task`], for one id and
/// whatever its process state or task: the latest park is not older than the latest unpark or retirement (by `seq`), and no recycle successor
/// owns the task. A boot recovery never resumes a parked worker and never archives one that was caught mid-park (decision e6277d9c).
pub(crate) fn is_worker_parked(conn: &Connection, session_id: &str) -> Result<bool, StoreError> {
    let sql = format!("SELECT EXISTS (SELECT 1 FROM sessions s WHERE s.id = ?1 AND {})", parked_clause("s"));
    Ok(conn.query_row(&sql, params![session_id], |row| row.get(0))?)
}

impl Store {
    pub async fn session_is_worker_parked(&self, session_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| is_worker_parked(conn, &session_id)).await
    }

    /// The parked worker holding `task_id` (see [`parked_session_for_task`]), for a start's claim facts.
    pub async fn parked_session_for_task(&self, task_id: String, exclude: Option<String>) -> Result<Option<String>, StoreError> {
        self.call(move |conn| parked_session_for_task(conn, &task_id, exclude.as_deref())).await
    }
}

#[cfg(test)]
mod tests;

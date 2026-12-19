//! Reads over the `orchestration_events` log keyed by manager, worker, task, kind, branch or op.
//!
//! TS: `resolveDispatcherSessionIds` (db.ts 8943), `listEvents` to `hasNudgedEventForLineageItems` (9225 to 9276) and
//! `listEventsForWorker` to `listEventsForSession` (9547 to 9738), with `toOrchestrationEvent`, `detailRepoKey`,
//! `latestEventSeqMapKey` and `workerEventPresenceKey`. The tail-poll reads and `hasWorkerEventKind` are in `events.rs`.
//!
//! Every query that reads a field of `detail_json` goes through SQLite's `json_extract`, which fails the query on a
//! malformed blob, as it does in TS. Every kind or id list is bound, never interpolated.

use std::collections::{HashMap, HashSet};

use loom_contract::event::OrchestrationEvent;
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params_from_iter, Connection, Params, Row};
use serde_json::Value;

use crate::repo::{exists, marks, query_all};
use crate::{Store, StoreError};

pub(crate) const COLUMNS: &str = "id, ts, manager_session_id, worker_session_id, task_id, kind, detail_json";

/// An event from the first seven of [`COLUMNS`]. An empty `detail_json` is no detail; a malformed one is an error, as
/// `JSON.parse` throws.
pub(crate) fn event(r: &Row<'_>) -> Result<OrchestrationEvent, StoreError> {
    let detail: Option<String> = r.get(6)?;
    Ok(OrchestrationEvent {
        id: r.get(0)?,
        ts: r.get(1)?,
        manager_session_id: r.get(2)?,
        worker_session_id: r.get(3)?,
        task_id: r.get(4)?,
        kind: r.get(5)?,
        detail: detail.filter(|d| !d.is_empty()).map(|d| serde_json::from_str(&d)).transpose()?,
    })
}

/// The events matching `tail`, the SQL after `FROM orchestration_events`.
pub(crate) fn query_events(conn: &Connection, tail: &str, params: impl Params) -> Result<Vec<OrchestrationEvent>, StoreError> {
    let mut stmt = conn.prepare(&format!("SELECT {COLUMNS} FROM orchestration_events {tail}"))?;
    let rows = stmt.query_map(params, |r| Ok(event(r)))?;
    rows.map(|r| r?).collect()
}

fn texts(items: &[String]) -> Vec<SqlValue> {
    items.iter().cloned().map(SqlValue::Text).collect()
}

fn text_at(r: &Row<'_>, index: usize) -> rusqlite::Result<Option<String>> {
    Ok(match r.get_ref(index)? {
        ValueRef::Text(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
        _ => None,
    })
}

/// A `json_extract` result read as a branch: `Some(None)` is SQL NULL (no branch), `Some(Some(_))` text, and `None` any other
/// type, which a text-keyed lookup cannot match and so the bulk maps skip.
fn branch_at(r: &Row<'_>, index: usize) -> rusqlite::Result<Option<Option<String>>> {
    Ok(match r.get_ref(index)? {
        ValueRef::Null => Some(None),
        ValueRef::Text(bytes) => Some(Some(String::from_utf8_lossy(bytes).into_owned())),
        _ => None,
    })
}

/// A manager's audit trail in chronological order.
pub(crate) fn for_manager(conn: &Connection, manager_session_id: &str) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(conn, "WHERE manager_session_id = ? ORDER BY ts, rowid", [manager_session_id])
}

/// The newest events of the given kinds across every manager, newest first. A worker's row must stay reachable once the
/// manager that filed it is gone (decision 43084723), so this never fans out per manager.
pub(crate) fn recent_by_kinds(conn: &Connection, kinds: &[String], limit: i64) -> Result<Vec<OrchestrationEvent>, StoreError> {
    let mut params = texts(kinds);
    params.push(SqlValue::Integer(limit));
    query_events(conn, &format!("WHERE kind IN ({}) ORDER BY ts DESC, rowid DESC LIMIT ?", marks(kinds.len())), params_from_iter(params))
}

pub(crate) fn latest_for_manager_by_kind(
    conn: &Connection,
    manager_session_id: &str,
    kind: &str,
) -> Result<Option<OrchestrationEvent>, StoreError> {
    Ok(query_events(conn, "WHERE manager_session_id = ? AND kind = ? ORDER BY ts DESC, rowid DESC LIMIT 1", [manager_session_id, kind])?
        .into_iter()
        .next())
}

/// The latest idle report or escalation of a manager with `seq` below `before_seq`: what precedes an event in that
/// manager's idle episode (decision 3d5fcd00, keyed on `seq`, never on the manager's state now).
pub(crate) fn latest_idle_episode_before(
    conn: &Connection,
    manager_session_id: &str,
    before_seq: i64,
) -> Result<Option<OrchestrationEvent>, StoreError> {
    Ok(query_events(
        conn,
        "WHERE manager_session_id = ?1 AND kind IN ('idle_report','idle_escalated') AND seq < ?2 ORDER BY seq DESC LIMIT 1",
        rusqlite::params![manager_session_id, before_seq],
    )?
    .into_iter()
    .next())
}

/// Whether a nudge already went out for this lineage and item set; a recorded-but-never-sent one does not count.
pub(crate) fn has_nudged_for_lineage_items(
    conn: &Connection,
    kind: &str,
    lineage_root_id: &str,
    items_key: &str,
) -> Result<bool, StoreError> {
    exists(
        conn,
        "SELECT 1 FROM orchestration_events WHERE kind = ? AND json_extract(detail_json, '$.lineageRootId') = ?
           AND json_extract(detail_json, '$.itemsKey') = ? AND json_extract(detail_json, '$.nudged') = 1 LIMIT 1",
        [kind, lineage_root_id, items_key],
    )
}

pub(crate) fn for_worker(conn: &Connection, worker_session_id: &str) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(conn, "WHERE worker_session_id = ? ORDER BY ts, rowid", [worker_session_id])
}

pub(crate) fn for_worker_kinds(
    conn: &Connection,
    worker_session_id: &str,
    kinds: &[String],
) -> Result<Vec<OrchestrationEvent>, StoreError> {
    if kinds.is_empty() {
        return Ok(vec![]);
    }
    let mut params = vec![SqlValue::Text(worker_session_id.into())];
    params.extend(texts(kinds));
    query_events(
        conn,
        &format!("WHERE worker_session_id = ? AND kind IN ({}) ORDER BY ts, rowid", marks(kinds.len())),
        params_from_iter(params),
    )
}

pub(crate) fn for_task_kind(conn: &Connection, task_id: &str, kind: &str) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(conn, "WHERE task_id = ? AND kind = ? ORDER BY ts, rowid", [task_id, kind])
}

/// Every event of `kind` whose `detail.branch` is `branch`, keyed by branch because a worker recycle mints a new session
/// id on the same branch.
pub(crate) fn for_branch(conn: &Connection, branch: &str, kind: &str) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(conn, "WHERE kind = ? AND json_extract(detail_json, '$.branch') = ? ORDER BY ts, rowid", [kind, branch])
}

/// Every event that touches a session, as its manager or as its worker, in the order they were appended. Deviation from TS `listEventsForSession` (db.ts:9881,
/// `ORDER BY ts, rowid`): the order decides which event is the latest of a kind, an episode boundary or an open alert, and a wall clock that steps back would
/// reorder those. `seq` never repeats and never goes back, and the migration backfills `seq = rowid` for older rows (migrate/additive.rs), so only a row
/// inserted by hand without one (a test's plant) lacks it; it sorts first, in rowid order. Card b9cb561b.
pub(crate) fn for_session(conn: &Connection, session_id: &str) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(conn, "WHERE manager_session_id = ?1 OR worker_session_id = ?1 ORDER BY seq, rowid", [session_id])
}

/// Every event stamped with a gate op's `opId`, oldest first.
pub(crate) fn gate_op_events(conn: &Connection, op_id: &str) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(conn, "WHERE json_extract(detail_json, '$.opId') = ? ORDER BY seq ASC", [op_id])
}

/// A row's `detail.repoKey`: `Some(None)` is the primary repo (absent, null or malformed), `None` a key that is not a
/// string, which matches no scope.
fn detail_repo_key(detail_json: Option<&str>) -> Option<Option<String>> {
    let parsed = detail_json.filter(|d| !d.is_empty()).and_then(|d| serde_json::from_str::<Value>(d).ok());
    match parsed.as_ref().and_then(|d| d.get("repoKey")) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(key)) => Some(Some(key.clone())),
        Some(_) => None,
    }
}

/// The key of [`latest_seq_map`]: the sentinels and the NUL keep a branch from ever aliasing a repo key.
pub fn seq_map_key(branch: &str, repo_key: Option<&str>) -> String {
    match repo_key {
        None => format!("\u{1}{branch}\u{0}"),
        Some(repo) => format!("\u{2}{branch}\u{0}{repo}"),
    }
}

/// The `seq` of the latest event of `kind` for a branch in one repo scope (`None` is the primary repo), `seq` being the
/// only total order (decision 9ac3a739).
pub(crate) fn latest_seq_for_branch(
    conn: &Connection,
    branch: &str,
    kind: &str,
    repo_key: Option<&str>,
) -> Result<Option<i64>, StoreError> {
    let rows = query_all(
        conn,
        "SELECT seq, detail_json FROM orchestration_events WHERE kind = ? AND json_extract(detail_json, '$.branch') = ? ORDER BY seq DESC",
        [kind, branch],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?)),
    )?;
    Ok(rows.into_iter().find(|(_, detail)| detail_repo_key(detail.as_deref()) == Some(repo_key.map(String::from))).map(|(seq, _)| seq))
}

/// [`latest_seq_for_branch`] for every branch at once, keyed by [`seq_map_key`]: boot reconcile builds it once rather
/// than asking per session (decision dd494a9b).
pub(crate) fn latest_seq_map(conn: &Connection, kind: &str) -> Result<HashMap<String, i64>, StoreError> {
    let rows = query_all(
        conn,
        "SELECT seq, detail_json, json_extract(detail_json, '$.branch') FROM orchestration_events WHERE kind = ? ORDER BY seq ASC",
        [kind],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?, text_at(r, 2)?)),
    )?;
    let mut map = HashMap::new();
    for (seq, detail, branch) in rows {
        let (Some(branch), Some(repo_key)) = (branch, detail_repo_key(detail.as_deref())) else { continue };
        map.insert(seq_map_key(&branch, repo_key.as_deref()), seq);
    }
    Ok(map)
}

/// One session's merge events, as [`worker_event_presence`] returns them.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct WorkerEventPresence {
    pub has_merge_request: bool,
    /// One [`presence_key`] per `merge_done`, so a check can name task and branch rather than a bare presence bit.
    pub merge_done_keys: HashSet<String>,
    pub has_merge_rejected: bool,
}

pub fn presence_key(task_id: Option<&str>, branch: Option<&str>) -> String {
    let part = |value: Option<&str>| value.map_or_else(|| "\u{1}".to_owned(), |v| format!("\u{2}{v}"));
    format!("{}\u{0}{}", part(task_id), part(branch))
}

/// The merge events of every worker, in one read. A miss means no merge event at all, never an error (decision c1161989).
pub(crate) fn worker_event_presence(conn: &Connection) -> Result<HashMap<String, WorkerEventPresence>, StoreError> {
    let rows = query_all(
        conn,
        "SELECT worker_session_id, task_id, kind, json_extract(detail_json, '$.branch') FROM orchestration_events
         WHERE kind IN ('merge_request', 'merge_done', 'merge_rejected') AND worker_session_id IS NOT NULL",
        [],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?, branch_at(r, 3)?)),
    )?;
    let mut map: HashMap<String, WorkerEventPresence> = HashMap::new();
    for (worker, task, kind, branch) in rows {
        let entry = map.entry(worker).or_default();
        match kind.as_str() {
            "merge_request" => entry.has_merge_request = true,
            "merge_done" => {
                if let Some(branch) = branch {
                    entry.merge_done_keys.insert(presence_key(task.as_deref(), branch.as_deref()));
                }
            }
            _ => entry.has_merge_rejected = true,
        }
    }
    Ok(map)
}

/// Every session id named as `detail.failedSuccessorId` on a `recycle_failed` event: the fact a failed recycle's nulled
/// `recycled_from` can no longer carry (decision 21b53e6a).
pub(crate) fn failed_recycle_successor_ids(conn: &Connection) -> Result<HashSet<String>, StoreError> {
    let ids = query_all(
        conn,
        "SELECT DISTINCT json_extract(detail_json, '$.failedSuccessorId') FROM orchestration_events
         WHERE kind = 'recycle_failed' AND json_extract(detail_json, '$.failedSuccessorId') IS NOT NULL",
        [],
        |r| text_at(r, 0),
    )?;
    Ok(ids.into_iter().flatten().collect())
}

/// Every distinct branch a batch or solo merge retained.
pub(crate) fn retained_branches(conn: &Connection) -> Result<Vec<String>, StoreError> {
    let branches = query_all(
        conn,
        "SELECT DISTINCT json_extract(detail_json, '$.branch') FROM orchestration_events
         WHERE kind IN ('batch_merge_branch_retained', 'merge_branch_retained')",
        [],
        |r| text_at(r, 0),
    )?;
    Ok(branches.into_iter().flatten().filter(|b| !b.is_empty()).collect())
}

/// The sessions that ever recorded an event of one of the kinds: one indexed read in place of walking every candidate's
/// history (card bf0b902c).
pub(crate) fn worker_ids_with_kind(conn: &Connection, kinds: &[String]) -> Result<Vec<String>, StoreError> {
    query_all(
        conn,
        &format!(
            "SELECT DISTINCT worker_session_id FROM orchestration_events WHERE kind IN ({}) AND worker_session_id IS NOT NULL",
            marks(kinds.len())
        ),
        params_from_iter(texts(kinds)),
        |r| r.get(0),
    )
}

/// Whether the latest `worker_retired` has not been lifted since, compared by `seq`, not by time (decision 4ee527d1).
pub(crate) fn is_worker_retirement_active(conn: &Connection, worker_session_id: &str) -> Result<bool, StoreError> {
    let latest = |kind: &str| -> Result<Option<i64>, StoreError> {
        let rows = query_all(
            conn,
            "SELECT seq FROM orchestration_events WHERE kind = ? AND worker_session_id = ? ORDER BY seq DESC LIMIT 1",
            [kind, worker_session_id],
            |r| r.get::<_, i64>(0),
        )?;
        Ok(rows.into_iter().next())
    };
    let Some(retired) = latest("worker_retired")? else { return Ok(false) };
    Ok(latest("worker_retirement_lifted")?.is_none_or(|lifted| lifted < retired))
}

/// The manager that dispatched each worker, from its `spawn_worker` event. A worker with none is absent and the caller
/// falls back to its parent (card af87a9ff: `parent_session_id` is a routing target, not provenance).
pub(crate) fn dispatcher_session_ids(conn: &Connection, worker_session_ids: &[String]) -> Result<HashMap<String, String>, StoreError> {
    if worker_session_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = query_all(
        conn,
        &format!(
            "SELECT worker_session_id, manager_session_id FROM orchestration_events WHERE kind = 'spawn_worker' AND worker_session_id IN ({})",
            marks(worker_session_ids.len())
        ),
        params_from_iter(texts(worker_session_ids)),
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    )?;
    Ok(rows.into_iter().collect())
}

impl Store {
    pub async fn events_for_manager(&self, manager_session_id: String) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| for_manager(conn, &manager_session_id)).await
    }

    pub async fn events_recent_by_kinds(&self, kinds: Vec<String>, limit: i64) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| recent_by_kinds(conn, &kinds, limit)).await
    }

    pub async fn events_latest_for_manager_by_kind(
        &self,
        manager_session_id: String,
        kind: String,
    ) -> Result<Option<OrchestrationEvent>, StoreError> {
        self.call(move |conn| latest_for_manager_by_kind(conn, &manager_session_id, &kind)).await
    }

    pub async fn events_latest_idle_episode_before(
        &self,
        manager_session_id: String,
        before_seq: i64,
    ) -> Result<Option<OrchestrationEvent>, StoreError> {
        self.call(move |conn| latest_idle_episode_before(conn, &manager_session_id, before_seq)).await
    }

    pub async fn events_has_nudged_for_lineage_items(
        &self,
        kind: String,
        lineage_root_id: String,
        items_key: String,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| has_nudged_for_lineage_items(conn, &kind, &lineage_root_id, &items_key)).await
    }

    pub async fn events_for_worker(&self, worker_session_id: String) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| for_worker(conn, &worker_session_id)).await
    }

    pub async fn events_for_worker_kinds(
        &self,
        worker_session_id: String,
        kinds: Vec<String>,
    ) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| for_worker_kinds(conn, &worker_session_id, &kinds)).await
    }

    pub async fn events_for_task_kind(&self, task_id: String, kind: String) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| for_task_kind(conn, &task_id, &kind)).await
    }

    pub async fn events_for_branch(&self, branch: String, kind: String) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| for_branch(conn, &branch, &kind)).await
    }

    pub async fn events_for_session(&self, session_id: String) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| for_session(conn, &session_id)).await
    }

    pub async fn events_for_gate_op(&self, op_id: String) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| gate_op_events(conn, &op_id)).await
    }

    pub async fn events_latest_seq_for_branch(
        &self,
        branch: String,
        kind: String,
        repo_key: Option<String>,
    ) -> Result<Option<i64>, StoreError> {
        self.call(move |conn| latest_seq_for_branch(conn, &branch, &kind, repo_key.as_deref())).await
    }

    pub async fn events_latest_seq_map(&self, kind: String) -> Result<HashMap<String, i64>, StoreError> {
        self.call(move |conn| latest_seq_map(conn, &kind)).await
    }

    pub async fn events_worker_presence(&self) -> Result<HashMap<String, WorkerEventPresence>, StoreError> {
        self.call(worker_event_presence).await
    }

    pub async fn events_failed_recycle_successor_ids(&self) -> Result<HashSet<String>, StoreError> {
        self.call(failed_recycle_successor_ids).await
    }

    pub async fn events_retained_branches(&self) -> Result<Vec<String>, StoreError> {
        self.call(retained_branches).await
    }

    pub async fn events_worker_ids_with_kind(&self, kinds: Vec<String>) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| worker_ids_with_kind(conn, &kinds)).await
    }

    pub async fn events_is_worker_retirement_active(&self, worker_session_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| is_worker_retirement_active(conn, &worker_session_id)).await
    }

    pub async fn events_dispatcher_session_ids(&self, worker_session_ids: Vec<String>) -> Result<HashMap<String, String>, StoreError> {
        self.call(move |conn| dispatcher_session_ids(conn, &worker_session_ids)).await
    }
}

#[cfg(test)]
mod tests;

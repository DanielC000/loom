//! The durable tombstone of a gate, merge or deploy op. TS: `Db.insertPendingGateOp` .. `findPendingGateOpByOpId` (db.ts 10988-11107) and
//! `toPendingGateOp` (3219).
//!
//! A row is minted `pending` and leaves that state exactly once: `settled` (with the verdict), `evicted-dead-owner` (the owning manager is gone;
//! nobody will be told the outcome) or `orphaned-by-restart` (a daemon death found it at boot). The three transitions are claims: each is one
//! `UPDATE ... WHERE state = 'pending'` and answers whether this call made the transition, so a late settle of an op the boot sweep already
//! orphaned can never overwrite that state. TS does the same job with an identity guard in the in-memory registry and an unconditional
//! `UPDATE`; the row-level guard is the same rule enforced where the state lives.

use rusqlite::{params, Connection, Row};
use serde_json::Value;

use crate::repo::{flag, json_or_null, json_text, marks, query_all};
use crate::{Store, StoreError};

/// Ids per `IN (...)` query: well under SQLite's host-parameter ceiling.
const ID_CHUNK: usize = 300;

/// The shortest id prefix that resolves, the short id Loom shows everywhere.
const MIN_ID_PREFIX_LEN: usize = 8;

#[derive(Clone, Debug, PartialEq)]
pub struct PendingGateOpRow {
    pub op_id: String,
    pub kind: String,
    pub key: String,
    pub owner_session_id: String,
    pub project_id: Option<String>,
    pub task_id: Option<String>,
    pub branch: Option<String>,
    pub started_at: String,
    pub state: String,
    pub surfaced_pending: bool,
    pub verdict: Option<String>,
    /// The stored payload; a missing or unreadable one reads as `Value::Null`, never an error.
    pub verdict_payload: Value,
}

/// What an op settled with. A payload of `Value::Null` stores no payload.
#[derive(Clone, Debug, PartialEq)]
pub struct Verdict {
    pub kind: String,
    pub payload: Value,
}

/// The answer of an id or id-prefix lookup.
#[derive(Clone, Debug, PartialEq)]
pub enum OpLookup {
    Found(Box<PendingGateOpRow>),
    Ambiguous(Vec<String>),
    None,
}

/// Which candidate rows a lookup may see; applied in SQL, before the prefix is resolved, so a stranger learns nothing about another scope.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OpScope {
    pub owner_session_id: Option<String>,
    pub project_id: Option<String>,
}

fn op(row: &Row<'_>) -> rusqlite::Result<PendingGateOpRow> {
    Ok(PendingGateOpRow {
        op_id: row.get("op_id")?,
        kind: row.get("kind")?,
        key: row.get("key")?,
        owner_session_id: row.get("owner_session_id")?,
        project_id: row.get("project_id")?,
        task_id: row.get("task_id")?,
        branch: row.get("branch")?,
        started_at: row.get("started_at")?,
        state: row.get("state")?,
        surfaced_pending: row.get::<_, i64>("surfaced_pending")? != 0,
        verdict: row.get("verdict")?,
        verdict_payload: json_or_null(row.get("verdict_payload_json")?),
    })
}

/// Mints the row at op-mint time. A re-mint of the same op id refreshes the identity columns and leaves `state`, `surfaced_pending` and the
/// verdict as they are.
pub(crate) fn insert(conn: &Connection, row: &PendingGateOpRow) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO pending_gate_ops (op_id, kind, key, owner_session_id, project_id, task_id, branch, started_at, state, surfaced_pending)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(op_id) DO UPDATE SET kind = excluded.kind, key = excluded.key, owner_session_id = excluded.owner_session_id,
           project_id = excluded.project_id, task_id = excluded.task_id, branch = excluded.branch, started_at = excluded.started_at",
        params![
            row.op_id,
            row.kind,
            row.key,
            row.owner_session_id,
            row.project_id,
            row.task_id,
            row.branch,
            row.started_at,
            row.state,
            flag(row.surfaced_pending)
        ],
    )?;
    Ok(())
}

/// Records that a caller was told the op is pending.
pub(crate) fn mark_surfaced(conn: &Connection, op_id: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE pending_gate_ops SET surfaced_pending = 1 WHERE op_id = ?1", [op_id])?;
    Ok(())
}

fn leave_pending(conn: &Connection, op_id: &str, state: &str) -> Result<bool, StoreError> {
    Ok(conn.execute("UPDATE pending_gate_ops SET state = ?1 WHERE op_id = ?2 AND state = 'pending'", params![state, op_id])? > 0)
}

/// Settles a pending op, with the verdict when there is one. `true` when this call made the transition.
pub(crate) fn settle(conn: &Connection, op_id: &str, verdict: Option<&Verdict>) -> Result<bool, StoreError> {
    let Some(verdict) = verdict else { return leave_pending(conn, op_id, "settled") };
    let changed = conn.execute(
        "UPDATE pending_gate_ops SET state = 'settled', verdict = ?1, verdict_payload_json = ?2 WHERE op_id = ?3 AND state = 'pending'",
        params![verdict.kind, json_text(&verdict.payload), op_id],
    )?;
    Ok(changed > 0)
}

/// An op whose owning manager is gone and was force-evicted. Not a verdict: nobody will learn the real outcome.
pub(crate) fn evict_dead_owner(conn: &Connection, op_id: &str) -> Result<bool, StoreError> {
    leave_pending(conn, op_id, "evicted-dead-owner")
}

/// An op the boot sweep found still pending after a daemon death.
pub(crate) fn mark_orphaned(conn: &Connection, op_id: &str) -> Result<bool, StoreError> {
    leave_pending(conn, op_id, "orphaned-by-restart")
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<PendingGateOpRow>, StoreError> {
    query_all(conn, "SELECT * FROM pending_gate_ops", [], op)
}

/// The rows that exist among `op_ids`; an id with no row is absent from the answer, never an error.
pub(crate) fn list_by_op_ids(conn: &Connection, op_ids: &[String]) -> Result<Vec<PendingGateOpRow>, StoreError> {
    let mut rows = Vec::new();
    for chunk in op_ids.chunks(ID_CHUNK) {
        let sql = format!("SELECT * FROM pending_gate_ops WHERE op_id IN ({})", marks(chunk.len()));
        rows.extend(query_all(conn, &sql, rusqlite::params_from_iter(chunk), op)?);
    }
    Ok(rows)
}

/// Pending rows minted strictly before `before_instant` that a caller was told about: the boot sweep owes each a synthetic failure nudge.
pub(crate) fn list_surfaced_pending(conn: &Connection, before_instant: &str) -> Result<Vec<PendingGateOpRow>, StoreError> {
    query_all(
        conn,
        "SELECT * FROM pending_gate_ops WHERE surfaced_pending = 1 AND state = 'pending' AND started_at < ?1",
        [before_instant],
        op,
    )
}

/// The complement: pending rows nobody was told about, which are owed no nudge.
pub(crate) fn list_unsurfaced_pending(conn: &Connection, before_instant: &str) -> Result<Vec<PendingGateOpRow>, StoreError> {
    query_all(
        conn,
        "SELECT * FROM pending_gate_ops WHERE surfaced_pending = 0 AND state = 'pending' AND started_at < ?1",
        [before_instant],
        op,
    )
}

/// An exact op id always wins; otherwise a reference of at least eight characters resolves when exactly one candidate starts with it. The scope
/// narrows the candidate set in SQL first.
pub(crate) fn find_by_op_id(conn: &Connection, reference: &str, scope: &OpScope) -> Result<OpLookup, StoreError> {
    let mut clauses = Vec::new();
    let mut args: Vec<&str> = Vec::new();
    if let Some(owner) = &scope.owner_session_id {
        clauses.push("owner_session_id = ?");
        args.push(owner);
    }
    if let Some(project) = &scope.project_id {
        clauses.push("project_id = ?");
        args.push(project);
    }
    let filter = if clauses.is_empty() { String::new() } else { format!(" WHERE {}", clauses.join(" AND ")) };
    let rows = query_all(conn, &format!("SELECT * FROM pending_gate_ops{filter}"), rusqlite::params_from_iter(args), op)?;
    if let Some(exact) = rows.iter().find(|row| row.op_id == reference) {
        return Ok(OpLookup::Found(Box::new(exact.clone())));
    }
    if reference.encode_utf16().count() < MIN_ID_PREFIX_LEN {
        return Ok(OpLookup::None);
    }
    let mut matches: Vec<PendingGateOpRow> = rows.into_iter().filter(|row| row.op_id.starts_with(reference)).collect();
    Ok(match matches.len() {
        0 => OpLookup::None,
        1 => OpLookup::Found(Box::new(matches.remove(0))),
        _ => OpLookup::Ambiguous(matches.into_iter().map(|row| row.op_id).collect()),
    })
}

impl Store {
    pub async fn pending_gate_op_insert(&self, row: PendingGateOpRow) -> Result<(), StoreError> {
        self.call(move |conn| insert(conn, &row)).await
    }

    pub async fn pending_gate_op_mark_surfaced(&self, op_id: String) -> Result<(), StoreError> {
        self.call(move |conn| mark_surfaced(conn, &op_id)).await
    }

    /// `true` when this call settled the op; `false` when it had already left `pending`, and the caller must not announce a settlement.
    pub async fn pending_gate_op_settle(&self, op_id: String, verdict: Option<Verdict>) -> Result<bool, StoreError> {
        self.call(move |conn| settle(conn, &op_id, verdict.as_ref())).await
    }

    pub async fn pending_gate_op_evict_dead_owner(&self, op_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| evict_dead_owner(conn, &op_id)).await
    }

    pub async fn pending_gate_op_mark_orphaned(&self, op_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| mark_orphaned(conn, &op_id)).await
    }

    pub async fn pending_gate_op_list(&self) -> Result<Vec<PendingGateOpRow>, StoreError> {
        self.call(list).await
    }

    pub async fn pending_gate_op_list_by_op_ids(&self, op_ids: Vec<String>) -> Result<Vec<PendingGateOpRow>, StoreError> {
        self.call(move |conn| list_by_op_ids(conn, &op_ids)).await
    }

    pub async fn pending_gate_op_list_surfaced_pending(&self, before_instant: String) -> Result<Vec<PendingGateOpRow>, StoreError> {
        self.call(move |conn| list_surfaced_pending(conn, &before_instant)).await
    }

    pub async fn pending_gate_op_list_unsurfaced_pending(&self, before_instant: String) -> Result<Vec<PendingGateOpRow>, StoreError> {
        self.call(move |conn| list_unsurfaced_pending(conn, &before_instant)).await
    }

    pub async fn pending_gate_op_find(&self, reference: String, scope: OpScope) -> Result<OpLookup, StoreError> {
        self.call(move |conn| find_by_op_id(conn, &reference, &scope)).await
    }
}

#[cfg(test)]
mod tests;

//! The per-call MCP log: identity and shape of every call, trimmed per session and pruned by age.
//!
//! TS: `insertMcpCalls`, `listMcpCalls`, `pruneMcpCalls` (db.ts 8029 to 8068). The table's later columns are added by
//! the migration, so a pre-existing row reads NULL ("not tracked") there.

use loom_contract::mcp_call::McpCall;
use rusqlite::{params, Connection};

use crate::repo::{in_tx, query_all};
use crate::{Store, StoreError};

#[derive(Debug, Clone, PartialEq)]
pub struct NewMcpCall {
    pub session_id: String,
    pub router: String,
    pub tool: String,
    pub started_at: f64,
    pub duration_ms: f64,
    pub outcome: String,
    pub err_class: Option<String>,
    pub attribution: Option<String>,
    pub agent_id: Option<String>,
    pub agent_type: Option<String>,
}

/// Inserts the batch, then trims each touched session to its newest `per_session_cap` rows, in one transaction. The
/// start time is truncated and the duration rounded and floored at zero, as the TS recorder does.
pub(crate) fn insert_mcp_calls(conn: &Connection, rows: &[NewMcpCall], per_session_cap: i64) -> Result<(), StoreError> {
    if rows.is_empty() {
        return Ok(());
    }
    in_tx(conn, |tx| {
        let mut insert = tx.prepare(
            "INSERT INTO mcp_call_log (session_id, router, tool, started_at, duration_ms, outcome, err_class, attribution, agent_id, agent_type)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )?;
        let mut touched: Vec<&str> = Vec::new();
        for r in rows {
            insert.execute(params![
                r.session_id,
                r.router,
                r.tool,
                r.started_at.trunc() as i64,
                r.duration_ms.round().max(0.0) as i64,
                r.outcome,
                r.err_class,
                r.attribution,
                r.agent_id,
                r.agent_type
            ])?;
            if !touched.contains(&r.session_id.as_str()) {
                touched.push(&r.session_id);
            }
        }
        for session in touched {
            tx.execute(
                "DELETE FROM mcp_call_log WHERE session_id = ?1
                   AND id <= COALESCE((SELECT id FROM mcp_call_log WHERE session_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2), 0)",
                params![session, per_session_cap],
            )?;
        }
        Ok(())
    })
}

/// Newest-first page of one session's recorded calls.
pub(crate) fn list_mcp_calls(conn: &Connection, session_id: &str, limit: i64) -> Result<Vec<McpCall>, StoreError> {
    query_all(
        conn,
        "SELECT id, router, tool, started_at, duration_ms, outcome, err_class, attribution, agent_id, agent_type
         FROM mcp_call_log WHERE session_id = ? ORDER BY id DESC LIMIT ?",
        params![session_id, limit],
        |r| {
            Ok(McpCall {
                id: r.get(0)?,
                router: r.get(1)?,
                tool: r.get(2)?,
                started_at: r.get(3)?,
                duration_ms: r.get(4)?,
                outcome: r.get(5)?,
                err_class: r.get(6)?,
                attribution: r.get(7)?,
                agent_id: r.get(8)?,
                agent_type: r.get(9)?,
            })
        },
    )
}

/// Drops calls that started before `older_than_ms`. Returns the rows removed.
pub(crate) fn prune_mcp_calls(conn: &Connection, older_than_ms: i64) -> Result<usize, StoreError> {
    Ok(conn.execute("DELETE FROM mcp_call_log WHERE started_at < ?", [older_than_ms])?)
}

impl Store {
    pub async fn mcp_calls_insert(&self, rows: Vec<NewMcpCall>, per_session_cap: i64) -> Result<(), StoreError> {
        self.call(move |conn| insert_mcp_calls(conn, &rows, per_session_cap)).await
    }

    pub async fn mcp_calls_list(&self, session_id: String, limit: i64) -> Result<Vec<McpCall>, StoreError> {
        self.call(move |conn| list_mcp_calls(conn, &session_id, limit)).await
    }

    pub async fn mcp_calls_prune(&self, older_than_ms: i64) -> Result<usize, StoreError> {
        self.call(move |conn| prune_mcp_calls(conn, older_than_ms)).await
    }
}

#[cfg(test)]
mod tests;

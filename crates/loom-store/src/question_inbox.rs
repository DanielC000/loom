//! The Request reads that join another aggregate. TS: `Db.listQuestionsForAudit` (db.ts:12238), `Db.listOpenQuestions` (db.ts:12296),
//! `Db.getQuestionInboxItem` (db.ts:12350) and `toQuestionInboxItem` (db.ts:14006).
//!
//! The ORDER BY is TS's, `created_at DESC` with no tiebreak, so two Requests filed in the same millisecond come back in whatever order SQLite yields.
//! Every join is a LEFT JOIN: a Request whose session, agent, project or card is gone still lists, with a `?` name.

use rusqlite::{Connection, OptionalExtension, Row};

use crate::questions::{question, QuestionRow};
use crate::repo::query_all;
use crate::{Store, StoreError};

/// The audit read's filters, all optional and ANDed. As in TS, an empty string is no filter (JS truthiness), and an explicit `state` wins over
/// `exclude_consumed`.
#[derive(Debug, Clone, Default)]
pub struct AuditFilter {
    pub project_id: Option<String>,
    pub state: Option<String>,
    pub kind: Option<String>,
    pub since: Option<String>,
    pub agent_id: Option<String>,
    pub exclude_consumed: bool,
}

/// A Request with the agent of its routed session. `stale`: still pending while that session is neither live nor starting, recomputed on every read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuestionAudit {
    pub row: QuestionRow,
    pub agent_id: Option<String>,
    pub stale: bool,
}

/// A Request with the display fields the inbox shows. The name is the FILER's (`filed_by_session_id`, immutable, @decision 24a8b8c3); live and
/// orphaned describe the session the Request is routed to now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuestionInboxItem {
    pub row: QuestionRow,
    pub agent_name: String,
    pub project_name: String,
    pub session_live: bool,
    pub session_orphaned: bool,
    pub linked_task_column_key: Option<String>,
    pub linked_task_title: Option<String>,
}

fn is_live(process_state: Option<&str>) -> bool {
    matches!(process_state, Some("live" | "starting"))
}

fn present(v: &Option<String>) -> Option<&str> {
    v.as_deref().filter(|s| !s.is_empty())
}

const NOT_TERMINAL_OR_UNDISMISSED_NOTICE: &str =
    "(q.state NOT IN ('consumed','cancelled','notice') OR (q.state = 'notice' AND q.dismissed_at IS NULL))";

pub(crate) fn audit(conn: &Connection, filter: &AuditFilter) -> Result<Vec<QuestionAudit>, StoreError> {
    let mut clauses = Vec::new();
    let mut params: Vec<&str> = Vec::new();
    if let Some(project) = present(&filter.project_id) {
        clauses.push("q.project_id = ?");
        params.push(project);
    }
    if let Some(state) = present(&filter.state) {
        clauses.push("q.state = ?");
        params.push(state);
    } else if filter.exclude_consumed {
        clauses.push(NOT_TERMINAL_OR_UNDISMISSED_NOTICE);
    }
    if let Some(kind) = present(&filter.kind) {
        clauses.push("q.type = ?");
        params.push(kind);
    }
    if let Some(since) = present(&filter.since) {
        clauses.push("q.created_at >= ?");
        params.push(since);
    }
    if let Some(agent) = present(&filter.agent_id) {
        clauses.push("s.agent_id = ?");
        params.push(agent);
    }
    let where_clause = if clauses.is_empty() { String::new() } else { format!("WHERE {}", clauses.join(" AND ")) };
    query_all(
        conn,
        &format!(
            "SELECT q.*, s.agent_id AS joined_agent_id, s.process_state AS joined_process_state FROM questions q
             LEFT JOIN sessions s ON s.id = q.session_id
             {where_clause} ORDER BY q.created_at DESC"
        ),
        rusqlite::params_from_iter(params),
        |r| {
            let row = question(r)?;
            let live = is_live(r.get::<_, Option<String>>("joined_process_state")?.as_deref());
            Ok(QuestionAudit { stale: row.state == "pending" && !live, agent_id: r.get("joined_agent_id")?, row })
        },
    )
}

const INBOX_SELECT: &str = "SELECT q.*, a.name AS agent_name, p.name AS project_name, s.process_state AS session_process_state,
              s.resumability AS session_resumability, t.column_key AS linked_task_column_key, t.title AS linked_task_title
       FROM questions q
       LEFT JOIN sessions s ON q.session_id = s.id
       LEFT JOIN sessions fs ON q.filed_by_session_id = fs.id
       LEFT JOIN agents a ON fs.agent_id = a.id
       LEFT JOIN projects p ON q.project_id = p.id
       LEFT JOIN tasks t ON q.task_id = t.id";

fn inbox_item(r: &Row<'_>) -> rusqlite::Result<QuestionInboxItem> {
    let process_state: Option<String> = r.get("session_process_state")?;
    let resumability: Option<String> = r.get("session_resumability")?;
    Ok(QuestionInboxItem {
        row: question(r)?,
        agent_name: r.get::<_, Option<String>>("agent_name")?.unwrap_or_else(|| "?".to_owned()),
        project_name: r.get::<_, Option<String>>("project_name")?.unwrap_or_else(|| "?".to_owned()),
        session_live: is_live(process_state.as_deref()),
        session_orphaned: process_state.is_none() || resumability.as_deref() == Some("dead"),
        linked_task_column_key: r.get("linked_task_column_key")?,
        linked_task_title: r.get("linked_task_title")?,
    })
}

/// Newest first. By default the Requests a human can act on (pending, answered) and every notice not yet dismissed; with `include_consumed` every state.
pub(crate) fn inbox_list(conn: &Connection, include_consumed: bool) -> Result<Vec<QuestionInboxItem>, StoreError> {
    let where_clause = if include_consumed {
        "q.state IN ('pending','answered','consumed','cancelled','notice')"
    } else {
        "q.state IN ('pending','answered') OR (q.state = 'notice' AND q.dismissed_at IS NULL)"
    };
    query_all(conn, &format!("{INBOX_SELECT} WHERE {where_clause} ORDER BY q.created_at DESC"), [], inbox_item)
}

/// One Request in any state.
pub(crate) fn inbox_get(conn: &Connection, id: &str) -> Result<Option<QuestionInboxItem>, StoreError> {
    Ok(conn.query_row(&format!("{INBOX_SELECT} WHERE q.id = ?"), [id], inbox_item).optional()?)
}

impl Store {
    pub async fn question_audit_list(&self, filter: AuditFilter) -> Result<Vec<QuestionAudit>, StoreError> {
        self.call(move |conn| audit(conn, &filter)).await
    }

    pub async fn question_inbox_list(&self, include_consumed: bool) -> Result<Vec<QuestionInboxItem>, StoreError> {
        self.call(move |conn| inbox_list(conn, include_consumed)).await
    }

    pub async fn question_inbox_get(&self, id: String) -> Result<Option<QuestionInboxItem>, StoreError> {
        self.call(move |conn| inbox_get(conn, &id)).await
    }
}

#[cfg(test)]
mod tests;

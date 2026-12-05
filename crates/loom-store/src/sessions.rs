//! The sessions aggregate.

use loom_contract::session::{Session, SessionListItem};
use rusqlite::Params;
use rusqlite::{Connection, OptionalExtension, Row};
use serde_json::Value;

use crate::profiles::codex_provider;
use crate::StoreError;

/// A malformed or absent JSON list reads as empty, never as "all".
fn json_list<T: serde::de::DeserializeOwned>(raw: Option<String>) -> Vec<T> {
    raw.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

pub(crate) fn session(r: &Row<'_>) -> Result<Session, StoreError> {
    let flag = |col: &str| -> rusqlite::Result<bool> { Ok(r.get::<_, Option<i64>>(col)? == Some(1)) };
    Ok(Session {
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        agent_id: r.get("agent_id")?,
        engine_session_id: r.get("engine_session_id")?,
        title: r.get("title")?,
        reached_ready_at: r.get("reached_ready_at")?,
        cwd: r.get("cwd")?,
        process_state: r.get("process_state")?,
        resumability: r.get("resumability")?,
        busy: flag("busy")?,
        created_at: r.get("created_at")?,
        last_activity: r.get("last_activity")?,
        last_error: r.get("last_error")?,
        role: r.get("role")?,
        browser_testing: flag("browser_testing")?,
        document_conversion: flag("document_conversion")?,
        restricted_tools: flag("restricted_tools")?,
        no_commit: flag("no_commit")?,
        skills: r.get::<_, Option<String>>("skills")?.and_then(|s| serde_json::from_str(&s).ok()),
        connections: json_list(r.get("connections")?),
        vault_write: flag("vault_write")?,
        companion_lead_mode: flag("companion_lead_mode")?,
        scheduled_spawn: flag("scheduled_spawn")?,
        capabilities: json_list::<Value>(r.get("capabilities")?),
        harness: r.get("harness")?,
        codex_provider: codex_provider(r.get("codex_provider")?),
        parent_session_id: r.get("parent_session_id")?,
        task_id: r.get("task_id")?,
        worktree_path: r.get("worktree_path")?,
        branch: r.get("branch")?,
        review_base_sha: r.get("review_base_sha")?,
        cut_base_sha: r.get("cut_base_sha")?,
        review_of_task_id: r.get("review_of_task_id")?,
        repo_key: r.get("repo_key")?,
        gen: r.get::<_, Option<i64>>("gen")?.unwrap_or(0),
        recycled_from: r.get("recycled_from")?,
        ctx_input_tokens: r.get("ctx_input_tokens")?,
        ctx_turns: r.get("ctx_turns")?,
        turn_seq: r.get::<_, Option<i64>>("turn_seq")?.unwrap_or(0),
        ctx_updated_at: r.get("ctx_updated_at")?,
        model: r.get("model")?,
        rate_limited_until: r.get("rate_limited_until")?,
        rate_limit_deadline: r.get("rate_limit_deadline")?,
        rate_limit_bailed_at: r.get("rate_limit_bailed_at")?,
        context_exhausted_at: r.get("context_exhausted_at")?,
        archived_at: r.get("archived_at")?,
        forced_plain: r.get::<_, Option<i64>>("forced_plain")?.map(|v| v == 1),
    })
}

fn item(r: &Row<'_>) -> Result<SessionListItem, StoreError> {
    Ok(SessionListItem { session: session(r)?, project_name: r.get("project_name")?, agent_name: r.get("agent_name")? })
}

/// The session rows matching `condition` (the SQL after `WHERE`), in table order.
pub(crate) fn query(conn: &Connection, condition: &str, params: impl Params) -> Result<Vec<Session>, StoreError> {
    let mut stmt = conn.prepare(&format!("SELECT * FROM sessions WHERE {condition}"))?;
    let rows = stmt.query_map(params, |r| Ok(session(r)))?;
    rows.map(|r| r?).collect()
}

/// The session rows with their project and agent names, for the SQL after the joins (`WHERE ...`, `ORDER BY ...`).
pub(crate) fn query_items(conn: &Connection, tail: &str, params: impl Params) -> Result<Vec<SessionListItem>, StoreError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT s.*, p.name AS project_name, a.name AS agent_name
         FROM sessions s JOIN projects p ON s.project_id = p.id JOIN agents a ON s.agent_id = a.id {tail}"
    ))?;
    let rows = stmt.query_map(params, |r| Ok(item(r)))?;
    rows.map(|r| r?).collect()
}

/// Every non-archived session across projects, most recently active first.
pub(crate) fn list_all(conn: &Connection) -> Result<Vec<SessionListItem>, StoreError> {
    query_items(conn, "WHERE s.archived_at IS NULL ORDER BY s.last_activity DESC", [])
}

/// The project of a session that mounts the task tools: every role but `run`.
pub(crate) fn project_of(conn: &Connection, session_id: &str) -> Result<Option<String>, StoreError> {
    let found = conn
        .query_row("SELECT project_id, role FROM sessions WHERE id = ?1", [session_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .optional()?;
    Ok(found.filter(|(_, role)| role.as_deref() != Some("run")).map(|(project, _)| project))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db_with_session(role: Option<&str>) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", false).unwrap();
        conn.execute_batch(include_str!("../../../judge/fixtures/slice/schema.sql")).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, role) VALUES ('s', 'p', 'a', '', 't', 't', ?1)",
            [role],
        )
        .unwrap();
        conn
    }

    #[test]
    fn a_pinned_codex_provider_reads_and_a_malformed_one_reads_as_the_sentinel() {
        use crate::testing::{mem, seed_session};
        use loom_contract::agent::CodexProvider;

        let conn = mem();
        seed_session(&conn, "pinned", &[("codex_provider", r#"{"id":"x","baseUrl":"https://h"}"#), ("process_state", "live")]);
        seed_session(&conn, "bad", &[("codex_provider", "oops")]);
        seed_session(&conn, "empty", &[("codex_provider", "")]);
        seed_session(&conn, "none", &[]);
        let provider = |id: &str| query(&conn, "id = ?1", [id]).unwrap().remove(0).codex_provider;
        assert_eq!(provider("pinned"), Some(CodexProvider { id: "x".into(), base_url: Some("https://h".into()), connection_id: None }));
        assert_eq!(provider("bad"), Some(CodexProvider::malformed()));
        assert_eq!((provider("empty"), provider("none")), (None, None));
        assert_eq!(query(&conn, "1 = 1", []).unwrap().len(), 4, "one pinned row no longer fails every read");
        let json = serde_json::to_value(query(&conn, "id = 'pinned'", []).unwrap().remove(0)).unwrap();
        assert_eq!(json["codexProvider"]["baseUrl"], "https://h");
        assert!(serde_json::to_value(query(&conn, "id = 'none'", []).unwrap().remove(0)).unwrap().get("codexProvider").is_none());
    }

    #[test]
    fn a_session_resolves_to_its_project_unless_it_is_a_run_session() {
        for role in [None, Some("worker"), Some("manager")] {
            assert_eq!(project_of(&db_with_session(role), "s").unwrap().as_deref(), Some("p"), "{role:?}");
        }
        assert_eq!(project_of(&db_with_session(Some("run")), "s").unwrap(), None, "a run session mounts no task tools");
        assert_eq!(project_of(&db_with_session(None), "nope").unwrap(), None);
    }
}

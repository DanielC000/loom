//! The agent row: reads, the partial edit, the connection-grant add-one and the delete cascade.
//!
//! TS: `listAgents`, `listAllAgents`, `getAgent`, `insertAgent`, `updateAgent`, `addAgentConnection`, `deleteAgent`,
//! `countLiveSessionsForAgent` (db.ts 6738 to 6871). `validateEndpointAllowlist` is `non_endpoint_agent`, used only by the
//! API-key writes (`api_keys.rs`), which must run it in their own closure.
//!
//! The TS methods that tell the web a session or the inbox changed (`notifySessionChanged`, `notifyQuestionsChanged`)
//! have no counterpart here: the store returns what changed (`AgentDeleted`, the `name_changed` flag) and the caller
//! emits.

pub use loom_contract::agent::AgentPatch;
use loom_contract::agent::{Agent, AgentListItem};
use loom_contract::control_chars::strip_control_chars;
use loom_contract::maybe::Maybe;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};
use serde_json::Value;

use crate::cascade::{session_cascade, DURABLE_AUDIT_EVENT_KINDS};
use crate::repo::{flag, in_tx, json_column, query_all, Sets};
use crate::{Store, StoreError};

pub(crate) fn agent(r: &Row<'_>) -> rusqlite::Result<Agent> {
    Ok(Agent {
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        name: r.get("name")?,
        startup_prompt: r.get("startup_prompt")?,
        position: r.get("position")?,
        profile_id: r.get("profile_id")?,
        endpoint: r.get::<_, Option<i64>>("endpoint")? == Some(1),
        io_schema: json_column(r.get("io_schema")?, || Value::Null),
        connections: json_column(r.get("connections")?, Vec::new),
        capabilities: json_column(r.get("capabilities")?, Vec::new),
    })
}

pub(crate) fn list(conn: &Connection, project_id: &str) -> Result<Vec<Agent>, StoreError> {
    query_all(conn, "SELECT * FROM agents WHERE project_id = ? ORDER BY position", [project_id], agent)
}

pub(crate) fn list_all(conn: &Connection) -> Result<Vec<AgentListItem>, StoreError> {
    query_all(
        conn,
        "SELECT a.*, p.name AS project_name FROM agents a JOIN projects p ON a.project_id = p.id ORDER BY p.name, a.position",
        [],
        |r| Ok(AgentListItem { agent: agent(r)?, project_name: r.get("project_name")? }),
    )
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<Agent>, StoreError> {
    Ok(conn.query_row("SELECT * FROM agents WHERE id = ?", [id], agent).optional()?)
}

fn json_text<T: serde::Serialize>(value: &T) -> Result<String, StoreError> {
    Ok(serde_json::to_string(value)?)
}

/// Decision e7dabf95: the startup prompt is STRIPPED of control bytes, never refused, because seeding and cloning run at
/// boot and must not fail.
pub(crate) fn insert(conn: &Connection, a: &Agent) -> Result<(), StoreError> {
    let Agent { id, project_id, name, startup_prompt, position, profile_id, endpoint, io_schema, connections, capabilities } = a;
    let io_schema = if io_schema.is_null() { None } else { Some(json_text(io_schema)?) };
    conn.execute(
        "INSERT INTO agents (id, project_id, name, startup_prompt, position, profile_id, endpoint, io_schema, connections, capabilities)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            project_id,
            name,
            strip_control_chars(startup_prompt),
            position,
            profile_id,
            flag(*endpoint),
            io_schema,
            json_text(connections)?,
            json_text(capabilities)?,
        ],
    )?;
    Ok(())
}

/// True when the name was part of the patch, which is when TS tells the inbox (its rows join the filing agent's name).
pub(crate) fn update(conn: &Connection, id: &str, patch: &AgentPatch) -> Result<bool, StoreError> {
    let mut sets = Sets::default();
    sets.set_opt("name", patch.name.clone())
        .set_opt("startup_prompt", patch.startup_prompt.as_deref().map(strip_control_chars))
        .set_maybe("profile_id", patch.profile_id.clone())
        .set_opt("endpoint", patch.endpoint.map(flag));
    match &patch.io_schema {
        Maybe::Absent => {}
        Maybe::Value(v) if !v.is_null() => {
            sets.set("io_schema", json_text(v)?);
        }
        Maybe::Value(_) | Maybe::Null => {
            sets.set("io_schema", Option::<String>::None);
        }
    }
    if let Some(c) = &patch.connections {
        sets.set("connections", json_text(c)?);
    }
    if let Some(c) = &patch.capabilities {
        sets.set("capabilities", json_text(c)?);
    }
    if sets.is_empty() {
        return Ok(false);
    }
    sets.run(conn, "agents", id)?;
    Ok(patch.name.is_some())
}

/// The outcome of `add_connection`: whether this call added the id, and the list afterwards.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionAdded {
    pub added: bool,
    pub connections: Vec<String>,
}

/// Decision b1df40f2: ONE statement, so a whole-list write landing between a read and this write is never reverted.
/// Never reimplement it as a read of the list followed by a write of the list. A column that is not a JSON array reads as
/// empty. `None` when the agent does not exist.
pub(crate) fn add_connection(conn: &Connection, agent_id: &str, connection_id: &str) -> Result<Option<ConnectionAdded>, StoreError> {
    let is_array = "json_valid(connections) AND json_type(connections) = 'array'";
    let changed = conn.execute(
        &format!(
            "UPDATE agents SET connections = CASE WHEN {is_array} THEN json_insert(connections, '$[#]', ?1) ELSE json_array(?1) END
             WHERE id = ?2 AND NOT (CASE WHEN {is_array} THEN EXISTS (SELECT 1 FROM json_each(connections) WHERE value = ?1) ELSE 0 END)"
        ),
        params![connection_id, agent_id],
    )?;
    Ok(get(conn, agent_id)?.map(|a| ConnectionAdded { added: changed > 0, connections: a.connections }))
}

/// What deleting an agent removed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentDeleted {
    pub session_ids: Vec<String>,
    /// A decision-inbox question was deleted with a session.
    pub questions_changed: bool,
}

/// Deletes an agent and everything under it in ONE transaction, so no orphan survives: its sessions with their
/// children, the sessions' orchestration events (except the durable kinds, decision 9f7f2b50) and gate tombstones, the
/// agent's schedules, its runs and their run events. Rows only; the caller drops the sessions' transcript snapshots and
/// refuses first while a session is live. A poll job, trigger or webhook that still names the agent fails the foreign
/// key and rolls everything back, as in TS.
pub(crate) fn delete(conn: &Connection, id: &str) -> Result<AgentDeleted, StoreError> {
    in_tx(conn, |tx| delete_in(tx, id))
}

/// [`delete`] inside the caller's open transaction, for a caller whose other writes must land or roll back with it.
pub(crate) fn delete_in(tx: &Connection, id: &str) -> Result<AgentDeleted, StoreError> {
    let session_ids: Vec<String> = query_all(tx, "SELECT id FROM sessions WHERE agent_id = ?", [id], |r| r.get(0))?;
    let run_ids: Vec<String> = query_all(tx, "SELECT id FROM runs WHERE agent_id = ?", [id], |r| r.get(0))?;
    let events = format!(
        "DELETE FROM orchestration_events WHERE (manager_session_id = ?1 OR worker_session_id = ?1) AND kind NOT IN ({})",
        (2..2 + DURABLE_AUDIT_EVENT_KINDS.len()).map(|i| format!("?{i}")).collect::<Vec<_>>().join(",")
    );
    let mut questions_changed = false;
    for sid in &session_ids {
        questions_changed |= session_cascade(tx, sid)?;
        tx.execute(&events, params_from_iter(std::iter::once(sid.as_str()).chain(DURABLE_AUDIT_EVENT_KINDS.iter().copied())))?;
        tx.execute("DELETE FROM pending_gate_ops WHERE owner_session_id = ?", [sid])?;
    }
    for rid in &run_ids {
        tx.execute("DELETE FROM run_events WHERE run_id = ?", [rid])?;
    }
    tx.execute("DELETE FROM schedules WHERE agent_id = ?", [id])?;
    tx.execute("DELETE FROM runs WHERE agent_id = ?", [id])?;
    tx.execute("DELETE FROM sessions WHERE agent_id = ?", [id])?;
    tx.execute("DELETE FROM agents WHERE id = ?", [id])?;
    Ok(AgentDeleted { session_ids, questions_changed })
}

/// Sessions of the agent that are not archived (`listSessions`), live or not.
pub(crate) fn count_unarchived_sessions(conn: &Connection, id: &str) -> Result<i64, StoreError> {
    Ok(conn.query_row("SELECT COUNT(*) FROM sessions WHERE agent_id = ? AND archived_at IS NULL", [id], |r| r.get(0))?)
}

/// Sessions of the agent still live or starting (decision 0368c784: starting counts too).
pub(crate) fn count_live_sessions(conn: &Connection, id: &str) -> Result<i64, StoreError> {
    Ok(conn.query_row("SELECT COUNT(*) FROM sessions WHERE agent_id = ? AND process_state IN ('live', 'starting')", [id], |r| r.get(0))?)
}

/// The first id that is not an endpoint agent of `project_id` (unknown, in another project, or not an endpoint).
pub(crate) fn non_endpoint_agent(conn: &Connection, project_id: &str, agent_ids: &[String]) -> Result<Option<String>, StoreError> {
    for id in agent_ids {
        if !get(conn, id)?.is_some_and(|a| a.project_id == project_id && a.endpoint) {
            return Ok(Some(id.clone()));
        }
    }
    Ok(None)
}

impl Store {
    /// The first of `agent_ids` that is not an endpoint agent of the project, for a caller that must answer it before it checks anything else.
    /// It decides an error's order only: a key write validates again in its own transaction.
    pub async fn first_non_endpoint_agent(&self, project_id: String, agent_ids: Vec<String>) -> Result<Option<String>, StoreError> {
        self.call(move |conn| non_endpoint_agent(conn, &project_id, &agent_ids)).await
    }

    pub async fn agents_list(&self, project_id: String) -> Result<Vec<Agent>, StoreError> {
        self.call(move |conn| list(conn, &project_id)).await
    }

    /// Every agent of every project with its project's name.
    pub async fn agents_list_all(&self) -> Result<Vec<AgentListItem>, StoreError> {
        self.call(list_all).await
    }

    pub async fn agent_get(&self, id: String) -> Result<Option<Agent>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    pub async fn agent_insert(&self, agent: Agent) -> Result<(), StoreError> {
        self.call(move |conn| insert(conn, &agent)).await
    }

    /// True when the patch named a new name.
    pub async fn agent_update(&self, id: String, patch: AgentPatch) -> Result<bool, StoreError> {
        self.call(move |conn| update(conn, &id, &patch)).await
    }

    pub async fn agent_add_connection(&self, agent_id: String, connection_id: String) -> Result<Option<ConnectionAdded>, StoreError> {
        self.call(move |conn| add_connection(conn, &agent_id, &connection_id)).await
    }

    pub async fn agent_delete(&self, id: String) -> Result<AgentDeleted, StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }

    pub async fn agent_count_live_sessions(&self, id: String) -> Result<i64, StoreError> {
        self.call(move |conn| count_live_sessions(conn, &id)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{booted, count, insert_agent_row, insert_project, insert_row, insert_session_row, mem, race};
    use loom_contract::agent::CapabilityGrant;

    fn new_agent(id: &str, project: &str, position: i64) -> Agent {
        Agent {
            id: id.into(),
            project_id: project.into(),
            name: id.into(),
            startup_prompt: String::new(),
            position,
            profile_id: None,
            endpoint: false,
            io_schema: Value::Null,
            connections: vec![],
            capabilities: vec![],
        }
    }

    #[test]
    fn an_inserted_agent_reads_back_and_its_startup_prompt_loses_control_bytes() {
        let conn = mem();
        insert_project(&conn, "p");
        let mut a = new_agent("a", "p", 3);
        a.startup_prompt = "hi\u{1b}[31m\nthere\u{0}".into();
        a.endpoint = true;
        a.io_schema = serde_json::json!({"type": "object"});
        a.connections = vec!["c1".into()];
        a.capabilities = vec![CapabilityGrant { slug: "gh".into(), connection_id: Some("c1".into()) }];
        insert(&conn, &a).unwrap();
        a.startup_prompt = "hi[31m\nthere".into();
        assert_eq!(get(&conn, "a").unwrap(), Some(a));
        assert_eq!(get(&conn, "nope").unwrap(), None);
    }

    #[test]
    fn a_corrupt_json_column_degrades_to_its_default_and_never_fails_the_read() {
        let conn = mem();
        insert_project(&conn, "p");
        insert_row(
            &conn,
            "agents",
            &[("id", "a"), ("project_id", "p"), ("connections", "{not json"), ("capabilities", "7"), ("io_schema", "oops")],
        );
        let a = get(&conn, "a").unwrap().unwrap();
        assert_eq!((a.connections, a.capabilities, a.io_schema), (vec![], vec![], Value::Null));
    }

    #[test]
    fn lists_are_ordered_by_position_and_the_global_list_by_project_name_then_position() {
        let conn = mem();
        insert_row(&conn, "projects", &[("id", "p2"), ("name", "alpha"), ("repo_path", "/r"), ("vault_path", "/v")]);
        insert_row(&conn, "projects", &[("id", "p1"), ("name", "beta"), ("repo_path", "/r"), ("vault_path", "/v")]);
        for (id, project, pos) in [("b", "p1", 2), ("a", "p1", 1), ("c", "p2", 9)] {
            insert(&conn, &new_agent(id, project, pos)).unwrap();
        }
        let ids = |v: Vec<Agent>| v.into_iter().map(|a| a.id).collect::<Vec<_>>();
        assert_eq!(ids(list(&conn, "p1").unwrap()), ["a", "b"]);
        let all: Vec<_> = list_all(&conn).unwrap().into_iter().map(|i| (i.agent.id, i.project_name)).collect();
        assert_eq!(all, [("c".into(), "alpha".into()), ("a".into(), "beta".into()), ("b".into(), "beta".into())]);
    }

    #[test]
    fn an_update_writes_only_the_named_fields_and_null_clears() {
        let conn = mem();
        insert_project(&conn, "p");
        let mut a = new_agent("a", "p", 0);
        a.profile_id = Some("prof".into());
        a.io_schema = serde_json::json!({"x": 1});
        insert(&conn, &a).unwrap();

        assert!(!update(&conn, "a", &AgentPatch::default()).unwrap());
        let renamed = AgentPatch { name: Some("new".into()), endpoint: Some(true), ..Default::default() };
        assert!(update(&conn, "a", &renamed).unwrap());
        let got = get(&conn, "a").unwrap().unwrap();
        assert_eq!((got.name.as_str(), got.endpoint, got.profile_id.as_deref()), ("new", true, Some("prof")));

        let cleared = AgentPatch { profile_id: Maybe::Null, io_schema: Maybe::Value(Value::Null), ..Default::default() };
        assert!(!update(&conn, "a", &cleared).unwrap());
        let got = get(&conn, "a").unwrap().unwrap();
        assert_eq!((got.profile_id, got.io_schema), (None, Value::Null));

        let prompt = AgentPatch { startup_prompt: Some("a\u{1b}b".into()), ..Default::default() };
        update(&conn, "a", &prompt).unwrap();
        assert_eq!(get(&conn, "a").unwrap().unwrap().startup_prompt, "ab");
    }

    #[test]
    fn add_connection_is_idempotent_repairs_a_non_array_column_and_reports_a_missing_agent() {
        let conn = mem();
        insert_project(&conn, "p");
        insert(&conn, &new_agent("a", "p", 0)).unwrap();
        let first = add_connection(&conn, "a", "c1").unwrap().unwrap();
        assert_eq!((first.added, first.connections), (true, vec!["c1".to_owned()]));
        let again = add_connection(&conn, "a", "c1").unwrap().unwrap();
        assert_eq!((again.added, again.connections), (false, vec!["c1".to_owned()]));
        conn.execute("UPDATE agents SET connections = '{\"not\":\"an array\"}' WHERE id = 'a'", []).unwrap();
        let repaired = add_connection(&conn, "a", "c2").unwrap().unwrap();
        assert_eq!((repaired.added, repaired.connections), (true, vec!["c2".to_owned()]));
        assert_eq!(add_connection(&conn, "ghost", "c").unwrap(), None);
    }

    #[test]
    fn the_endpoint_allowlist_names_the_first_agent_that_is_not_an_endpoint_of_the_project() {
        let conn = mem();
        insert_project(&conn, "p");
        insert_project(&conn, "q");
        let mut ep = new_agent("ep", "p", 0);
        ep.endpoint = true;
        insert(&conn, &ep).unwrap();
        insert(&conn, &new_agent("plain", "p", 1)).unwrap();
        let mut other = new_agent("other", "q", 0);
        other.endpoint = true;
        insert(&conn, &other).unwrap();
        let check = |ids: &[&str]| non_endpoint_agent(&conn, "p", &ids.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>()).unwrap();
        assert_eq!(check(&[]), None);
        assert_eq!(check(&["ep"]), None);
        assert_eq!(check(&["ep", "plain", "other"]).as_deref(), Some("plain"));
        assert_eq!(check(&["other"]).as_deref(), Some("other"));
        assert_eq!(check(&["ghost"]).as_deref(), Some("ghost"));
    }

    #[test]
    fn live_and_starting_sessions_count_and_exited_ones_do_not() {
        let conn = mem();
        insert_project(&conn, "p");
        insert_agent_row(&conn, "p", "a");
        for (id, state) in [("s1", "live"), ("s2", "starting"), ("s3", "exited"), ("s4", "none")] {
            insert_row(&conn, "sessions", &[("id", id), ("project_id", "p"), ("agent_id", "a"), ("process_state", state)]);
        }
        assert_eq!(count_live_sessions(&conn, "a").unwrap(), 2);
    }

    #[test]
    fn deleting_an_agent_removes_its_subtree_and_keeps_durable_audit_events_and_other_agents() {
        let conn = mem();
        insert_project(&conn, "p");
        insert_agent_row(&conn, "p", "a");
        insert_agent_row(&conn, "p", "other");
        insert_session_row(&conn, "p", "a", "s");
        insert_session_row(&conn, "p", "other", "keep");
        insert_row(&conn, "runs", &[("id", "r"), ("project_id", "p"), ("agent_id", "a")]);
        insert_row(&conn, "run_events", &[("id", "re"), ("project_id", "p"), ("run_id", "r")]);
        insert_row(&conn, "run_events", &[("id", "re-other"), ("project_id", "p"), ("run_id", "other-run")]);
        insert_row(&conn, "schedules", &[("id", "sch"), ("project_id", "p"), ("agent_id", "a")]);
        insert_row(&conn, "pending_gate_ops", &[("owner_session_id", "s")]);
        insert_row(&conn, "questions", &[("id", "q"), ("session_id", "s"), ("project_id", "p")]);
        for (id, kind) in [("e-plain", "worker_report"), ("e-durable", "merge_done")] {
            insert_row(&conn, "orchestration_events", &[("id", id), ("manager_session_id", "s"), ("kind", kind)]);
        }
        insert_row(&conn, "orchestration_events", &[("id", "e-keep"), ("manager_session_id", "keep"), ("kind", "worker_report")]);

        let out = delete(&conn, "a").unwrap();

        assert_eq!(out, AgentDeleted { session_ids: vec!["s".into()], questions_changed: true });
        let left = |table: &str| count(&conn, &format!("SELECT COUNT(*) FROM {table}"));
        assert_eq!(
            (left("agents"), left("sessions"), left("runs"), left("schedules"), left("pending_gate_ops"), left("questions")),
            (1, 1, 0, 0, 0, 0)
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run_events WHERE run_id = 'r'"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run_events WHERE run_id = 'other-run'"), 1);
        let events: Vec<String> = query_all(&conn, "SELECT id FROM orchestration_events ORDER BY id", [], |r| r.get(0)).unwrap();
        assert_eq!(events, ["e-durable", "e-keep"]);
    }

    #[test]
    fn a_failed_agent_delete_rolls_everything_back() {
        let conn = mem();
        insert_project(&conn, "p");
        insert_agent_row(&conn, "p", "a");
        insert_session_row(&conn, "p", "a", "s");
        insert_row(&conn, "questions", &[("id", "q"), ("session_id", "s"), ("project_id", "p")]);
        insert_row(&conn, "connections", &[("id", "c"), ("auth_scheme", "api-key")]);
        insert_row(&conn, "poll_jobs", &[("id", "job"), ("agent_id", "a"), ("connection_id", "c")]);
        assert!(delete(&conn, "a").is_err(), "a poll job still names the agent");
        assert_eq!(
            (
                count(&conn, "SELECT COUNT(*) FROM sessions"),
                count(&conn, "SELECT COUNT(*) FROM questions"),
                count(&conn, "SELECT COUNT(*) FROM agents")
            ),
            (1, 1, 1)
        );
    }

    async fn store_with_agent() -> (Store, crate::testing::TempDir) {
        let (store, home) = booted("agent-add").await;
        store
            .call(|c| {
                insert_project(c, "p");
                insert(c, &new_agent("a", "p", 0))
            })
            .await
            .unwrap();
        (store, home)
    }

    /// Atomicity (decision b1df40f2): concurrent add-ones of distinct ids all land, and of one id exactly one is `added`.
    #[tokio::test]
    async fn racing_connection_adds_lose_nothing_and_have_one_winner_per_id() {
        let (store, _home) = store_with_agent().await;
        race(12, |i| {
            let s = store.clone();
            async move { s.agent_add_connection("a".into(), format!("c{i}")).await.unwrap() }
        })
        .await;
        let mut got = store.agent_get("a".into()).await.unwrap().unwrap().connections;
        got.sort();
        let mut want: Vec<String> = (0..12).map(|i| format!("c{i}")).collect();
        want.sort();
        assert_eq!(got, want);

        let outcomes = race(12, |_| {
            let s = store.clone();
            async move { s.agent_add_connection("a".into(), "same".into()).await.unwrap().is_some_and(|r| r.added) }
        })
        .await;
        assert_eq!(outcomes.iter().filter(|w| **w).count(), 1);
    }

    /// The split-closure variant of the same add (a read of the list in one call, the whole-list write in another), run as
    /// two explicit phases so it never depends on scheduling: every read sees the empty list, so the writes overwrite one
    /// another. This is what the one-statement method exists to prevent.
    #[tokio::test]
    async fn the_split_closure_add_loses_updates() {
        let (store, _home) = store_with_agent().await;
        let reads = race(12, |_| {
            let s = store.clone();
            async move { s.agent_get("a".into()).await.unwrap().unwrap().connections }
        })
        .await;
        race(12, |i| {
            let s = store.clone();
            let mut list = reads[i].clone();
            list.push(format!("c{i}"));
            async move {
                let patch = AgentPatch { connections: Some(list), ..Default::default() };
                s.agent_update("a".into(), patch).await.unwrap();
            }
        })
        .await;
        assert_eq!(store.agent_get("a".into()).await.unwrap().unwrap().connections.len(), 1, "12 adds, one survived");
    }
}

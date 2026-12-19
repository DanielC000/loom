use std::collections::HashMap;
use std::sync::Arc;

use axum::http::StatusCode;
use loom_mcp::StaticTokens;
use serde_json::{json, Value};

use super::*;
use crate::fixture::{rig_with, send_full, Rig, LOOPBACK};
use crate::{SessionControl, StartFailure, StartKind};

const TOKEN: &str = "session-token";
const SETUP: &str = "sess-setup";
const NOT_FOUND_BODY: &str = r#"{"error":"no setup surface for this session"}"#;
const INITIALIZE: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}"#;

/// Every session id the rig knows a token for, with the role stored on its row (`None`: a plain session).
const SESSIONS: [(&str, Option<&str>); 9] = [
    (SETUP, Some("setup")),
    ("sess-manager", Some("manager")),
    ("sess-worker", Some("worker")),
    ("sess-platform", Some("platform")),
    ("sess-auditor", Some("auditor")),
    ("sess-workspace-auditor", Some("workspace-auditor")),
    ("sess-assistant", Some("assistant")),
    ("sess-operator", Some("operator")),
    ("sess-plain", None),
];

async fn rig() -> Rig {
    rig_with_liveness(Arc::new(loom_mcp::AlwaysReachable)).await
}

async fn rig_with_liveness(liveness: Arc<dyn loom_mcp::SessionLiveness>) -> Rig {
    seeded(|state| state.liveness = liveness).await
}

/// A rig whose every session of [`SESSIONS`] has the shared token and a live row, after `tune` has changed the state.
async fn seeded(tune: impl FnOnce(&mut crate::AppState)) -> Rig {
    let r = rig_with(|state| {
        let tokens = SESSIONS.iter().map(|(id, _)| ((*id).to_owned(), TOKEN.to_owned())).collect::<HashMap<_, _>>();
        state.tokens = Arc::new(StaticTokens::new(tokens));
        tune(state);
    })
    .await;
    for (id, role) in SESSIONS {
        let role = role.map_or("NULL".to_owned(), |r| format!("'{r}'"));
        exec(
            &r,
            format!(
                "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state, role)
                 SELECT '{id}', project_id, agent_id, '/c', 't', 't', 'live', {role} FROM sessions LIMIT 1;"
            ),
        )
        .await;
    }
    r
}

async fn exec(r: &Rig, sql: String) {
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
}

async fn config_json(r: &Rig, id: &str) -> Option<String> {
    let id = id.to_owned();
    r.state.store.call(move |c| Ok(c.query_row("SELECT config_json FROM projects WHERE id = ?1", [id], |row| row.get(0))?)).await.unwrap()
}

struct Reply {
    status: StatusCode,
    content_type: Option<String>,
    body: String,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or_else(|e| panic!("not JSON ({e}): {}", self.body))
    }

    /// The text of a tool result's first content block, parsed as the JSON the tool answered.
    fn tool_data(&self) -> Value {
        let body = self.json();
        let text = body["result"]["content"][0]["text"].as_str().unwrap_or_else(|| panic!("no tool text: {body}"));
        serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_owned()))
    }
}

async fn request(r: &Rig, method: &str, session: &str, token: Option<&str>, body: &str) -> Reply {
    let auth = token.map(|t| format!("Bearer {t}"));
    let mut headers = vec![("accept", "application/json, text/event-stream"), ("content-type", "application/json")];
    if let Some(a) = &auth {
        headers.push(("authorization", a));
    }
    let (status, head, body) = send_full(&r.router, method, &format!("/mcp-setup/{session}"), &headers, body, Some(LOOPBACK)).await;
    Reply { status, content_type: head.get("content-type").and_then(|v| v.to_str().ok()).map(str::to_owned), body }
}

async fn post(r: &Rig, session: &str, body: &str) -> Reply {
    request(r, "POST", session, Some(TOKEN), body).await
}

fn rpc(id: u32, method: &str, params: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string()
}

fn call(id: u32, name: &str, arguments: Value) -> String {
    rpc(id, "tools/call", json!({ "name": name, "arguments": arguments }))
}

#[tokio::test]
async fn a_session_that_is_not_a_setup_session_gets_the_exact_404_on_post_get_and_delete() {
    let r = rig().await;
    for (session, role) in SESSIONS.iter().filter(|(id, _)| *id != SETUP) {
        for method in ["POST", "GET", "DELETE"] {
            let body = if method == "POST" { INITIALIZE } else { "" };
            let reply = request(&r, method, session, Some(TOKEN), body).await;
            let label = format!("{method} by a {role:?} session: {} {}", reply.status, reply.body);
            assert_eq!(reply.status, StatusCode::NOT_FOUND, "{label}");
            assert_eq!(reply.content_type.as_deref(), Some("application/json"), "{label}");
            assert_eq!(reply.body, NOT_FOUND_BODY, "{label}");
        }
    }
}

/// The same guard fronts `/mcp` and `/mcp-setup`, so a setup session whose process is gone is refused on every method before the role gate or
/// the MCP exchange, with the one body a bad token gets; reachable again, it is served.
#[tokio::test]
async fn a_setup_session_with_no_live_process_is_refused_before_the_role_gate_on_every_method() {
    let reachable = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = Arc::clone(&reachable);
    let r = rig_with_liveness(Arc::new(move |_session: &str| flag.load(std::sync::atomic::Ordering::SeqCst))).await;
    let bad_token = request(&r, "POST", SETUP, Some("wrong"), INITIALIZE).await;
    assert_eq!(bad_token.status, StatusCode::UNAUTHORIZED);
    for session in [SETUP, "sess-worker"] {
        for method in ["POST", "GET", "DELETE"] {
            let body = if method == "POST" { INITIALIZE } else { "" };
            let reply = request(&r, method, session, Some(TOKEN), body).await;
            let label = format!("{method} by {session}: {} {}", reply.status, reply.body);
            assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "{label}");
            assert_eq!(reply.body, bad_token.body, "{label}");
        }
    }
    reachable.store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(post(&r, SETUP, INITIALIZE).await.status, StatusCode::OK);
    assert_eq!(post(&r, "sess-worker", INITIALIZE).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn the_role_gate_answers_before_any_mcp_exchange_so_not_even_initialize_names_the_server() {
    let r = rig().await;
    for body in [INITIALIZE, &rpc(2, "tools/list", json!({})), &call(3, "list_all_projects", json!({}))] {
        let reply = post(&r, "sess-worker", body).await;
        assert_eq!((reply.status, reply.body.as_str()), (StatusCode::NOT_FOUND, NOT_FOUND_BODY), "{body}");
    }
}

#[tokio::test]
async fn a_setup_session_initializes_and_lists_exactly_the_reference_tool_set() {
    let r = rig().await;
    let init = post(&r, SETUP, INITIALIZE).await;
    assert_eq!(init.status, StatusCode::OK, "{}", init.body);
    assert!(init.body.contains("loom-setup"), "{}", init.body);

    let listed = post(&r, SETUP, &rpc(2, "tools/list", json!({}))).await;
    assert_eq!(listed.status, StatusCode::OK, "{}", listed.body);
    let mut names: Vec<String> =
        listed.json()["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_owned()).collect();
    names.sort_unstable();
    let golden = include_str!("../../../../judge/goldens/mcp-setup-surface.tool-names.json");
    let mut expected: Vec<String> = serde_json::from_str(golden).unwrap();
    expected.sort_unstable();
    assert_eq!(names, expected);
}

#[tokio::test]
async fn the_token_is_checked_before_the_role_and_a_wrong_one_never_learns_the_role() {
    let r = rig().await;
    for session in [SETUP, "sess-worker"] {
        let none = request(&r, "POST", session, None, INITIALIZE).await;
        assert_eq!((none.status, none.json()), (StatusCode::UNAUTHORIZED, json!({ "error": "unauthorized" })), "{session} without a token");
        let wrong = request(&r, "POST", session, Some("not-the-token"), INITIALIZE).await;
        assert_eq!(
            (wrong.status, wrong.json()),
            (StatusCode::UNAUTHORIZED, json!({ "error": "unauthorized" })),
            "{session} with a wrong token"
        );
        let other = request(&r, "POST", session, Some(TOKEN), INITIALIZE).await.status;
        assert_ne!(other, StatusCode::UNAUTHORIZED, "{session}: the right token passes the token check");
    }
    let unknown = request(&r, "POST", "no-such-session", Some(TOKEN), INITIALIZE).await;
    assert_eq!(unknown.status, StatusCode::UNAUTHORIZED, "a token belongs to one session");
}

#[tokio::test]
async fn the_home_guard_is_the_real_one_so_a_profile_bound_in_a_project_rooted_at_an_ancestor_of_the_home_cannot_become_a_manager() {
    let r = rig().await;
    let ancestor = r.state.projects.dirs.home.parent().unwrap().to_string_lossy().replace('\'', "''");
    r.add_project("barred", "Barred", "").await;
    exec(
        &r,
        format!(
            "UPDATE projects SET repo_path = '{ancestor}' WHERE id = 'barred';
             INSERT INTO profiles (id, name, role) VALUES ('rig-worker', 'Rig Worker', 'worker');
             INSERT INTO agents (id, project_id, name, profile_id, position) VALUES ('agent-barred', 'barred', 'Barred Agent', 'rig-worker', 1);"
        ),
    )
    .await;
    let reply = post(&r, SETUP, &call(2, "profile_update", json!({ "profileId": "rig-worker", "patch": { "role": "manager" } }))).await;
    let error = reply.tool_data()["error"].as_str().unwrap_or_default().to_owned();
    assert!(error.contains("cannot set role to \"manager\"") && error.contains("Barred"), "{}", reply.body);
}

#[test]
fn the_real_home_guard_bars_the_home_and_its_ancestors_and_nothing_else() {
    let scratch = crate::fixture::scratch("home-guard");
    let home = scratch.0.join("loom");
    let (worktrees, sibling, child) = (scratch.0.join("loom-worktrees"), scratch.0.join("elsewhere"), home.join("inside"));
    for dir in [&home, &worktrees, &sibling, &child] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let guard = RealHomeGuard {
        probe: Arc::new(crate::project_validate::probe::RealProbe),
        home: home.to_string_lossy().into_owned(),
        worktrees: worktrees.to_string_lossy().into_owned(),
    };
    let barred = |p: &std::path::Path| guard.is_loom_home_or_ancestor(&p.to_string_lossy());
    assert!(barred(&home), "the home itself");
    assert!(barred(&scratch.0), "an ancestor of the home");
    assert!(barred(&worktrees), "the worktrees directory");
    assert!(!barred(&sibling), "a sibling");
    assert!(!barred(&child), "a descendant of the home is not an ancestor of it");
}

/// Answers every start with the row it was given and remembers what was asked.
#[derive(Default)]
struct Starts {
    row: std::sync::Mutex<Option<loom_contract::session::Session>>,
    asked: std::sync::Mutex<Vec<(String, StartKind)>>,
    failure: std::sync::Mutex<Option<StartFailure>>,
}

impl SessionControl for Starts {
    fn start(&self, agent_id: String, kind: StartKind) -> crate::ControlFuture<Result<loom_contract::session::Session, StartFailure>> {
        self.asked.lock().unwrap().push((agent_id, kind));
        let answer = match self.failure.lock().unwrap().clone() {
            Some(failure) => Err(failure),
            None => Ok(self.row.lock().unwrap().clone().expect("a row to answer with")),
        };
        Box::pin(async move { answer })
    }

    fn resume(&self, _: String) -> crate::ControlFuture<Result<loom_contract::session::Session, crate::ResumeFailure>> {
        Box::pin(async { Err(crate::ResumeFailure::Unavailable) })
    }

    fn restore(&self, _: String) -> crate::ControlFuture<Result<(), crate::ResumeFailure>> {
        Box::pin(async { Err(crate::ResumeFailure::Unavailable) })
    }
}

/// The mount's own wiring: a setup session's manager spawn reaches the session layer as the AGENT-driven kind, never the human-REST one whose
/// authority skips the role-grant carryover check (decisions acd3c688, e9ba867f); a plain spawn is the forced-plain kind.
#[tokio::test]
async fn session_spawn_starts_a_manager_as_the_agent_driven_kind_and_never_the_human_rest_one() {
    let starts = Arc::new(Starts::default());
    let control = starts.clone();
    let r = seeded(|state| state.sessions = control).await;
    let (project, agent): (String, String) = r
        .state
        .store
        .call(|c| Ok(c.query_row("SELECT project_id, agent_id FROM sessions LIMIT 1", [], |row| Ok((row.get(0)?, row.get(1)?)))?))
        .await
        .unwrap();
    *starts.row.lock().unwrap() = r.state.store.session_get("sess-plain".to_owned()).await.unwrap();
    for role in ["manager", "plain"] {
        let reply = post(&r, SETUP, &call(2, "session_spawn", json!({ "projectId": project, "agentId": agent, "role": role }))).await;
        assert_eq!(reply.tool_data()["id"], "sess-plain", "{role}: {}", reply.body);
    }
    assert_eq!(*starts.asked.lock().unwrap(), [(agent.clone(), StartKind::ManagerByAgent), (agent.clone(), StartKind::Plain)]);

    *starts.failure.lock().unwrap() = Some(StartFailure::Other("boom".into()));
    let failed = post(&r, SETUP, &call(3, "session_spawn", json!({ "projectId": project, "agentId": agent, "role": "manager" }))).await;
    assert_eq!(failed.tool_data(), json!({ "error": "boom" }), "{}", failed.body);
    *starts.failure.lock().unwrap() = Some(StartFailure::Unavailable);
    let unavailable = post(&r, SETUP, &call(4, "session_spawn", json!({ "projectId": project, "agentId": agent, "role": "plain" }))).await;
    assert_eq!(unavailable.tool_data(), json!({ "error": "the session layer is not available" }), "{}", unavailable.body);
}

#[tokio::test]
async fn project_init_creates_its_directory_under_the_workspace_base_the_rest_route_uses() {
    let r = rig().await;
    let reply = post(&r, SETUP, &call(2, "project_init", json!({ "name": "Mounted Vault", "kind": "vault" }))).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
    let made: Vec<_> = std::fs::read_dir(&r.state.projects.dirs.workspaces).unwrap().flatten().collect();
    assert_eq!(made.len(), 1, "{}", reply.body);
}

#[tokio::test]
async fn project_archive_reports_the_bytes_the_rest_route_measures_in_the_projects_work_directory() {
    let r = rig().await;
    r.add_project("p1", "Project One", "").await;
    let kept = r.state.projects.dirs.work.join("p1");
    std::fs::create_dir_all(kept.join("sub")).unwrap();
    std::fs::write(kept.join("a.bin"), [0u8; 7]).unwrap();
    std::fs::write(kept.join("sub").join("b.bin"), [0u8; 5]).unwrap();
    let reply = post(&r, SETUP, &call(2, "project_archive", json!({ "projectId": "p1" }))).await;
    assert_eq!(reply.tool_data()["workDir"], json!({ "bytes": 12, "truncated": false }), "{}", reply.body);
}

/// `gone` does not exist, so a POSIX host cannot walk `<home>/gone/../work`; it folds to `<home>/work`, the directory the daemon made.
#[tokio::test]
async fn project_archive_measures_the_folded_work_directory_of_a_dotdot_work_root() {
    let r = seeded(|state| {
        let home = state.projects.dirs.home.clone();
        state.projects.dirs.work = home.join("gone").join("..").join("work");
    })
    .await;
    r.add_project("p1", "Project One", "").await;
    let made = r.state.projects.dirs.home.join("work").join("p1");
    std::fs::create_dir_all(&made).unwrap();
    std::fs::write(made.join("a.bin"), [0u8; 7]).unwrap();
    let reply = post(&r, SETUP, &call(2, "project_archive", json!({ "projectId": "p1" }))).await;
    assert_eq!(reply.tool_data()["workDir"], json!({ "bytes": 7, "truncated": false }), "{}", reply.body);
}

#[tokio::test]
async fn a_number_too_large_for_a_double_is_refused_by_the_transport_and_the_tool_never_runs() {
    let r = rig().await;
    r.add_project("p1", "Project One", "").await;
    let before = config_json(&r, "p1").await;
    let arguments = r#"{"projectId":"p1","config":{"orchestration":{"workerCap":1e400}}}"#;
    let body =
        format!(r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"project_configure","arguments":{arguments}}}}}"#);
    let reply = post(&r, SETUP, &body).await;
    assert_eq!(reply.status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{}", reply.body);
    assert!(reply.body.starts_with("fail to deserialize request body number out of range"), "{}", reply.body);
    assert_eq!(config_json(&r, "p1").await, before, "nothing was written");
}

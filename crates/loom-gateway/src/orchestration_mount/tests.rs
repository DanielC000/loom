use std::collections::HashMap;
use std::sync::Arc;

use axum::http::StatusCode;
use loom_contract::enums::SessionRole;
use loom_mcp::StaticTokens;
use serde_json::{json, Value};

use crate::fixture::{rig_with, send_full, Rig, LOOPBACK};

const TOKEN: &str = "session-token";
const NOT_FOUND_BODY: &str = r#"{"error":"no orchestration surface for this session"}"#;
const INITIALIZE: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}"#;

const MANAGER: &str = "sess-manager";
const WORKER: &str = "sess-worker";

/// Every session id the rig knows a token for, with the role stored on its row (`None`: a plain session).
const SESSIONS: [(&str, Option<&str>); 9] = [
    (MANAGER, Some("manager")),
    (WORKER, Some("worker")),
    // The reference mounts the assistant here; it is a 404 until the registry has an assistant tool group, and then this row must move.
    ("sess-assistant", Some("assistant")),
    ("sess-setup", Some("setup")),
    ("sess-platform", Some("platform")),
    ("sess-auditor", Some("auditor")),
    ("sess-workspace-auditor", Some("workspace-auditor")),
    ("sess-operator", Some("operator")),
    ("sess-plain", None),
];

async fn rig() -> Rig {
    seeded(|_| {}).await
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

struct Reply {
    status: StatusCode,
    content_type: Option<String>,
    body: String,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or_else(|e| panic!("not JSON ({e}): {}", self.body))
    }

    fn tool_names(&self) -> Vec<String> {
        self.json()["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_owned()).collect()
    }
}

async fn request(r: &Rig, method: &str, session: &str, token: Option<&str>, body: &str) -> Reply {
    let auth = token.map(|t| format!("Bearer {t}"));
    let mut headers = vec![("accept", "application/json, text/event-stream"), ("content-type", "application/json")];
    if let Some(a) = &auth {
        headers.push(("authorization", a));
    }
    let (status, head, body) = send_full(&r.router, method, &format!("/mcp-orch/{session}"), &headers, body, Some(LOOPBACK)).await;
    Reply { status, content_type: head.get("content-type").and_then(|v| v.to_str().ok()).map(str::to_owned), body }
}

async fn post(r: &Rig, session: &str, body: &str) -> Reply {
    request(r, "POST", session, Some(TOKEN), body).await
}

fn rpc(id: u32, method: &str, params: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string()
}

async fn listed(r: &Rig, session: &str) -> Vec<String> {
    post(r, session, &rpc(2, "tools/list", json!({}))).await.tool_names()
}

fn registered(role: SessionRole, supervised: bool, deploy_command: bool, peer_links: bool) -> Vec<String> {
    let ctx = loom_mcp::RegistryCtx { supervised, deploy_command, peer_links };
    let tools = loom_mcp::orchestration_registry().unwrap().list(Some(&role), &ctx);
    tools.iter().map(|t| t.name.to_string()).collect()
}

#[tokio::test]
async fn a_session_that_is_neither_a_manager_nor_a_worker_gets_the_exact_404_on_post_get_and_delete() {
    let r = rig().await;
    for (session, role) in SESSIONS.iter().filter(|(id, _)| *id != MANAGER && *id != WORKER) {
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

#[tokio::test]
async fn a_manager_and_a_worker_initialize_and_list_their_own_role_s_tools() {
    let r = rig().await;
    for (session, role) in [(MANAGER, SessionRole::Manager), (WORKER, SessionRole::Worker)] {
        let init = post(&r, session, INITIALIZE).await;
        assert_eq!(init.status, StatusCode::OK, "{}", init.body);
        assert_eq!(init.json()["result"]["serverInfo"]["name"], "loom-orchestration", "{}", init.body);
        assert_eq!(listed(&r, session).await, registered(role, false, false, false), "{session}");
    }
}

#[tokio::test]
async fn the_conditional_tools_follow_the_daemon_s_supervision_the_project_s_deploy_command_and_its_links() {
    let r = seeded(|state| state.supervised = true).await;
    let with_supervision = registered(SessionRole::Manager, true, false, false);
    assert!(with_supervision.iter().any(|n| n == "daemon_restart"));
    assert_eq!(listed(&r, MANAGER).await, with_supervision);

    exec(&r, "UPDATE projects SET config_json = '{\"orchestration\":{\"deployCommand\":\"echo deploy\"}}' WHERE id = (SELECT project_id FROM sessions WHERE id = 'sess-manager');".to_owned()).await;
    let with_deploy = registered(SessionRole::Manager, true, true, false);
    assert!(with_deploy.iter().any(|n| n == "deploy"));
    assert_eq!(listed(&r, MANAGER).await, with_deploy);

    exec(
        &r,
        "INSERT INTO project_links (id, project_a_id, project_b_id, created_at)
         SELECT 'link-1', project_id, project_id, 't' FROM sessions WHERE id = 'sess-manager';"
            .to_owned(),
    )
    .await;
    let with_links = registered(SessionRole::Manager, true, true, true);
    assert!(with_links.iter().any(|n| n == "peer_message"));
    assert_eq!(listed(&r, MANAGER).await, with_links);
}

#[tokio::test]
async fn a_link_to_another_project_shows_the_peer_tools_from_either_side() {
    let r = rig().await;
    exec(
        &r,
        "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('proj-other', 'other', '/o', '/v', 't');".to_owned(),
    )
    .await;
    let without = registered(SessionRole::Manager, false, false, false);
    assert_eq!(listed(&r, MANAGER).await, without);
    let with = registered(SessionRole::Manager, false, false, true);
    assert_ne!(without, with, "the peer tools are the difference");
    for (a, b) in [
        ("(SELECT project_id FROM sessions WHERE id = 'sess-manager')", "'proj-other'"),
        ("'proj-other'", "(SELECT project_id FROM sessions WHERE id = 'sess-manager')"),
    ] {
        exec(&r, format!("DELETE FROM project_links; INSERT INTO project_links (id, project_a_id, project_b_id, created_at) VALUES ('link-1', {a}, {b}, 't');")).await;
        assert_eq!(listed(&r, MANAGER).await, with, "link {a} / {b}");
    }
}

#[tokio::test]
async fn a_deploy_command_in_the_platform_override_is_not_a_deploy_command_the_platform_has_no_such_key() {
    let r = rig().await;
    exec(&r, "INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, '{\"orchestration\":{\"deployCommand\":\"echo deploy\"}}', 't') ON CONFLICT(id) DO UPDATE SET override_json = excluded.override_json;".to_owned()).await;
    let listed = listed(&r, MANAGER).await;
    assert!(!listed.iter().any(|n| n == "deploy"));
    assert_eq!(listed, registered(SessionRole::Manager, false, false, false));
}

#[tokio::test]
async fn an_unsupervised_daemon_lists_no_daemon_restart_and_refuses_it_by_name() {
    let r = rig().await;
    assert!(!listed(&r, MANAGER).await.iter().any(|n| n == "daemon_restart"));
    let refused = post(&r, MANAGER, &rpc(3, "tools/call", json!({ "name": "daemon_restart", "arguments": {} }))).await;
    assert_eq!(refused.json()["error"]["message"], "tool 'daemon_restart' not found", "{}", refused.body);
}

#[tokio::test]
async fn a_registered_tool_that_is_not_served_yet_fails_as_an_unknown_tool_does() {
    let r = rig().await;
    let reply = post(&r, MANAGER, &rpc(3, "tools/call", json!({ "name": "worker_list", "arguments": {} }))).await;
    let body = reply.json();
    assert_eq!(
        (body["error"]["code"].clone(), body["error"]["message"].clone()),
        (json!(-32602), json!("tool 'worker_list' not found")),
        "{}",
        reply.body
    );
}

#[tokio::test]
async fn recycle_me_is_served_to_a_manager_through_the_recycler_and_is_unknown_to_a_worker() {
    let r = rig().await;
    let call = rpc(3, "tools/call", json!({ "name": "recycle_me", "arguments": { "continuationPrompt": "x" } }));
    let served = post(&r, MANAGER, &call).await.json();
    assert_eq!(
        served["result"]["content"][0]["text"], r#"{"error":"recycling is not available on this daemon"}"#,
        "a manager's call reaches the recycler"
    );
    let refused = post(&r, WORKER, &call).await.json();
    assert_eq!(
        (refused["error"]["code"].clone(), refused["error"]["message"].clone()),
        (json!(-32602), json!("tool 'recycle_me' not found")),
        "a worker never sees it"
    );
}

#[tokio::test]
async fn a_manager_files_a_request_through_the_mount_and_a_worker_cannot_call_the_tool() {
    let r = rig().await;
    let ask = rpc(3, "tools/call", json!({ "name": "question_ask", "arguments": { "title": "t", "body": "b" } }));
    let reply = post(&r, MANAGER, &ask).await;
    let text = reply.json()["result"]["content"][0]["text"].as_str().unwrap_or_else(|| panic!("{}", reply.body)).to_owned();
    let id = serde_json::from_str::<Value>(&text).unwrap()["questionId"].as_str().unwrap().to_owned();
    let filed: Option<String> =
        r.state.store.call(move |c| Ok(c.query_row("SELECT session_id FROM questions WHERE id = ?", [id], |row| row.get(0))?)).await.ok();
    assert_eq!(filed.as_deref(), Some(MANAGER));
    let refused = post(&r, WORKER, &ask).await;
    assert_eq!(refused.json()["error"]["message"], "tool 'question_ask' not found", "{}", refused.body);
}

#[tokio::test]
async fn the_token_is_checked_before_the_role_and_a_wrong_one_never_learns_the_role() {
    let r = rig().await;
    for session in [MANAGER, "sess-platform"] {
        let none = request(&r, "POST", session, None, INITIALIZE).await;
        assert_eq!((none.status, none.json()), (StatusCode::UNAUTHORIZED, json!({ "error": "unauthorized" })), "{session} without a token");
        let wrong = request(&r, "POST", session, Some("not-the-token"), INITIALIZE).await;
        assert_eq!(
            (wrong.status, wrong.json()),
            (StatusCode::UNAUTHORIZED, json!({ "error": "unauthorized" })),
            "{session} with a wrong token"
        );
    }
}

#[derive(Default)]
struct Noted(std::sync::Mutex<Vec<(String, String)>>);

impl loom_mcp::McpSeen for Noted {
    fn note_mcp_request(&self, session_id: &str, router: &str) {
        self.0.lock().unwrap().push((session_id.to_owned(), router.to_owned()));
    }
}

impl Noted {
    fn all(&self) -> Vec<(String, String)> {
        self.0.lock().unwrap().clone()
    }
}

#[tokio::test]
async fn an_authorized_request_is_noted_as_that_sessions_first_contact_even_when_the_role_gate_then_refuses_it() {
    let noted = Arc::new(Noted::default());
    let r = seeded({
        let noted = Arc::clone(&noted);
        move |state| state.mcp_seen = noted
    })
    .await;
    assert_eq!(post(&r, MANAGER, INITIALIZE).await.status, StatusCode::OK);
    assert_eq!(noted.all(), [(MANAGER.to_owned(), loom_mcp::MCP_ROUTER.to_owned())]);
    assert_eq!(post(&r, "sess-platform", INITIALIZE).await.status, StatusCode::NOT_FOUND);
    assert_eq!(noted.all().len(), 2, "TS marks before the role check, so a session the role gate refuses is still noted");
    assert_eq!(noted.all()[1].0, "sess-platform");
}

#[tokio::test]
async fn a_request_the_guard_refuses_notes_nothing_so_no_caller_can_release_a_waiting_nudge() {
    let noted = Arc::new(Noted::default());
    let r = seeded({
        let noted = Arc::clone(&noted);
        move |state| state.mcp_seen = noted
    })
    .await;
    request(&r, "POST", MANAGER, None, INITIALIZE).await;
    request(&r, "POST", MANAGER, Some("not-the-token"), INITIALIZE).await;
    assert_eq!(noted.all(), Vec::<(String, String)>::new(), "an unauthenticated or wrongly authenticated request marks nothing");
}

#[tokio::test]
async fn a_request_to_the_task_router_is_not_a_first_contact_with_the_orchestration_one() {
    let noted = Arc::new(Noted::default());
    let r = seeded({
        let noted = Arc::clone(&noted);
        move |state| state.mcp_seen = noted
    })
    .await;
    let auth = format!("Bearer {TOKEN}");
    let headers =
        [("accept", "application/json, text/event-stream"), ("content-type", "application/json"), ("authorization", auth.as_str())];
    let (status, _, body) = send_full(&r.router, "POST", &format!("/mcp/{MANAGER}"), &headers, INITIALIZE, Some(LOOPBACK)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(noted.all().is_empty());
}

#[tokio::test]
async fn a_session_with_no_live_process_notes_nothing_even_with_its_token() {
    let noted = Arc::new(Noted::default());
    let r = seeded({
        let noted = Arc::clone(&noted);
        move |state| {
            state.mcp_seen = noted;
            state.liveness = Arc::new(|_: &str| false);
        }
    })
    .await;
    assert_eq!(post(&r, MANAGER, INITIALIZE).await.status, StatusCode::UNAUTHORIZED);
    assert!(noted.all().is_empty());
}

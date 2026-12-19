use axum::http::StatusCode;
use serde_json::{json, Value};

use crate::fixture::{rig, rig_with, Rig};

fn keys(v: &Value) -> Vec<&str> {
    v.as_object().unwrap().keys().map(String::as_str).collect()
}

async fn exec(r: &Rig, sql: String) {
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
}

async fn setup_home_id(r: &Rig) -> String {
    r.state.store.setup_home_project_id().await.unwrap().expect("the fixture database carries the setup home")
}

/// An operator-shaped agent in the setup home, bound to a profile of `role`, pinned as the lead marker.
async fn pinned_lead(r: &Rig, role: &str) -> String {
    let home = setup_home_id(r).await;
    exec(
        r,
        format!(
            "INSERT INTO profiles (id, name, role) VALUES ('lead-profile', 'Lead Profile', '{role}');
             INSERT INTO agents (id, project_id, name, profile_id, position) VALUES ('lead-agent', '{home}', 'Pinned Lead', 'lead-profile', 99);
             INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES ('setup.platformLeadAgentId', 'lead-agent', 't');"
        ),
    )
    .await;
    "lead-agent".into()
}

/// The fixture database carries no platform home (a non-dev install seeds none): this adds the reserved "Loom Platform" project with one agent.
async fn add_platform_home(r: &Rig) -> (String, String) {
    exec(
        r,
        "INSERT INTO projects (id, name, repo_path, vault_path, reserved, created_at) VALUES ('plat-home', 'Loom Platform', '/home/platform', '', 1, '2026-01-01T00:00:00.000Z');
         INSERT INTO agents (id, project_id, name, position) VALUES ('plat-agent', 'plat-home', 'Platform Lead', 0);"
            .into(),
    )
    .await;
    ("plat-home".into(), "plat-agent".into())
}

#[tokio::test]
async fn the_platform_home_is_always_200_and_names_no_project_when_none_is_live() {
    let r = rig().await;
    assert_eq!(
        r.call("GET", "/api/platform/home", "").await,
        (StatusCode::OK, json!({ "project": null, "agents": [], "liveSessions": [] })),
        "no platform home is seeded here"
    );
    add_platform_home(&r).await;
    exec(&r, "UPDATE projects SET archived_at = '2026-02-02T00:00:00.000Z' WHERE reserved = 1".into()).await;
    let (status, body) = r.call("GET", "/api/platform/home", "").await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "project": null, "agents": [], "liveSessions": [] })));
}

#[tokio::test]
async fn the_platform_home_lists_the_reserved_project_its_agents_and_only_their_live_sessions() {
    let r = rig().await;
    let (home, agent) = add_platform_home(&r).await;
    let (status, body) = r.call("GET", "/api/platform/home", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(keys(&body), ["project", "agents", "liveSessions"]);
    assert_eq!((body["project"]["name"].as_str(), body["project"]["reserved"].as_bool()), (Some("Loom Platform"), Some(true)));
    assert_eq!(body["agents"].as_array().unwrap().len(), 1);
    exec(
        &r,
        format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state, role) VALUES
               ('s-live', '{home}', '{agent}', '/c', 'c1', 'a1', 'live', 'auditor'),
               ('s-exited', '{home}', '{agent}', '/c', 'c2', 'a2', 'exited', 'auditor');"
        ),
    )
    .await;
    let (_, body) = r.call("GET", "/api/platform/home", "").await;
    let live = body["liveSessions"].as_array().unwrap();
    assert_eq!(live.len(), 1, "{body}");
    assert_eq!(keys(&live[0]), ["id", "agentId", "role", "processState", "busy", "createdAt", "lastActivity"]);
    assert_eq!(live[0]["id"], "s-live");
    assert_eq!(live[0]["agentId"], json!(agent));
    assert_eq!(live[0]["role"], "auditor");
}

#[tokio::test]
async fn both_homes_mask_the_delivered_secrets() {
    let r = rig().await;
    add_platform_home(&r).await;
    exec(&r, "UPDATE projects SET config_json = '{\"sessionEnv\":{\"API_TOKEN\":\"hunter2-plaintext\"}}' WHERE reserved = 1".into()).await;
    for path in ["/api/platform/home", "/api/setup/home"] {
        let (status, body) = r.call("GET", path, "").await;
        assert_eq!(status, StatusCode::OK, "{path}");
        let text = body.to_string();
        assert!(!text.contains("hunter2-plaintext"), "{path} leaks a delivered secret: {text}");
        assert!(body["project"]["config"]["sessionEnv"]["API_TOKEN"].is_string(), "{path} keeps the key: {text}");
    }
}

#[tokio::test]
async fn an_archived_setup_home_is_a_404() {
    let r = rig().await;
    exec(&r, "UPDATE projects SET archived_at = '2026-02-02T00:00:00.000Z' WHERE reserved = 1".into()).await;
    assert_eq!(r.call("GET", "/api/setup/home", "").await, (StatusCode::NOT_FOUND, json!({ "error": "no reserved setup home" })));
}

#[tokio::test]
async fn the_setup_home_answers_the_reference_members_in_order_and_no_lead_on_a_dev_install() {
    let r = rig().await;
    let (status, body) = r.call("GET", "/api/setup/home", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(keys(&body), ["project", "agents", "liveSessions", "resolvedLead", "seededAgentIds"]);
    assert_eq!(body["resolvedLead"], json!({ "agentId": null, "role": null }));
    assert_eq!(keys(&body["seededAgentIds"]), ["workspaceAuditor", "companion"]);
    assert_eq!(body["project"]["reserved"], true);
}

#[tokio::test]
async fn off_dev_the_resolved_lead_is_the_marked_agent_and_its_role_follows_its_current_profile() {
    let r = rig_with(|s| s.skills.dev = false).await;
    let lead = pinned_lead(&r, "manager").await;
    let (_, body) = r.call("GET", "/api/setup/home", "").await;
    assert_eq!(
        body["resolvedLead"],
        json!({ "agentId": lead, "role": "setup" }),
        "a marked agent that is not on a platform profile is the setup operator"
    );
    exec(&r, "UPDATE profiles SET role = 'platform' WHERE id = 'lead-profile'".into()).await;
    let (_, body) = r.call("GET", "/api/setup/home", "").await;
    assert_eq!(body["resolvedLead"], json!({ "agentId": lead, "role": "platform" }));
}

#[tokio::test]
async fn the_standing_agents_are_found_by_their_markers_and_never_by_name() {
    let r = rig().await;
    let home = setup_home_id(&r).await;
    exec(
        &r,
        format!(
            "DELETE FROM app_meta WHERE key IN ('setup.workspaceAuditorAgentId', 'setup.companionAgentId');
             INSERT INTO agents (id, project_id, name, position) VALUES ('aud', '{home}', 'Workspace Auditor Twin', 98), ('comp', '{home}', 'Companion', 99);
             INSERT INTO app_meta (key, value, updated_at) VALUES ('setup.workspaceAuditorAgentId', 'aud', 't');"
        ),
    )
    .await;
    let (_, body) = r.call("GET", "/api/setup/home", "").await;
    assert_eq!(body["seededAgentIds"], json!({ "workspaceAuditor": "aud", "companion": null }));
}

#[tokio::test]
async fn the_home_reads_are_public_and_not_reachable_remotely() {
    let r = rig().await;
    for path in ["/api/platform/home", "/api/setup/home"] {
        let (status, _, _) = crate::fixture::send_full(&r.router, "GET", path, &[], "", Some(crate::fixture::LOOPBACK)).await;
        assert_eq!(status, StatusCode::OK, "{path} needs no credential on loopback");
        assert_eq!(crate::remote_tier::remote_tier("GET", path), crate::remote_tier::RemoteTier::Zero, "{path}");
    }
}

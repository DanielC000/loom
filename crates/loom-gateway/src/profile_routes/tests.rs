use std::sync::atomic::{AtomicUsize, Ordering};

use axum::http::StatusCode;
use loom_contract::agent::{Agent, CapabilityGrant, Profile};
use loom_contract::enums::{ConnectionAuthScheme, SessionRole};
use loom_store::NewConnection;
use serde_json::{json, Value};

use crate::fixture::{rig, Rig};

fn uniq(prefix: &str) -> String {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    format!("{prefix}-{}", NEXT.fetch_add(1, Ordering::SeqCst))
}

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

fn keys(row: &Value) -> Vec<&str> {
    row.as_object().unwrap().keys().map(String::as_str).collect()
}

async fn post(r: &Rig, body: Value) -> (StatusCode, Value) {
    r.call("POST", "/api/profiles", &body.to_string()).await
}

async fn put(r: &Rig, id: &str, body: Value) -> (StatusCode, Value) {
    r.call("PUT", &format!("/api/profiles/{id}"), &body.to_string()).await
}

async fn get(r: &Rig, id: &str) -> (StatusCode, Value) {
    r.call("GET", &format!("/api/profiles/{id}"), "").await
}

async fn make(r: &Rig, body: Value) -> Value {
    let (status, row) = post(r, body).await;
    assert_eq!(status, StatusCode::CREATED, "{row}");
    row
}

fn id(row: &Value) -> String {
    row["id"].as_str().unwrap().to_owned()
}

async fn connection(r: &Rig, host: &str, scheme: ConnectionAuthScheme) -> String {
    r.state.store.connection_create(NewConnection::new(&uniq("conn"), host, scheme, "blob")).await.unwrap().id
}

async fn bind_agent(r: &Rig, profile_id: &str, capabilities: usize) -> String {
    let (project, agent) = (uniq("proj"), uniq("agent"));
    r.add_project(&project, &format!("Name {project}"), "").await;
    let agent_row = Agent {
        id: agent.clone(),
        project_id: project,
        name: agent.clone(),
        startup_prompt: String::new(),
        position: 0,
        profile_id: Some(profile_id.into()),
        endpoint: false,
        io_schema: Value::Null,
        connections: vec![],
        capabilities: (0..capabilities).map(|i| CapabilityGrant { slug: format!("cap{i}"), connection_id: None }).collect(),
    };
    r.state.store.agent_insert(agent_row).await.unwrap();
    agent
}

async fn reach_events(r: &Rig, profile_id: &str) -> Vec<Value> {
    let all = r.state.store.events_since(0, 100_000).await.unwrap();
    let ours = all.into_iter().filter(|e| e.event.kind == "profile_grant_reach");
    ours.filter_map(|e| e.event.detail).filter(|d| d["profileId"] == profile_id).collect()
}

async fn stored(r: &Rig, role: Option<SessionRole>) -> String {
    let profile = Profile {
        id: uniq("stored"),
        name: uniq("Stored"),
        role,
        description: String::new(),
        allow_delta: vec![],
        skills: None,
        model: None,
        icon: None,
        browser_testing: false,
        document_conversion: false,
        vault_write: false,
        restricted_tools: false,
        no_commit: false,
        harness: None,
        codex_provider: None,
    };
    let id = profile.id.clone();
    r.state.store.profile_insert(profile).await.unwrap();
    id
}

#[tokio::test]
async fn a_created_profile_answers_201_in_the_reference_order_and_reads_back_with_bundled_last() {
    let r = rig().await;
    let name = uniq("Rig");
    let created = make(&r, json!({ "name": name, "role": "worker", "description": "d" })).await;
    assert_eq!(
        keys(&created),
        [
            "id",
            "name",
            "role",
            "description",
            "allowDelta",
            "skills",
            "model",
            "icon",
            "browserTesting",
            "documentConversion",
            "vaultWrite",
            "restrictedTools",
            "noCommit",
            "codexProvider"
        ]
    );
    assert_eq!(created["codexProvider"], Value::Null, "the inserted object carries a present null provider");
    assert_eq!(id(&created).len(), 36, "a v4 uuid");
    let (status, row) = get(&r, &id(&created)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        keys(&row),
        [
            "id",
            "name",
            "role",
            "description",
            "allowDelta",
            "skills",
            "model",
            "icon",
            "browserTesting",
            "documentConversion",
            "vaultWrite",
            "restrictedTools",
            "noCommit",
            "bundled"
        ]
    );
    assert_eq!((&row["name"], &row["role"], &row["bundled"]), (&json!(name), &json!("worker"), &json!(false)));
    let (_, listed) = r.call("GET", "/api/profiles", "").await;
    let found = listed.as_array().unwrap().iter().find(|p| p["id"] == created["id"]).unwrap();
    assert_eq!(found, &row, "the list row is the read row");
    let by_name = |p: &Value| loom_contract::profile::bundled::bundled_profile_by_name(p["name"].as_str().unwrap()).is_some();
    assert!(
        listed.as_array().unwrap().iter().all(|p| p["bundled"] == by_name(p)),
        "bundled follows the NAME (card d7e58e64 replaced the all-false stand-in)"
    );
    assert_eq!(get(&r, "no-such-profile").await, (StatusCode::NOT_FOUND, json!({ "error": "profile not found" })));
}

#[tokio::test]
async fn a_validated_provider_round_trips_byte_identically_whatever_order_it_was_sent_in() {
    let r = rig().await;
    let conn = connection(&r, "api.acme.test", ConnectionAuthScheme::ApiKey).await;
    let body = format!(
        r#"{{"name":"{}","harness":"codex","codexProvider":{{"connectionId":"{conn}","baseUrl":"https://api.acme.test/v1","id":"acme"}}}}"#,
        uniq("Prov")
    );
    let (status, created) = r.call("POST", "/api/profiles", &body).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let canonical = format!(r#"{{"id":"acme","baseUrl":"https://api.acme.test/v1","connectionId":"{conn}"}}"#);
    assert_eq!(serde_json::to_string(&created["codexProvider"]).unwrap(), canonical);
    let (_, row) = get(&r, &id(&created)).await;
    assert_eq!(serde_json::to_string(&row["codexProvider"]).unwrap(), canonical);
    assert_eq!(row["harness"], "codex");
}

#[tokio::test]
async fn a_create_is_refused_in_order_and_stores_nothing() {
    let r = rig().await;
    let before = r.call("GET", "/api/profiles", "").await.1.as_array().unwrap().len();
    let (status, body) = r.call("POST", "/api/profiles", "[1]").await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "invalid profile: (root): Invalid input: expected object, received array")
    );
    let (_, body) = post(&r, json!({})).await;
    assert_eq!(error(&body), "invalid profile: name: Invalid input: expected string, received undefined");
    let (_, body) = post(&r, json!({ "name": "n", "connections": [] })).await;
    assert!(error(&body).starts_with("invalid profile: connections are no longer profile fields"), "{body}");
    let (_, body) = post(&r, json!({ "name": "n", "harness": "codex", "codexProvider": { "id": "acme" } })).await;
    assert_eq!(
        error(&body),
        "invalid profile: a custom codexProvider needs both baseUrl and connectionId (the stored Connection holding the API key)"
    );
    let suffix = " — until the codex model provider is fixed or cleared on this profile, no save of this profile can succeed";
    let provider = |conn: &str, url: &str| json!({ "name": "n", "harness": "codex", "codexProvider": { "id": "acme", "baseUrl": url, "connectionId": conn } });
    let (status, body) = post(&r, provider("ghost", "https://api.acme.test/v1")).await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, format!("codexProvider.connectionId \"ghost\" names no stored Connection{suffix}").as_str())
    );
    let oauth = connection(&r, "api.acme.test", ConnectionAuthScheme::Oauth2).await;
    let (_, body) = post(&r, provider(&oauth, "https://api.acme.test/v1")).await;
    assert_eq!(
        error(&body),
        format!("codexProvider.connectionId must name an api-key or bearer Connection (this one is \"oauth2\"){suffix}")
    );
    let other = connection(&r, "other.test", ConnectionAuthScheme::Bearer).await;
    let (_, body) = post(&r, provider(&other, "https://api.acme.test/v1")).await;
    assert_eq!(
        error(&body),
        format!("codexProvider.baseUrl host (api.acme.test) must equal the Connection's host (other.test) — the key may only be sent to the host it was stored for{suffix}")
    );
    let after = r.call("GET", "/api/profiles", "").await.1.as_array().unwrap().len();
    assert_eq!(after, before, "no refused create stored a row");
}

#[tokio::test]
async fn a_create_or_an_edit_with_a_cmd_exe_operator_in_the_model_is_refused_and_the_stored_model_stays() {
    let r = rig().await;
    let message = "invalid profile: model: model may only contain letters, digits and . _ : / @ + [ ] - (no spaces or shell characters), max 200 characters";
    let (status, body) = post(&r, json!({ "name": uniq("Evil"), "model": "x&calc" })).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, message));
    let created = make(&r, json!({ "name": uniq("Model"), "model": "claude-opus-4-8[1m]", "role": "worker" })).await;
    let (status, body) = put(&r, &id(&created), json!({ "model": "x|calc" })).await;
    assert_eq!((status, error(&body)), (StatusCode::BAD_REQUEST, message));
    assert_eq!(get(&r, &id(&created)).await.1["model"], "claude-opus-4-8[1m]");
}

#[tokio::test]
async fn an_edit_of_an_unknown_profile_is_404_and_a_read_row_can_be_sent_straight_back() {
    let r = rig().await;
    assert_eq!(
        put(&r, "ghost", json!({ "name": "" })).await,
        (StatusCode::NOT_FOUND, json!({ "error": "profile not found" })),
        "404 before validation"
    );
    let created = make(&r, json!({ "name": uniq("Echo"), "role": "worker" })).await;
    let (_, mut row) = get(&r, &id(&created)).await;
    row["grantReach"] = json!({ "addedKeys": ["role"] });
    row["customized"] = json!(true);
    row["updateAvailable"] = json!(false);
    let (status, saved) = put(&r, &id(&created), row.clone()).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["name"], row["name"]);
    assert!(saved.get("grantReach").is_none() && saved.get("bundled").is_none(), "{saved}");
}

#[tokio::test]
async fn a_string_body_spreads_by_utf16_unit_so_one_astral_character_names_two_keys() {
    let r = rig().await;
    let pid = id(&make(&r, json!({ "name": uniq("Spread") })).await);
    let (status, body) = put(&r, &pid, json!("\u{1F600}")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error(&body).contains("Unrecognized keys: \"0\", \"1\""), "{body}");
}

#[tokio::test]
async fn an_edit_merges_over_the_stored_profile_and_null_clears_what_is_nullable() {
    let r = rig().await;
    let created =
        make(&r, json!({ "name": uniq("Merge"), "model": "m", "icon": "i", "skills": ["a"], "description": "old", "role": "worker" }))
            .await;
    let pid = id(&created);
    let (status, saved) = put(&r, &pid, json!({ "description": "new" })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (&saved["description"], &saved["model"], &saved["icon"], &saved["skills"], &saved["role"]),
        (&json!("new"), &json!("m"), &json!("i"), &json!(["a"]), &json!("worker"))
    );
    let (_, saved) = put(&r, &pid, json!({ "model": null, "icon": null, "skills": null, "role": null })).await;
    assert_eq!(
        (&saved["model"], &saved["icon"], &saved["skills"], &saved["role"]),
        (&Value::Null, &Value::Null, &Value::Null, &Value::Null)
    );
    assert!(
        !keys(&saved).iter().any(|k| *k == "harness" || *k == "codexProvider"),
        "an unset harness and provider are absent from the saved row: {saved}"
    );
    assert_eq!(saved["grantReach"]["addedKeys"], json!(["role"]), "clearing a role is a reportable change");
}

#[tokio::test]
async fn an_edit_cannot_clear_a_harness_but_null_clears_the_provider() {
    let r = rig().await;
    let created = make(&r, json!({ "name": uniq("Cx"), "harness": "codex", "codexProvider": { "id": "ollama" } })).await;
    let pid = id(&created);
    let (_, saved) = put(&r, &pid, json!({ "description": "x" })).await;
    assert_eq!((&saved["harness"], &saved["codexProvider"]), (&json!("codex"), &json!({ "id": "ollama" })));
    let (status, body) = put(&r, &pid, json!({ "harness": null })).await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "invalid profile: harness: Invalid option: expected one of \"claude\"|\"codex\"")
    );
    let (_, saved) = put(&r, &pid, json!({ "codexProvider": null })).await;
    assert!(saved.get("codexProvider").is_none(), "{saved}");
    assert_eq!(saved["harness"], "codex");
}

#[tokio::test]
async fn an_edit_is_refused_by_the_role_rules_the_codex_rules_and_a_bound_agent() {
    let r = rig().await;
    let auditor = stored(&r, Some(SessionRole::Auditor)).await;
    let (status, body) = put(&r, &auditor, json!({ "role": "worker" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error(&body).starts_with("invalid profile: role \"worker\" may not be set here"), "{body}");
    assert_eq!(put(&r, &auditor, json!({ "description": "other fields stay editable" })).await.0, StatusCode::OK);

    let worker = id(&make(&r, json!({ "name": uniq("W"), "role": "worker" })).await);
    let (_, body) = put(&r, &worker, json!({ "role": "assistant" })).await;
    assert!(error(&body).starts_with("invalid profile: restrictedTools must be stated explicitly"), "{body}");
    assert_eq!(put(&r, &worker, json!({ "role": "assistant", "restrictedTools": false })).await.0, StatusCode::OK);

    let plain = id(&make(&r, json!({ "name": uniq("P") })).await);
    let (_, body) = put(&r, &plain, json!({ "harness": "codex", "restrictedTools": true })).await;
    assert!(error(&body).starts_with("invalid profile: restrictedTools is not supported on harness \"codex\""), "{body}");

    bind_agent(&r, &plain, 2).await;
    let (status, body) = put(&r, &plain, json!({ "harness": "codex" })).await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "cannot switch this profile to the codex harness: at least one agent bound to it carries its own capabilities grant, and codex mounts no stdio capability servers — remove the agent-level capabilities first (agent editor)"),
        "the flip refusal carries no invalid-profile prefix"
    );
    assert_eq!(get(&r, &plain).await.1.get("harness"), None, "nothing was saved");
}

#[tokio::test]
async fn an_edit_checks_the_provider_binding_like_a_create() {
    let r = rig().await;
    let pid = id(&make(&r, json!({ "name": uniq("B") })).await);
    let (status, body) = put(
        &r,
        &pid,
        json!({ "harness": "codex", "codexProvider": { "id": "acme", "baseUrl": "https://api.acme.test", "connectionId": "ghost" } }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        error(&body)
            .starts_with("codexProvider.connectionId \"ghost\" names no stored Connection — until the codex model provider is fixed"),
        "{body}"
    );
}

#[tokio::test]
async fn a_widening_edit_reports_who_it_reaches_and_files_one_event_after_the_save() {
    let r = rig().await;
    let pid = id(&make(&r, json!({ "name": uniq("Reach") })).await);
    let a1 = bind_agent(&r, &pid, 0).await;
    let a2 = bind_agent(&r, &pid, 0).await;
    let (status, saved) = put(&r, &pid, json!({ "vaultWrite": true })).await;
    assert_eq!(status, StatusCode::OK);
    let reach = &saved["grantReach"];
    assert_eq!((&reach["addedKeys"], &reach["agentCount"]), (&json!(["vaultWrite"]), &json!(2)));
    let mut names: Vec<_> = reach["agents"].as_array().unwrap().iter().map(|a| a["name"].as_str().unwrap().to_owned()).collect();
    names.sort();
    let mut want = vec![a1, a2];
    want.sort();
    assert_eq!(names, want);
    assert_eq!(saved["vaultWrite"], true, "the row is the saved one");
    let events = reach_events(&r, &pid).await;
    assert_eq!(events.len(), 1, "{events:?}");
    let name = saved["name"].clone();
    assert_eq!(
        (&events[0]["profileName"], &events[0]["source"], &events[0]["addedKeys"], &events[0]["agentCount"]),
        (&name, &json!("rest"), &json!(["vaultWrite"]), &json!(2))
    );
    let all = r.state.store.events_since(0, 100_000).await.unwrap();
    let row = all
        .iter()
        .find(|e| e.event.kind == "profile_grant_reach" && e.event.detail.as_ref().is_some_and(|d| d["profileId"] == pid.as_str()))
        .unwrap();
    assert_eq!(row.event.manager_session_id, "", "a profile is global: no owning session");
}

#[tokio::test]
async fn an_agent_bound_during_the_save_is_in_the_reach_because_the_agents_are_read_after_the_write() {
    let r = rig().await;
    let pid = id(&make(&r, json!({ "name": uniq("Late") })).await);
    let late = bind_agent(&r, &pid, 0).await;
    r.sql("UPDATE agents SET profile_id = NULL").await;
    let trigger =
        format!("CREATE TRIGGER bind_late AFTER UPDATE ON profiles BEGIN UPDATE agents SET profile_id = '{pid}' WHERE id = '{late}'; END");
    r.state.store.call(move |c| Ok(c.execute_batch(&trigger)?)).await.unwrap();
    let (status, saved) = put(&r, &pid, json!({ "vaultWrite": true })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!((&saved["grantReach"]["agentCount"], &saved["grantReach"]["agents"][0]["name"]), (&json!(1), &json!(late)));
    assert_eq!(reach_events(&r, &pid).await[0]["agentCount"], 1);
}

#[tokio::test]
async fn an_edit_that_widens_nothing_has_no_reach_and_files_nothing() {
    let r = rig().await;
    let pid = id(&make(&r, json!({ "name": uniq("Quiet"), "vaultWrite": true, "allowDelta": ["a"] })).await);
    bind_agent(&r, &pid, 0).await;
    for patch in [
        json!({ "vaultWrite": true }),
        json!({ "description": "x" }),
        json!({ "name": uniq("Renamed") }),
        json!({ "vaultWrite": false }),
        json!({ "allowDelta": [] }),
        json!({ "restrictedTools": true }),
    ] {
        let (status, saved) = put(&r, &pid, patch.clone()).await;
        assert_eq!(status, StatusCode::OK, "{patch}");
        assert!(saved.get("grantReach").is_none(), "{patch}: {saved}");
    }
    assert!(reach_events(&r, &pid).await.is_empty());
}

#[tokio::test]
async fn a_role_change_and_a_relaxed_restriction_are_reported_with_their_detail() {
    let r = rig().await;
    let pid = id(&make(&r, json!({ "name": uniq("Role"), "role": "worker", "restrictedTools": true })).await);
    bind_agent(&r, &pid, 0).await;
    let (_, saved) = put(&r, &pid, json!({ "role": "manager", "restrictedTools": false })).await;
    assert_eq!(saved["grantReach"]["addedKeys"], json!(["role", "restrictedTools"]));
    assert_eq!(saved["grantReach"]["roleChange"], json!({ "from": "worker", "to": "manager" }));
    assert_eq!(reach_events(&r, &pid).await.len(), 1);
}

#[tokio::test]
async fn a_failed_audit_write_never_fails_a_save_that_is_already_persisted() {
    let r = rig().await;
    let pid = id(&make(&r, json!({ "name": uniq("Audit") })).await);
    r.sql("ALTER TABLE orchestration_events RENAME TO orchestration_events_aside").await;
    let (status, saved) = put(&r, &pid, json!({ "vaultWrite": true })).await;
    r.sql("ALTER TABLE orchestration_events_aside RENAME TO orchestration_events").await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["grantReach"]["addedKeys"], json!(["vaultWrite"]), "the response half of the signal survives");
    assert_eq!(get(&r, &pid).await.1["vaultWrite"], true, "the save is kept");
    assert!(reach_events(&r, &pid).await.is_empty());
}

#[tokio::test]
async fn a_delete_is_idempotent_and_a_plain_profile_answers_just_ok() {
    let r = rig().await;
    assert_eq!(r.call("DELETE", "/api/profiles/ghost", "").await, (StatusCode::OK, json!({ "ok": true })));
    let pid = id(&make(&r, json!({ "name": uniq("Plain") })).await);
    assert_eq!(r.call("DELETE", &format!("/api/profiles/{pid}"), "").await, (StatusCode::OK, json!({ "ok": true })));
    assert_eq!(get(&r, &pid).await.0, StatusCode::NOT_FOUND);
    assert_eq!(r.call("DELETE", &format!("/api/profiles/{pid}"), "").await, (StatusCode::OK, json!({ "ok": true })));
    assert!(reach_events(&r, &pid).await.is_empty());
}

#[tokio::test]
async fn deleting_a_restricted_profile_reports_the_reach_and_files_the_event_after_the_delete() {
    let r = rig().await;
    let pid = id(&make(&r, json!({ "name": uniq("Gone"), "restrictedTools": true })).await);
    let agent = bind_agent(&r, &pid, 0).await;
    let (status, body) = r.call("DELETE", &format!("/api/profiles/{pid}"), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (&body["ok"], &body["grantReach"]["addedKeys"], &body["grantReach"]["agentCount"], &body["grantReach"]["agents"][0]["name"]),
        (&json!(true), &json!(["restrictedTools"]), &json!(1), &json!(agent))
    );
    assert_eq!(get(&r, &pid).await.0, StatusCode::NOT_FOUND);
    let events = reach_events(&r, &pid).await;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["source"], "rest");
    assert!(events[0]["profileName"].as_str().unwrap().starts_with("Gone-"));
}

#[tokio::test]
async fn deleting_a_profile_that_only_carries_grants_widens_nothing() {
    let r = rig().await;
    let pid = id(&make(&r, json!({ "name": uniq("Granted"), "vaultWrite": true, "browserTesting": true, "allowDelta": ["x"] })).await);
    bind_agent(&r, &pid, 0).await;
    assert_eq!(r.call("DELETE", &format!("/api/profiles/{pid}"), "").await, (StatusCode::OK, json!({ "ok": true })));
    assert!(reach_events(&r, &pid).await.is_empty());
}

#[tokio::test]
async fn a_fault_reading_the_agents_aborts_the_delete_before_the_row_is_gone() {
    let r = rig().await;
    let pid = id(&make(&r, json!({ "name": uniq("Held"), "restrictedTools": true })).await);
    bind_agent(&r, &pid, 0).await;
    r.sql("ALTER TABLE agents RENAME TO agents_aside").await;
    let (status, _) = r.call("DELETE", &format!("/api/profiles/{pid}"), "").await;
    r.sql("ALTER TABLE agents_aside RENAME TO agents").await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(get(&r, &pid).await.0, StatusCode::OK, "the profile is still there");
    assert!(reach_events(&r, &pid).await.is_empty(), "and no event was filed");
}

mod bundled;

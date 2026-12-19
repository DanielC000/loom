use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::http::StatusCode;
use loom_contract::agent::{Agent, CapabilityGrant, Profile};
use loom_contract::enums::{ConnectionAuthScheme, Harness, SessionRole};
use loom_store::NewConnection;
use serde_json::{json, Value};

use crate::fixture::{link_dir, rig, skip, Rig};

const NOTE: &str = "This grant reaches only a session spawned FRESH after this save — a session that is merely resumed or recycled keeps whatever connections it already had.";

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

fn keys(row: &Value) -> Vec<&str> {
    row.as_object().unwrap().keys().map(String::as_str).collect()
}

async fn plant(r: &Rig, sql: String) {
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
}

async fn with_project() -> Rig {
    let r = rig().await;
    r.add_project("p", "Project P", "").await;
    r
}

async fn create(r: &Rig, project: &str, body: Value) -> (StatusCode, Value) {
    r.call("POST", &format!("/api/projects/{project}/agents"), &body.to_string()).await
}

async fn made(r: &Rig, name: &str) -> String {
    let (status, row) = create(r, "p", json!({ "name": name })).await;
    assert_eq!(status, StatusCode::CREATED, "{row}");
    row["id"].as_str().unwrap().to_owned()
}

async fn edit(r: &Rig, id: &str, body: Value) -> (StatusCode, Value) {
    r.call("POST", &format!("/api/agents/{id}"), &body.to_string()).await
}

async fn grant(r: &Rig, id: &str, body: Value) -> (StatusCode, Value) {
    r.call("POST", &format!("/api/agents/{id}/connections"), &body.to_string()).await
}

async fn stored(r: &Rig, id: &str) -> Agent {
    r.state.store.agent_get(id.into()).await.unwrap().unwrap()
}

async fn profile(r: &Rig, id: &str, role: Option<SessionRole>, harness: Option<Harness>, vault_write: bool) {
    let row = Profile {
        id: id.into(),
        name: id.into(),
        role,
        description: String::new(),
        allow_delta: vec![],
        skills: None,
        model: None,
        icon: None,
        browser_testing: false,
        document_conversion: false,
        vault_write,
        restricted_tools: false,
        no_commit: false,
        harness,
        codex_provider: None,
    };
    r.state.store.profile_insert(row).await.unwrap();
}

async fn connection(r: &Rig, name: &str, project: Option<&str>, scheme: ConnectionAuthScheme) -> String {
    let mut new = NewConnection::new(name, "api.test", scheme, "blob");
    new.project_id = project.map(str::to_owned);
    r.state.store.connection_create(new).await.unwrap().id
}

async fn events(r: &Rig, kind: &str) -> Vec<Value> {
    let all = r.state.store.events_since(0, 100_000).await.unwrap();
    all.into_iter().filter(|e| e.event.kind == kind).filter_map(|e| e.event.detail).collect()
}

async fn jobs_during<F: std::future::Future>(r: &Rig, work: F) -> (usize, F::Output) {
    let jobs = Arc::new(AtomicUsize::new(0));
    let counter = jobs.clone();
    r.state.store.set_job_hook(move || {
        counter.fetch_add(1, Ordering::SeqCst);
    });
    let out = work.await;
    r.state.store.set_job_hook(|| {});
    (jobs.load(Ordering::SeqCst), out)
}

#[tokio::test]
async fn an_unknown_project_lists_no_agents_and_the_two_lists_are_ordered() {
    let r = with_project().await;
    assert_eq!(r.call("GET", "/api/projects/nope/agents", "").await, (StatusCode::OK, json!([])));
    made(&r, "Beta").await;
    made(&r, "Alpha").await;
    r.add_project("q", "Another", "").await;
    create(&r, "q", json!({"name": "Gamma"})).await;
    let (_, mine) = r.call("GET", "/api/projects/p/agents", "").await;
    assert_eq!(mine.as_array().unwrap().iter().map(|a| a["name"].as_str().unwrap()).collect::<Vec<_>>(), ["Beta", "Alpha"]);
    let (_, all) = r.call("GET", "/api/agents", "").await;
    let ours = ["Another", "Project P"];
    let rows: Vec<(&str, &str)> = all
        .as_array()
        .unwrap()
        .iter()
        .map(|a| (a["projectName"].as_str().unwrap(), a["name"].as_str().unwrap()))
        .filter(|(project, _)| ours.contains(project))
        .collect();
    assert_eq!(rows, [("Another", "Gamma"), ("Project P", "Beta"), ("Project P", "Alpha")]);
}

#[tokio::test]
async fn a_created_agent_answers_201_with_the_reference_keys_and_a_position_after_its_siblings() {
    let r = with_project().await;
    made(&r, "First").await;
    let (status, row) = create(&r, "p", json!({"name": "  Second  ", "startupPrompt": "a\u{1}b"})).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        keys(&row),
        ["id", "projectId", "name", "startupPrompt", "position", "profileId", "endpoint", "ioSchema", "connections", "capabilities"]
    );
    assert_eq!((row["name"].as_str(), row["startupPrompt"].as_str(), row["position"].as_i64()), (Some("Second"), Some("ab"), Some(1)));
    assert_eq!((&row["profileId"], &row["endpoint"], &row["ioSchema"]), (&Value::Null, &json!(false), &Value::Null));
    assert_eq!(create(&r, "p", json!({"name": "Third", "startupPrompt": null})).await.1["startupPrompt"], "");
}

#[tokio::test]
async fn a_create_refuses_in_the_reference_order() {
    let r = with_project().await;
    assert_eq!(
        create(&r, "nope", json!({})).await,
        (StatusCode::NOT_FOUND, json!({"error": "project not found"})),
        "the project comes before the name"
    );
    for bad in [json!({}), json!({"name": ""}), json!({"name": 5}), json!({"name": null})] {
        assert_eq!(create(&r, "p", bad).await, (StatusCode::BAD_REQUEST, json!({"error": "name required"})));
    }
    assert_eq!(error(&create(&r, "p", json!({"name": "   "})).await.1), "name must not be empty");
    made(&r, "Foo Bar").await;
    assert_eq!(error(&create(&r, "p", json!({"name": "FOO BAR"})).await.1), "another agent in this project is already named \"Foo Bar\"");
    assert!(error(&create(&r, "p", json!({"name": "foo-bar"})).await.1).contains("is too close to the agent \"Foo Bar\""));
    assert_eq!(r.state.store.agents_list("p".into()).await.unwrap().len(), 1, "a refusal writes nothing");
}

#[tokio::test]
async fn the_setup_homes_operator_names_are_reserved_there_and_only_there() {
    let r = with_project().await;
    let home = r.state.store.setup_home_project_id().await.unwrap().expect("the fixture database carries the setup home");
    for name in ["platform", "Setup Assistant"] {
        assert_eq!(
            error(&create(&r, &home, json!({ "name": name })).await.1),
            format!("\"{name}\" is reserved for a built-in agent of this project")
        );
    }
    assert_eq!(create(&r, "p", json!({"name": "Platform"})).await.0, StatusCode::CREATED);
}

#[tokio::test]
async fn a_start_up_prompt_that_is_not_text_is_a_500_after_the_name_checks_and_writes_nothing() {
    let r = with_project().await;
    assert_eq!(error(&create(&r, "p", json!({"name": "  ", "startupPrompt": 5})).await.1), "name must not be empty");
    let (status, body) = create(&r, "p", json!({"name": "A", "startupPrompt": 5})).await;
    assert_eq!(
        (status, body),
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"statusCode": 500, "error": "Internal Server Error", "message": "text.replace is not a function"})
        )
    );
    assert!(r.state.store.agents_list("p".into()).await.unwrap().is_empty());
}

/// Row (a) of the overflowing-number table: `1e400` reads as `Infinity` in the reference, which is not text, so it takes the same path as `5`.
#[tokio::test]
async fn a_start_up_prompt_of_an_overflowing_number_is_the_same_500_as_any_other_number() {
    let r = with_project().await;
    let (status, body) = r.call("POST", "/api/projects/p/agents", r#"{"name":"A","startupPrompt":1e400}"#).await;
    assert_eq!(
        (status, body),
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"statusCode": 500, "error": "Internal Server Error", "message": "text.replace is not a function"})
        )
    );
    assert!(r.state.store.agents_list("p".into()).await.unwrap().is_empty());
}

/// Row (b): `Infinity` is neither null nor a string, so the binding is not cleared.
#[tokio::test]
async fn a_profile_id_of_an_overflowing_number_is_refused_and_does_not_clear_the_binding() {
    let r = with_project().await;
    profile(&r, "pr", Some(SessionRole::Worker), None, false).await;
    let id = made(&r, "Scout").await;
    assert_eq!(edit(&r, &id, json!({"profileId": "pr"})).await.1["profileId"], "pr");
    let (status, body) = r.call("POST", &format!("/api/agents/{id}"), r#"{"profileId":-1e400}"#).await;
    assert_eq!((status, body), (StatusCode::BAD_REQUEST, json!({"error": "profileId must be a string or null"})));
    assert_eq!(stored(&r, &id).await.profile_id.as_deref(), Some("pr"));
}

/// The one route that keeps caller JSON: `JSON.stringify` writes each overflowing number as `null`, never the validators' stand-in.
#[tokio::test]
async fn an_overflowing_number_in_an_io_schema_is_stored_and_answered_as_null() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    let path = format!("/api/agents/{id}");
    let (status, row) = r.call("POST", &path, r#"{"ioSchema":{"maximum":1e400,"minimum":-1e400,"list":[1,1e999],"keep":1.5}}"#).await;
    assert_eq!((status, &row["ioSchema"]), (StatusCode::OK, &json!({"maximum": null, "minimum": null, "list": [1, null], "keep": 1.5})));
    let own = id.clone();
    let text: String =
        r.state.store.call(move |c| Ok(c.query_row("SELECT io_schema FROM agents WHERE id = ?", [own], |r| r.get(0))?)).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({"maximum": null, "minimum": null, "list": [1, null], "keep": 1.5}));
    assert!(!text.contains("e308"), "no stand-in reaches storage: {text}");
    let (status, row) = r.call("POST", &path, r#"{"ioSchema":1e400}"#).await;
    assert_eq!((status, &row["ioSchema"]), (StatusCode::OK, &Value::Null), "a root infinity is stored as null");
    assert_eq!(stored(&r, &id).await.io_schema, Value::Null);
}

#[tokio::test]
async fn an_edit_of_an_unknown_agent_is_a_404_before_the_body_is_judged() {
    let r = with_project().await;
    assert_eq!(edit(&r, "nope", json!({"name": 5})).await, (StatusCode::NOT_FOUND, json!({"error": "agent not found"})));
}

#[tokio::test]
async fn an_edit_refuses_by_key_in_the_reference_order_and_changes_nothing() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    assert_eq!(edit(&r, &id, json!({"profileId": "nope"})).await, (StatusCode::NOT_FOUND, json!({"error": "profile not found"})));
    assert_eq!(error(&edit(&r, &id, json!({"profileId": 1, "name": 1})).await.1), "name must be a string");
    assert_eq!(error(&edit(&r, &id, json!({"endpoint": "x", "profileId": 1})).await.1), "profileId must be a string or null");
    assert_eq!(error(&edit(&r, &id, json!({"connections": [1]})).await.1), "connections must be a string[]");
    assert_eq!(stored(&r, &id).await.name, "Scout");
}

#[tokio::test]
async fn an_edit_with_no_body_or_a_null_body_changes_nothing_and_answers_the_row() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    for body in ["", "null"] {
        let (status, row) = r.call("POST", &format!("/api/agents/{id}"), body).await;
        assert_eq!((status, row["name"].as_str()), (StatusCode::OK, Some("Scout")), "{body:?}");
    }
}

#[tokio::test]
async fn a_profile_id_of_null_clears_the_binding_and_an_absent_one_keeps_it() {
    let r = with_project().await;
    profile(&r, "pr", Some(SessionRole::Worker), None, false).await;
    let id = made(&r, "Scout").await;
    assert_eq!(edit(&r, &id, json!({"profileId": "pr"})).await.1["profileId"], "pr");
    assert_eq!(edit(&r, &id, json!({"startupPrompt": "x"})).await.1["profileId"], "pr");
    assert_eq!(edit(&r, &id, json!({"profileId": null})).await.1["profileId"], Value::Null);
}

#[tokio::test]
async fn an_io_schema_of_null_clears_it_and_a_value_sets_it() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    assert_eq!(edit(&r, &id, json!({"endpoint": true, "ioSchema": {"in": 1}})).await.1["ioSchema"], json!({"in": 1}));
    assert_eq!(edit(&r, &id, json!({"endpoint": false})).await.1["ioSchema"], json!({"in": 1}), "absent keeps it");
    assert_eq!(edit(&r, &id, json!({"ioSchema": null})).await.1["ioSchema"], Value::Null);
}

#[tokio::test]
async fn an_io_schema_number_is_stored_and_answered_as_javascript_writes_it() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    let (status, row) = r.call("POST", &format!("/api/agents/{id}"), r#"{"ioSchema": {"a": 1.0, "b": 1e2, "c": -0}}"#).await;
    assert_eq!((status, row["ioSchema"].to_string()), (StatusCode::OK, r#"{"a":1,"b":100,"c":0}"#.to_owned()));
    let own = id.clone();
    let stored: String =
        r.state.store.call(move |c| Ok(c.query_row("SELECT io_schema FROM agents WHERE id = ?", [own], |r| r.get(0))?)).await.unwrap();
    assert_eq!(stored, r#"{"a":1,"b":100,"c":0}"#);
}

#[tokio::test]
async fn the_profile_only_keys_are_ignored_on_an_agent_and_never_refused() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    let body = json!({"harness": "codex", "codexProvider": {"id": "x"}, "browserTesting": true, "documentConversion": true, "vaultWrite": true, "allowDelta": ["Bash(*)"], "projectId": "other", "id": "other"});
    let (status, row) = edit(&r, &id, body).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!((row["id"].as_str(), row["projectId"].as_str()), (Some(id.as_str()), Some("p")));
    assert!(!keys(&row)
        .iter()
        .any(|k| ["harness", "codexProvider", "browserTesting", "documentConversion", "vaultWrite", "allowDelta"].contains(k)));
}

#[tokio::test]
async fn a_rename_follows_the_name_rules_and_a_case_only_change_passes() {
    let r = with_project().await;
    let id = made(&r, "scout").await;
    made(&r, "Other One").await;
    assert_eq!(error(&edit(&r, &id, json!({"name": "other one"})).await.1), "another agent in this project is already named \"Other One\"");
    assert_eq!(edit(&r, &id, json!({"name": "Scout"})).await.1["name"], "Scout");
}

#[tokio::test]
async fn the_whole_list_grant_tolerates_an_unknown_id_and_refuses_another_projects_connection() {
    let r = with_project().await;
    r.add_project("q", "Other", "").await;
    let id = made(&r, "Scout").await;
    let mine = connection(&r, "mine", Some("p"), ConnectionAuthScheme::ApiKey).await;
    let theirs = connection(&r, "theirs", Some("q"), ConnectionAuthScheme::ApiKey).await;
    let (status, row) = edit(&r, &id, json!({"connections": [mine, "unknown-id"]})).await;
    assert_eq!((status, row["connections"].clone()), (StatusCode::OK, json!([mine, "unknown-id"])));
    let (status, refused) = edit(&r, &id, json!({"connections": [theirs]})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error(&refused).starts_with(&format!("cannot grant connection '{theirs}': it is scoped to a different project")));
    assert_eq!(stored(&r, &id).await.connections, [mine, "unknown-id".to_owned()]);
}

#[tokio::test]
async fn capabilities_may_not_name_a_reserved_slug_and_an_oauth_connection_may_not_back_a_credential_capability() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    assert!(error(&edit(&r, &id, json!({"capabilities": [{"slug": "playwright"}]})).await.1)
        .starts_with("capabilities may not name a reserved builtin slug"));
    plant(&r, "INSERT INTO capability_defs (id, slug, name, requires_connection, kind, provision_json, created_at) VALUES ('d', 'gh', 'GH', 1, 'stdio', '{}', 't');".into()).await;
    let oauth = connection(&r, "o", None, ConnectionAuthScheme::Oauth2).await;
    let (status, refused) = edit(&r, &id, json!({"capabilities": [{"slug": "gh", "connectionId": oauth}]})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error(&refused).starts_with("capability 'gh' is bound to an oauth2 connection"), "{refused}");
}

#[tokio::test]
async fn capabilities_and_a_codex_profile_never_meet_on_either_leg() {
    let r = with_project().await;
    profile(&r, "codex", Some(SessionRole::Worker), Some(Harness::Codex), false).await;
    profile(&r, "claude", Some(SessionRole::Worker), None, false).await;
    let bound = made(&r, "Bound").await;
    edit(&r, &bound, json!({"profileId": "codex"})).await;
    let (status, refused) = edit(&r, &bound, json!({"capabilities": [{"slug": "gh"}]})).await;
    assert!(
        status == StatusCode::BAD_REQUEST
            && error(&refused).starts_with("cannot grant capabilities to this agent: its bound profile runs the codex harness")
    );

    let carrying = made(&r, "Carrying").await;
    assert_eq!(edit(&r, &carrying, json!({"capabilities": [{"slug": "gh"}]})).await.0, StatusCode::OK);
    let (status, refused) = edit(&r, &carrying, json!({"profileId": "codex"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "the rebind leg");
    assert!(error(&refused).starts_with("cannot grant capabilities to this agent"));
    assert_eq!(stored(&r, &carrying).await.profile_id, None);
    assert_eq!(edit(&r, &carrying, json!({"profileId": "claude"})).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_rebind_that_widens_files_one_event_and_answers_the_reach_last() {
    let r = with_project().await;
    profile(&r, "plain", None, None, false).await;
    profile(&r, "writer", Some(SessionRole::Manager), None, true).await;
    let id = made(&r, "Scout").await;
    let (_, plain) = edit(&r, &id, json!({"profileId": "plain"})).await;
    assert!(!keys(&plain).contains(&"rebindReach"), "a rebind that widens nothing carries no reach");
    let (status, widened) = edit(&r, &id, json!({"profileId": "writer"})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(widened["rebindReach"], json!({"addedKeys": ["vaultWrite", "role"], "roleChange": {"from": null, "to": "manager"}}));
    assert_eq!(keys(&widened).last(), Some(&"rebindReach"));
    let filed = events(&r, "agent_profile_rebind").await;
    assert_eq!(filed.len(), 1);
    assert_eq!(
        (filed[0]["agentId"].as_str(), filed[0]["source"].as_str(), filed[0]["projectId"].as_str()),
        (Some(id.as_str()), Some("rest"), Some("p"))
    );
    let (_, again) = edit(&r, &id, json!({"startupPrompt": "no profileId key"})).await;
    assert!(!keys(&again).contains(&"rebindReach"));
    assert_eq!(events(&r, "agent_profile_rebind").await.len(), 1, "an edit with no profileId files nothing");
}

#[tokio::test]
async fn clearing_a_restricted_or_roled_binding_counts_as_a_widening_of_its_role() {
    let r = with_project().await;
    profile(&r, "mgr", Some(SessionRole::Manager), None, false).await;
    let id = made(&r, "Scout").await;
    edit(&r, &id, json!({"profileId": "mgr"})).await;
    let (_, cleared) = edit(&r, &id, json!({"profileId": null})).await;
    assert_eq!(cleared["rebindReach"]["roleChange"], json!({"from": "manager", "to": null}));
}

#[tokio::test]
async fn a_failed_audit_write_never_fails_a_rebind_that_is_already_persisted() {
    let r = with_project().await;
    profile(&r, "writer", Some(SessionRole::Manager), None, true).await;
    let id = made(&r, "Scout").await;
    r.sql("DROP TABLE orchestration_events").await;
    let (status, row) = edit(&r, &id, json!({"profileId": "writer"})).await;
    assert_eq!((status, row["profileId"].as_str()), (StatusCode::OK, Some("writer")));
    assert_eq!(stored(&r, &id).await.profile_id.as_deref(), Some("writer"));
}

#[tokio::test]
async fn the_fresh_spawn_note_is_present_only_when_an_id_was_added() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    let (_, first) = edit(&r, &id, json!({"connections": ["c1"]})).await;
    assert_eq!(first["connectionsFreshSpawnNote"], NOTE);
    let (_, same) = edit(&r, &id, json!({"connections": ["c1"]})).await;
    assert!(!keys(&same).contains(&"connectionsFreshSpawnNote"));
    let (_, dropped) = edit(&r, &id, json!({"connections": []})).await;
    assert!(!keys(&dropped).contains(&"connectionsFreshSpawnNote"));
}

#[tokio::test]
async fn a_grant_satisfies_the_pending_binding_of_that_agents_own_sessions_only() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    let other = made(&r, "Other").await;
    plant(
        &r,
        format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state) VALUES ('s1', 'p', '{id}', '/c', 't', 't', 'exited'), ('s2', 'p', '{other}', '/c', 't', 't', 'exited');
             INSERT INTO questions (id, project_id, session_id, title, state, created_at, filed_by_session_id, provision_binding_state, provision_connection_id) VALUES
             ('qa', 'p', 's1', 't', 'answered', 't', 's1', 'pending', 'c1'), ('qb', 'p', 's2', 't', 'answered', 't', 's2', 'pending', 'c1');"
        ),
    )
    .await;
    assert_eq!(edit(&r, &id, json!({"connections": ["c1"]})).await.0, StatusCode::OK);
    let states = r
        .state
        .store
        .call(|c| {
            Ok(c.query_row(
                "SELECT group_concat(provision_binding_state) FROM (SELECT provision_binding_state FROM questions ORDER BY id)",
                [],
                |row| row.get::<_, String>(0),
            )?)
        })
        .await
        .unwrap();
    assert_eq!(states, "applied,pending");
}

#[tokio::test]
async fn an_add_one_refuses_in_the_reference_order() {
    let r = with_project().await;
    r.add_project("q", "Other", "").await;
    let id = made(&r, "Scout").await;
    assert_eq!(grant(&r, "nope", json!({"connectionId": 5})).await, (StatusCode::NOT_FOUND, json!({"error": "agent not found"})));
    for bad in [json!({}), json!({"connectionId": ""}), json!({"connectionId": 5}), json!(null)] {
        assert_eq!(grant(&r, &id, bad).await, (StatusCode::BAD_REQUEST, json!({"error": "connectionId must be a non-empty string"})));
    }
    assert_eq!(grant(&r, &id, json!({"connectionId": "ghost"})).await, (StatusCode::NOT_FOUND, json!({"error": "connection not found"})));
    let theirs = connection(&r, "theirs", Some("q"), ConnectionAuthScheme::ApiKey).await;
    let (status, refused) = grant(&r, &id, json!({"connectionId": theirs})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error(&refused).starts_with("cannot grant connection"));
    assert!(stored(&r, &id).await.connections.is_empty());
}

#[tokio::test]
async fn an_add_one_adds_once_and_says_so() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    let mine = connection(&r, "mine", Some("p"), ConnectionAuthScheme::Bearer).await;
    let (status, first) = grant(&r, &id, json!({"connectionId": mine})).await;
    assert_eq!((status, &first["added"], &first["connectionsFreshSpawnNote"]), (StatusCode::OK, &json!(true), &json!(NOTE)));
    assert_eq!(keys(&first).last(), Some(&"connectionsFreshSpawnNote"));
    let (_, second) = grant(&r, &id, json!({"connectionId": mine})).await;
    assert_eq!(second["added"], false);
    assert!(!keys(&second).contains(&"connectionsFreshSpawnNote"));
    assert_eq!(second["connections"], json!([mine]));
}

#[tokio::test]
async fn the_add_one_and_the_whole_list_refuse_a_codex_agent_with_capabilities_with_the_same_text() {
    let r = with_project().await;
    profile(&r, "codex", Some(SessionRole::Worker), Some(Harness::Codex), false).await;
    let id = made(&r, "Scout").await;
    r.state
        .store
        .agent_update(
            id.clone(),
            loom_contract::agent::AgentPatch {
                profile_id: loom_contract::maybe::Maybe::Value("codex".into()),
                capabilities: Some(vec![CapabilityGrant { slug: "gh".into(), connection_id: None }]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let mine = connection(&r, "mine", None, ConnectionAuthScheme::ApiKey).await;
    let (a, one) = grant(&r, &id, json!({"connectionId": mine})).await;
    let (b, whole) = edit(&r, &id, json!({"connections": [mine]})).await;
    assert_eq!((a, b), (StatusCode::BAD_REQUEST, StatusCode::BAD_REQUEST));
    assert_eq!(error(&one), error(&whole));
}

#[tokio::test]
async fn each_write_is_one_database_job_so_no_check_can_be_split_from_its_write() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    let mine = connection(&r, "mine", Some("p"), ConnectionAuthScheme::ApiKey).await;
    let (jobs, (status, _)) = jobs_during(&r, grant(&r, &id, json!({"connectionId": mine}))).await;
    assert_eq!((status, jobs), (StatusCode::OK, 1), "add-one: the connection check, the grant check and the add");
    let (jobs, (status, _)) = jobs_during(&r, edit(&r, &id, json!({"connections": [mine], "profileId": null, "name": "Scout2"}))).await;
    assert_eq!((status, jobs), (StatusCode::OK, 1), "edit");
    let (jobs, (status, _)) = jobs_during(&r, create(&r, "p", json!({"name": "New"}))).await;
    assert_eq!((status, jobs), (StatusCode::CREATED, 1), "create");
    let (jobs, status) = jobs_during(&r, async { r.call("DELETE", &format!("/api/agents/{id}"), "").await.0 }).await;
    assert_eq!((status, jobs), (StatusCode::OK, 1), "delete: the live check and the cascade");
}

#[tokio::test]
async fn a_delete_refuses_a_missing_agent_and_a_live_or_starting_session_and_removes_nothing() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    assert_eq!(r.call("DELETE", "/api/agents/nope", "").await, (StatusCode::NOT_FOUND, json!({"error": "agent not found"})));
    plant(
        &r,
        format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state) VALUES
             ('l', 'p', '{id}', '/c', 't', 't', 'live'), ('s', 'p', '{id}', '/c', 't', 't', 'starting'), ('x', 'p', '{id}', '/c', 't', 't', 'exited');"
        ),
    )
    .await;
    let (status, body) = r.call("DELETE", &format!("/api/agents/{id}"), "").await;
    assert_eq!(
        (status, error(&body)),
        (StatusCode::BAD_REQUEST, "cannot delete an agent with live sessions — stop the fleet first (2 still live)")
    );
    assert!(r.state.store.agent_get(id.clone()).await.unwrap().is_some());
    plant(&r, "UPDATE sessions SET process_state = 'exited';".into()).await;
    let (status, body) = r.call("DELETE", &format!("/api/agents/{id}"), "").await;
    assert_eq!((status, body), (StatusCode::OK, json!({"ok": true, "deleted": {"agent": id, "sessions": 3}})));
}

#[tokio::test]
async fn a_delete_drops_each_sessions_snapshot_and_leaves_a_missing_one_and_a_linked_one_alone() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    plant(
        &r,
        format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state) VALUES
             ('s1', 'p', '{id}', '/c', 't', 't', 'exited'), ('s2', 'p', '{id}', '/c', 't', 't', 'exited');"
        ),
    )
    .await;
    let dir = r.state.projects.dirs.archives.join("p");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("s1.jsonl"), b"{}\n").unwrap();
    std::fs::write(dir.join("keep.jsonl"), b"{}\n").unwrap();
    let (status, _) = r.call("DELETE", &format!("/api/agents/{id}"), "").await;
    assert_eq!(status, StatusCode::OK);
    assert!(!dir.join("s1.jsonl").exists());
    assert!(dir.join("keep.jsonl").exists(), "another session's snapshot is not touched");
}

#[tokio::test]
async fn a_snapshot_directory_that_links_outside_the_archives_is_not_followed() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    plant(&r, format!("INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state) VALUES ('s1', 'p', '{id}', '/c', 't', 't', 'exited');")).await;
    let outside = r.state.projects.dirs.archives.parent().unwrap().join("outside-archives");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("s1.jsonl"), b"{}\n").unwrap();
    std::fs::create_dir_all(&r.state.projects.dirs.archives).unwrap();
    if !link_dir(&outside, &r.state.projects.dirs.archives.join("p")) {
        skip("this account cannot make a directory link");
        return;
    }
    assert_eq!(r.call("DELETE", &format!("/api/agents/{id}"), "").await.0, StatusCode::OK);
    assert!(outside.join("s1.jsonl").exists(), "the file behind the link survived");
    let _ = std::fs::remove_dir_all(&outside);
}

async fn refused_delete(r: &Rig, id: &str, extra: &[(&str, &str)], body: &str) -> (StatusCode, Value) {
    let (status, _, text) = r.call_full("DELETE", &format!("/api/agents/{id}"), extra, body).await;
    let answer: Value = serde_json::from_str(&text).unwrap();
    assert!(still_there(r, id).await, "a refused delete removed the agent: {answer}");
    (status, answer)
}

async fn still_there(r: &Rig, id: &str) -> bool {
    r.state.store.agent_get(id.into()).await.unwrap().is_some()
}

#[tokio::test]
async fn a_delete_with_a_malformed_json_body_is_a_400_and_the_agent_stays() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    let (status, body) = refused_delete(&r, &id, &[], "{nope").await;
    assert_eq!((status, body["code"].as_str()), (StatusCode::BAD_REQUEST, Some("FST_ERR_CTP_INVALID_JSON_BODY")));
}

#[tokio::test]
async fn a_delete_with_an_empty_body_that_says_it_is_json_is_a_400_and_the_agent_stays() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    let (status, body) = refused_delete(&r, &id, &[("content-type", "application/json")], "").await;
    assert_eq!((status, body["code"].as_str()), (StatusCode::BAD_REQUEST, Some("FST_ERR_CTP_EMPTY_JSON_BODY")));
}

#[tokio::test]
async fn a_delete_with_an_unsupported_content_type_is_a_415_and_the_agent_stays() {
    let r = with_project().await;
    let id = made(&r, "Scout").await;
    let (status, body) = refused_delete(&r, &id, &[("content-type", "text/xml")], "").await;
    assert_eq!((status, body["code"].as_str()), (StatusCode::UNSUPPORTED_MEDIA_TYPE, Some("FST_ERR_CTP_INVALID_MEDIA_TYPE")));
}

#[tokio::test]
async fn a_delete_of_an_agent_a_poll_job_trigger_or_webhook_still_names_is_the_foreign_key_400_and_rolls_back() {
    for (table, row) in [
        ("poll_jobs", "(id, connection_id, path, interval_ms, next_poll_at, mode, agent_id, created_at) VALUES ('x', '{c}', '/', 1, 't', 'spawn', '{id}', 't')"),
        ("event_triggers", "(id, event_kind, mode, agent_id, created_at) VALUES ('x', 'k', 'spawn', '{id}', 't')"),
        ("webhook_endpoints", "(id, path, name, source_type, secret_blob, mode, agent_id, created_at) VALUES ('x', '/p', 'n', 'generic', 'b', 'spawn', '{id}', 't')"),
    ] {
        let r = with_project().await;
        let id = made(&r, "Scout").await;
        let c = connection(&r, "c", None, ConnectionAuthScheme::ApiKey).await;
        plant(&r, format!("INSERT INTO {table} {};", row.replace("{id}", &id).replace("{c}", &c))).await;
        plant(
            &r,
            format!("INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state) VALUES ('s', 'p', '{id}', '/c', 't', 't', 'exited');"),
        )
        .await;
        let (status, body) = r.call("DELETE", &format!("/api/agents/{id}"), "").await;
        assert_eq!((status, body), (StatusCode::BAD_REQUEST, json!({"error": "FOREIGN KEY constraint failed"})), "{table}");
        assert!(still_there(&r, &id).await, "{table}: the agent stays");
        let own = id.clone();
        let sessions = r.state.store.call(move |c| Ok(c.query_row("SELECT COUNT(*) FROM sessions WHERE agent_id = ?", [own], |r| r.get::<_, i64>(0))?));
        assert_eq!(sessions.await.unwrap(), 1, "{table}: the cascade rolled back");
    }
}

#[tokio::test]
async fn a_rebind_that_widens_and_a_grant_that_is_new_answer_the_note_before_the_reach() {
    let r = with_project().await;
    profile(&r, "writer", Some(SessionRole::Manager), None, true).await;
    let id = made(&r, "Scout").await;
    let (status, row) = edit(&r, &id, json!({"connections": ["c1"], "profileId": "writer"})).await;
    assert_eq!(status, StatusCode::OK);
    let tail: Vec<&str> = keys(&row).into_iter().rev().take(2).collect();
    assert_eq!(tail, ["rebindReach", "connectionsFreshSpawnNote"]);
}

#[tokio::test]
async fn a_rebind_files_its_event_before_the_write_so_a_refused_write_leaves_the_event_behind() {
    let r = with_project().await;
    profile(&r, "writer", Some(SessionRole::Manager), None, true).await;
    let id = made(&r, "Scout").await;
    r.sql("CREATE TRIGGER no_agent_update BEFORE UPDATE ON agents BEGIN SELECT RAISE(ABORT, 'no'); END").await;
    let (status, _) = edit(&r, &id, json!({"profileId": "writer"})).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(stored(&r, &id).await.profile_id, None);
    assert_eq!(events(&r, "agent_profile_rebind").await.len(), 1);
}

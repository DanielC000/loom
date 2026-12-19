use axum::http::StatusCode;
use serde_json::{json, Value};

use std::sync::Arc;

use crate::fixture::{rig, rig_with, Rig};
use crate::project_validate::PathProbe;

const P: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const APPLY: &str = "/api/setup/templates/apply";

/// The six rigs the templates bind, added only where the fixture database lacks one of that name.
async fn with_bundled_profiles() -> Rig {
    bundled_profiles_on(rig().await).await
}

async fn bundled_profiles_on(r: Rig) -> Rig {
    let mut sql = String::new();
    for (name, role) in [
        ("Orchestrator", "manager"),
        ("Dev", "worker"),
        ("Bugfix", "worker"),
        ("QA Tester", "worker"),
        ("Web Designer", "worker"),
        ("Code Reviewer", "worker"),
    ] {
        sql += &format!(
            "INSERT INTO profiles (id, name, role) SELECT 'tp-{name}', '{name}', '{role}' WHERE NOT EXISTS (SELECT 1 FROM profiles WHERE name = '{name}');"
        );
    }
    r.state.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    r.add_project(P, "target", "").await;
    r
}

async fn apply(r: &Rig, body: Value) -> (StatusCode, Value) {
    r.call("POST", APPLY, &body.to_string()).await
}

fn error(body: &Value) -> &str {
    body["error"].as_str().unwrap_or_else(|| panic!("no error in {body}"))
}

async fn rows(r: &Rig) -> (usize, usize) {
    let agents = r.state.store.agents_list(P.into()).await.unwrap().len();
    let tasks = r
        .state
        .store
        .call(|c| {
            Ok(c.query_row("SELECT count(*) FROM tasks WHERE project_id = '0f8fad5b-d9cb-469f-a165-70867728950e'", [], |x| {
                x.get::<_, i64>(0)
            })?)
        })
        .await
        .unwrap();
    (agents, usize::try_from(tasks).unwrap())
}

#[tokio::test]
async fn the_catalogue_lists_both_templates_without_their_prompts() {
    let r = rig().await;
    let (status, body) = r.call("GET", "/api/setup/templates", "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, loom_contract::workflow_template::catalogue_json());
    assert_eq!(
        body.as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect::<Vec<_>>(),
        ["Software team (orchestrated)", "Solo builder"]
    );
    assert!(!body.to_string().contains("doctrine skill"));
}

#[tokio::test]
async fn the_apply_refusals_come_in_the_references_order_and_write_nothing() {
    let r = with_bundled_profiles().await;
    for bad in [
        json!({}),
        json!({ "projectId": P }),
        json!({ "templateName": "Solo builder" }),
        json!({ "projectId": "", "templateName": "Solo builder" }),
        json!({ "projectId": P, "templateName": 0 }),
        json!({ "projectId": null, "templateName": "x" }),
    ] {
        assert_eq!(
            apply(&r, bad.clone()).await,
            (StatusCode::BAD_REQUEST, json!({ "error": "projectId and templateName required" })),
            "{bad}"
        );
    }
    assert_eq!(
        apply(&r, json!({ "projectId": "nope", "templateName": "no such template" })).await,
        (StatusCode::NOT_FOUND, json!({ "error": "project not found" })),
        "the project comes before the template"
    );
    assert_eq!(
        apply(&r, json!({ "projectId": P, "templateName": "no such template" })).await,
        (StatusCode::BAD_REQUEST, json!({ "error": "unknown workflow template: \"no such template\"" }))
    );
    assert_eq!(apply(&r, json!({ "projectId": P, "templateName": "solo builder" })).await.0, StatusCode::BAD_REQUEST, "the name is exact");
    assert_eq!(rows(&r).await, (0, 0));
}

#[tokio::test]
async fn a_value_that_is_not_text_is_answered_the_way_this_route_decides() {
    let r = with_bundled_profiles().await;
    assert_eq!(
        apply(&r, json!({ "projectId": 5, "templateName": "Solo builder" })).await,
        (StatusCode::NOT_FOUND, json!({ "error": "project not found" }))
    );
    assert_eq!(
        apply(&r, json!({ "projectId": 5, "templateName": "nope" })).await.0,
        StatusCode::NOT_FOUND,
        "the project is looked up before the template"
    );
    assert_eq!(
        apply(&r, json!({ "projectId": P, "templateName": 5 })).await,
        (StatusCode::BAD_REQUEST, json!({ "error": "unknown workflow template: \"5\"" }))
    );
    assert_eq!(
        apply(&r, json!({ "projectId": P, "templateName": true })).await,
        (StatusCode::BAD_REQUEST, json!({ "error": "unknown workflow template: \"true\"" }))
    );
    assert_eq!(
        apply(&r, json!({ "projectId": P, "templateName": ["a", "b"] })).await,
        (StatusCode::BAD_REQUEST, json!({ "error": "unknown workflow template: \"a,b\"" }))
    );
    for id in [json!(true), json!(["x"]), json!({ "a": 1 })] {
        assert_eq!(
            apply(&r, json!({ "projectId": id, "templateName": "Solo builder" })).await,
            (StatusCode::BAD_REQUEST, json!({ "error": "projectId and templateName required" })),
            "{id}"
        );
    }
}

/// `1e400` is `Infinity` to the reference: truthy, never a project id, and printed as `Infinity` in the unknown-template text.
#[tokio::test]
async fn a_number_too_large_for_a_double_is_infinity_as_a_template_name_and_a_project_id() {
    let r = with_bundled_profiles().await;
    for (literal, printed) in [("1e400", "Infinity"), ("-1e400", "-Infinity")] {
        let (status, body) = r.call("POST", APPLY, &format!(r#"{{"projectId":"{P}","templateName":{literal}}}"#)).await;
        assert_eq!(
            (status, error(&body)),
            (StatusCode::BAD_REQUEST, format!("unknown workflow template: \"{printed}\"").as_str()),
            "{literal}"
        );
        let (status, body) = r.call("POST", APPLY, &format!(r#"{{"projectId":{literal},"templateName":"Solo builder"}}"#)).await;
        assert_eq!((status, error(&body)), (StatusCode::NOT_FOUND, "project not found"), "{literal}");
    }
}

#[tokio::test]
async fn a_malformed_or_mistyped_body_is_refused_before_anything_is_read() {
    let r = with_bundled_profiles().await;
    r.refuses_a_bad_body("POST", APPLY).await;
    assert_eq!(rows(&r).await, (0, 0));
}

#[tokio::test]
async fn an_apply_creates_the_roster_and_the_starter_card_and_answers_the_reference_members() {
    let r = with_bundled_profiles().await;
    let (status, body) = apply(&r, json!({ "projectId": P, "templateName": "Solo builder" })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body.as_object().unwrap().keys().collect::<Vec<_>>(), ["agents", "tasks", "skipped", "skippedCards"]);
    let agents = r.state.store.agents_list(P.into()).await.unwrap();
    assert_eq!(agents.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["Orchestrator", "Dev", "Code Reviewer"]);
    let answered: Vec<String> = body["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    assert_eq!(answered, agents.iter().map(|a| a.id.clone()).collect::<Vec<_>>());
    assert!(agents.iter().all(|a| a.profile_id.is_some() && !a.endpoint));
    assert_eq!(body["tasks"][0]["title"], "Get oriented in this project");
    assert_eq!(body["tasks"][0]["columnKey"], "backlog");
    assert_eq!(rows(&r).await, (3, 1));
}

#[tokio::test]
async fn a_second_template_adds_only_what_is_missing_and_a_repeat_is_refused_with_nothing_written() {
    let r = with_bundled_profiles().await;
    assert_eq!(apply(&r, json!({ "projectId": P, "templateName": "Solo builder" })).await.0, StatusCode::CREATED);
    let (status, body) = apply(&r, json!({ "projectId": P, "templateName": "Software team (orchestrated)" })).await;
    assert_eq!(status, StatusCode::CREATED);
    let added = body["agents"].as_array().unwrap();
    assert_eq!(added.iter().map(|a| a["name"].as_str().unwrap()).collect::<Vec<_>>(), ["Bugfix", "QA Tester", "Web Designer"]);
    assert_eq!(added.iter().map(|a| a["position"].as_i64().unwrap()).collect::<Vec<_>>(), [3, 4, 5]);
    assert_eq!(body["skipped"].as_array().unwrap().len(), 3);
    assert_eq!(
        body["skipped"][0].as_object().unwrap().keys().collect::<Vec<_>>(),
        ["name", "existingAgentId", "promptDiffers", "profileDiffers"]
    );
    assert_eq!((body["skipped"][0]["promptDiffers"].clone(), body["skipped"][0]["profileDiffers"].clone()), (json!(false), json!(false)));
    assert_eq!(body["tasks"], json!([]));
    assert_eq!(body["skippedCards"][0]["title"], "Get oriented in this project");
    assert_eq!(rows(&r).await, (6, 1));
    let (status, body) = apply(&r, json!({ "projectId": P, "templateName": "Software team (orchestrated)" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        error(&body),
        "applyWorkflowTemplate: every agent in this template already exists in this project (\"Orchestrator\", \"Dev\", \"Bugfix\", \"QA Tester\", \"Web Designer\", \"Code Reviewer\") — nothing to add"
    );
    assert_eq!(rows(&r).await, (6, 1));
}

#[tokio::test]
async fn a_rig_missing_from_the_store_or_locked_by_role_refuses_the_whole_apply() {
    let r = with_bundled_profiles().await;
    r.sql("UPDATE profiles SET role = 'platform' WHERE name = 'Code Reviewer'").await;
    let (status, body) = apply(&r, json!({ "projectId": P, "templateName": "Solo builder" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        error(&body)
            .starts_with("applyWorkflowTemplate: agent \"Code Reviewer\" — cannot assign profile: role \"platform\" is elevated/locked"),
        "{body}"
    );
    assert_eq!(rows(&r).await, (0, 0), "an agent before the offending one is not left behind");
    r.sql("UPDATE profiles SET role = 'worker' WHERE name = 'Code Reviewer'; DELETE FROM profiles WHERE name = 'Dev'").await;
    assert_eq!(
        apply(&r, json!({ "projectId": P, "templateName": "Solo builder" })).await.1,
        json!({ "error": "applyWorkflowTemplate: unknown bundled profile \"Dev\" for agent \"Dev\"" })
    );
    assert_eq!(rows(&r).await, (0, 0));
}

#[tokio::test]
async fn the_human_route_lifts_the_field_check_and_binds_a_manager_rig_in_the_reserved_home() {
    let r = with_bundled_profiles().await;
    r.sql("UPDATE profiles SET vault_write = 1 WHERE name = 'Dev'").await;
    assert_eq!(apply(&r, json!({ "projectId": P, "templateName": "Solo builder" })).await.0, StatusCode::CREATED);
    let home = r.state.store.setup_home_project_id().await.unwrap().expect("the fixture carries the setup home");
    let (status, body) = apply(&r, json!({ "projectId": home, "templateName": "Solo builder" })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let orchestrator =
        body["agents"].as_array().unwrap().iter().find(|a| a["name"] == "Orchestrator").expect("the manager-role rig is bound");
    assert!(orchestrator["profileId"].is_string());
}

/// A probe that fails the test the moment anything walks the filesystem through it.
struct NoWalks;

impl PathProbe for NoWalks {
    fn trusted_toplevel(&self, path: &str) -> Result<String, String> {
        panic!("a filesystem walk was asked for: {path}")
    }
    fn is_dir(&self, path: &str) -> bool {
        panic!("a filesystem walk was asked for: {path}")
    }
    fn is_git_repo(&self, path: &str) -> bool {
        panic!("a filesystem walk was asked for: {path}")
    }
    fn git_toplevel(&self, path: &str) -> Option<String> {
        panic!("a filesystem walk was asked for: {path}")
    }
    fn realpath(&self, path: &str) -> Option<String> {
        panic!("a filesystem walk was asked for: {path}")
    }
}

#[tokio::test]
async fn a_human_apply_walks_no_path_and_never_on_the_database_thread() {
    let r = rig_with(|state| state.projects.probe = Arc::new(NoWalks)).await;
    let r = bundled_profiles_on(r).await;
    let (status, body) = apply(&r, json!({ "projectId": P, "templateName": "Solo builder" })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
}

#[tokio::test]
async fn the_starter_card_lands_in_the_projects_own_landing_column() {
    let r = with_bundled_profiles().await;
    r.sql(
        r#"UPDATE projects SET config_json = '{"kanbanColumns":[{"key":"ideas","label":"Ideas"},{"key":"todo","label":"Todo","role":"defaultLanding"},{"key":"done","label":"Done","role":"terminal"}]}' WHERE id = '0f8fad5b-d9cb-469f-a165-70867728950e'"#,
    )
    .await;
    let (_, body) = apply(&r, json!({ "projectId": P, "templateName": "Solo builder" })).await;
    assert_eq!(body["tasks"][0]["columnKey"], "todo");
}

#[tokio::test]
async fn the_catalogue_is_public_and_the_apply_needs_the_bearer_and_neither_is_remote() {
    let r = rig().await;
    let public = crate::fixture::send_full(&r.router, "GET", "/api/setup/templates", &[], "", Some(crate::fixture::LOOPBACK)).await;
    assert_eq!(public.0, StatusCode::OK);
    let body = json!({ "projectId": P, "templateName": "Solo builder" }).to_string();
    let anon =
        crate::fixture::send_full(&r.router, "POST", APPLY, &[("content-type", "application/json")], &body, Some(crate::fixture::LOOPBACK))
            .await;
    assert_eq!(anon.0, StatusCode::UNAUTHORIZED);
    assert_eq!(crate::remote_tier::remote_tier("GET", "/api/setup/templates"), crate::remote_tier::RemoteTier::Zero);
    assert_eq!(crate::remote_tier::remote_tier("POST", APPLY), crate::remote_tier::RemoteTier::Zero);
}

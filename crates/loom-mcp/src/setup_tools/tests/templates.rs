//! `template_list` and `template_apply`: the catalogue as the tool lists it, and every refusal of an apply in the reference's order.

use loom_contract::workflow_template::{workflow_templates, BARRED_MANAGER_PROFILE_ERROR};

use super::*;

const SOLO: &str = "Solo builder";
const LOCKED_DEV: &str =
    "cannot assign profile: role \"platform\" is elevated/locked — it may not be bound via this tool (human-only, via the Profiles UI / REST)";

async fn add_named(f: &Fixture, name: &str, role: Option<&str>) {
    f.store.profile_insert(Profile { name: name.into(), ..profile(&format!("prof-{name}"), role) }).await.unwrap();
}

/// The three profiles the "Solo builder" template binds, as a fresh install bundles them.
async fn bundle(f: &Fixture) {
    add_named(f, "Orchestrator", Some("manager")).await;
    add_named(f, "Dev", Some("worker")).await;
    add_named(f, "Code Reviewer", Some("worker")).await;
}

async fn add_project(f: &Fixture, id: &str, repo: &str) {
    f.add_project(Project { repo_path: repo.into(), ..project(id, false) }).await;
}

async fn agent_names(f: &Fixture, project: &str) -> Vec<String> {
    f.store.agents_list(project.into()).await.unwrap().into_iter().map(|a| a.name).collect()
}

fn apply(project: &str, template: &str) -> Value {
    json!({"projectId": project, "templateName": template})
}

#[tokio::test]
async fn the_list_is_every_template_with_its_roster_and_no_board_seed_or_prompt() {
    let f = fixture().await;
    let listed = f.data("template_list", json!({})).await;
    let expected: Vec<Value> = workflow_templates()
        .iter()
        .map(|t| {
            json!({
                "name": t.name,
                "description": t.description,
                "agents": t.agents.iter().map(|a| json!({"name": a.name, "profileName": a.profile_name})).collect::<Vec<_>>(),
            })
        })
        .collect();
    assert_eq!(listed, Value::Array(expected));
    let keys: Vec<&str> = listed[0].as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["name", "description", "agents"], "the REST catalogue's boardSeed is not part of this tool's answer");
}

#[tokio::test]
async fn an_apply_stands_up_the_roster_in_order_and_seeds_the_starter_card() {
    let f = fixture_empty().await;
    bundle(&f).await;
    add_project(&f, "tp", &abs("/r/tp")).await;
    let reply = f.data("template_apply", apply("tp", SOLO)).await;
    let keys: Vec<&str> = reply.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["agents", "tasks", "skipped", "skippedCards"]);
    assert_eq!(reply["tasks"].as_array().map(Vec::len), Some(1));
    assert_eq!(agent_names(&f, "tp").await, ["Orchestrator", "Dev", "Code Reviewer"]);
    let positions: Vec<i64> = reply["agents"].as_array().unwrap().iter().filter_map(|a| a["position"].as_i64()).collect();
    assert_eq!(positions, [0, 1, 2]);
}

#[tokio::test]
async fn the_refusals_run_in_the_references_order_and_each_writes_nothing() {
    let f = fixture_empty().await;
    bundle(&f).await;
    add_project(&f, "tp-long-id", &abs("/r/tp")).await;
    f.add_project(project("home", true)).await;
    let reserved = f.error_text("template_apply", apply("home", "no such template")).await;
    assert!(
        reserved.starts_with("the setup surface cannot touch a reserved/system project"),
        "the project before the template: {reserved}"
    );
    let odd = "no such \"template\"";
    for (project, template, expected, why) in [
        ("ghost", "no such template", "project not found".to_owned(), "the project before the template"),
        ("tp-long-id", odd, format!("unknown workflow template: \"{odd}\""), "the template's name is quoted as given"),
        ("tp-long", SOLO, "project not found".to_owned(), "a project is found by its exact id, never a prefix"),
    ] {
        assert_eq!(f.error_text("template_apply", apply(project, template)).await, expected, "{why}");
    }
    assert!(agent_names(&f, "tp-long-id").await.is_empty());
}

#[tokio::test]
async fn every_agents_profile_is_judged_before_any_is_planned_with_the_pre_checks_own_text() {
    let f = fixture_empty().await;
    add_named(&f, "Dev", Some("platform")).await;
    add_named(&f, "Code Reviewer", Some("worker")).await;
    add_project(&f, "tp", &abs("/r/tp")).await;
    let error = f.error_text("template_apply", apply("tp", SOLO)).await;
    assert_eq!(
        error,
        format!("agent \"Dev\" — {LOCKED_DEV}"),
        "the Orchestrator profile is missing, but the pre-check speaks first and has no prefix"
    );
    assert!(agent_names(&f, "tp").await.is_empty());
}

#[tokio::test]
async fn a_profile_the_catalogue_names_but_the_store_lacks_refuses_the_whole_apply() {
    let f = fixture_empty().await;
    add_named(&f, "Orchestrator", Some("manager")).await;
    add_named(&f, "Dev", Some("worker")).await;
    add_project(&f, "tp", &abs("/r/tp")).await;
    let error = f.error_text("template_apply", apply("tp", SOLO)).await;
    assert_eq!(error, "applyWorkflowTemplate: unknown bundled profile \"Code Reviewer\" for agent \"Code Reviewer\"");
    assert!(agent_names(&f, "tp").await.is_empty(), "the two agents that could have been made were not");
}

#[tokio::test]
async fn a_manager_profile_is_never_bound_in_a_project_no_manager_session_can_start_in() {
    let f = fixture_empty().await;
    bundle(&f).await;
    add_project(&f, "tp", "/loom-home").await;
    let error = f.error_text("template_apply", apply("tp", SOLO)).await;
    assert_eq!(error, format!("applyWorkflowTemplate: agent \"Orchestrator\" — {BARRED_MANAGER_PROFILE_ERROR}"));
    assert!(agent_names(&f, "tp").await.is_empty());
}

#[tokio::test]
async fn an_agent_that_already_exists_is_skipped_and_a_roster_that_all_exists_is_refused() {
    let f = fixture_empty().await;
    bundle(&f).await;
    add_project(&f, "tp", &abs("/r/tp")).await;
    f.store.agent_insert(Agent { name: "dev".into(), ..agent("mine-dev", "tp", None) }).await.unwrap();
    let reply = f.data("template_apply", apply("tp", SOLO)).await;
    assert_eq!(reply["skipped"].as_array().map(Vec::len), Some(1));
    assert_eq!(reply["skipped"][0]["name"], "dev");
    assert_eq!(reply["agents"].as_array().map(Vec::len), Some(2));
    let again = f.error_text("template_apply", apply("tp", SOLO)).await;
    assert_eq!(
        again,
        "applyWorkflowTemplate: every agent in this template already exists in this project (\"Orchestrator\", \"dev\", \"Code Reviewer\") — nothing to add"
    );
}

#[tokio::test]
async fn a_null_or_unknown_argument_is_refused() {
    let f = fixture().await;
    for (name, args) in [
        ("template_apply", json!({"projectId": "x"})),
        ("template_apply", json!({"projectId": "x", "templateName": null})),
        ("template_apply", json!({"projectId": "x", "templateName": "t", "extra": 1})),
        ("template_list", json!({"extra": 1})),
    ] {
        assert!(f.call(name, args.clone()).await.is_err(), "{name} {args}");
    }
}

#[tokio::test]
async fn a_store_fault_is_an_ordinary_error_result_with_no_store_text_and_stands_up_nothing() {
    let f = fixture_empty().await;
    bundle(&f).await;
    add_project(&f, "tp", &abs("/r/tp")).await;
    f.fail_writes("INSERT", "agents").await;
    let reply = f.data("template_apply", apply("tp", SOLO)).await;
    assert_eq!(reply, json!({"error": STORE_FAULT}));
    assert!(agent_names(&f, "tp").await.is_empty());
}

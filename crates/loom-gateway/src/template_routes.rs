//! `GET /api/setup/templates` and `POST /api/setup/templates/apply`: the human-only REST mirror of the setup assistant's template tools. TS:
//! `gateway/server.ts` 4703 to 4711 and 4772 to 4787. The list is `Tier::Public`; the apply is `Tier::Human` and passes `humanAuthorized`
//! (decision 3de74275), the one place a human may bind a profile that carries a trust-boundary field.
//!
//! The refusals are the reference's, in its order and text. Where the reference throws (a project id that is neither text nor a number) this
//! answers the route's own "required" refusal, and a store fault is a 500 where the reference's catch-all made it a 400: both are recorded in
//! `docs/cutover-notes.md`.

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::number::js_string_at;
use loom_contract::workflow_template::{catalogue_json, find_workflow_template, plan_apply, ApplyFacts, ApplyOpts};
use serde_json::Value;

use crate::api::object_body_with_infinities;
use crate::error::{failed, invalid, ApiError};
use crate::project_validate::rebind::is_loom_home_or_ancestor;
use crate::project_write_routes::{js_falsy, on_pool, operational, Halt};
use crate::AppState;

const REQUIRED: &str = "projectId and templateName required";

/// This route is the human one (`Tier::Human`), the only caller that lifts the profile field check and the barred-manager rule.
const HUMAN_AUTHORIZED: bool = true;

/// `isLoomHomeOrAncestor(repoPath)` for the barred-manager rule, which TS evaluates only when the caller is not a human. A human caller gets `false`
/// without any filesystem walk, and the walks, when needed, run on the blocking pool: never on the database thread inside the write transaction.
async fn repo_is_home_or_ancestor(state: &AppState, repo_path: String, human_authorized: bool) -> Result<bool, Halt> {
    if human_authorized {
        return Ok(false);
    }
    let (probe, (loom_home, worktrees_dir)) = (state.projects.probe.clone(), operational(state));
    on_pool(move || is_loom_home_or_ancestor(probe.as_ref(), &repo_path, &loom_home, &worktrees_dir)).await
}

pub async fn list() -> Json<Value> {
    Json(catalogue_json())
}

pub async fn apply(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (body, infinities) = match object_body_with_infinities(&headers, body).await {
        Ok(read) => read,
        Err(refusal) => return *refusal,
    };
    let (project, template) = (body.get("projectId"), body.get("templateName"));
    if js_falsy(project) || js_falsy(template) {
        return invalid(REQUIRED);
    }
    let project_id = match project {
        Some(Value::String(id)) => id.clone(),
        Some(Value::Number(_)) => return ApiError::not_found("project not found").into_response(),
        _ => return invalid(REQUIRED),
    };
    let repo_path = match state.store.project_get(project_id.clone()).await {
        Ok(Some(project)) => project.repo_path,
        Ok(None) => return ApiError::not_found("project not found").into_response(),
        Err(e) => return failed(&e),
    };
    let template_text = template.map(|t| js_string_at(t, &infinities, &mut vec!["templateName".to_owned()])).unwrap_or_default();
    let Some(template) = template.and_then(Value::as_str).and_then(find_workflow_template) else {
        return invalid(format!("unknown workflow template: \"{template_text}\""));
    };
    let now = loom_store::iso_now();
    let repo_is_loom_home_or_ancestor = match repo_is_home_or_ancestor(&state, repo_path, HUMAN_AUTHORIZED).await {
        Ok(fact) => fact,
        Err(Halt(refusal)) => return *refusal,
    };
    let applied = state
        .store
        .template_apply_with(move |facts| {
            let Some(project) = facts.project(&project_id) else {
                return Err(format!("applyWorkflowTemplate: project not found: {project_id}"));
            };
            let (profiles, agents) = (facts.profiles(), facts.agents_in_project(&project_id));
            let task_titles = facts.task_titles(&project_id);
            let apply_facts = ApplyFacts {
                project: &project,
                profiles: &profiles,
                agents: &agents,
                task_titles: &task_titles,
                scope: facts.new_name_scope(&project_id),
                repo_is_loom_home_or_ancestor,
            };
            let mut new_id = || uuid::Uuid::new_v4().to_string();
            plan_apply(template, &apply_facts, ApplyOpts { human_authorized: HUMAN_AUTHORIZED }, &mut new_id, &now)
        })
        .await;
    match applied {
        Ok(Ok(plan)) => (StatusCode::CREATED, Json(plan.to_json())).into_response(),
        Ok(Err(refusal)) => invalid(refusal),
        Err(e) => failed(&e),
    }
}

#[cfg(test)]
mod tests;

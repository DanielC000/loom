//! `/api/agents`: list, create, edit, grant a connection and delete an agent. TS: `gateway/server.ts` 5151 to 5157, 6090, 6323 to 6460.
//!
//! The lists are `Tier::Public` reads, every write `Tier::Human`: an agent's endpoint flag and its credential grants (`connections`,
//! `capabilities`) are human-only trust-boundary keys with no MCP twin. Each write is ONE store closure (`Store::agent_*_with`): the facts are read,
//! the pure validators in `loom_contract` judge them, and the write follows with nothing able to land between (decision b1df40f2).
//!
//! `promptWarning` is not produced yet: it needs the MCP tool tables of `agents/promptLint.ts`, which belong to the MCP card.

use std::path::PathBuf;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::agent::{Agent, AgentPatch};
use loom_contract::agent_name::{resolve_agent_name, RenameScope};
use loom_contract::agent_patch::{agent_credential_grant_write_error, validate_agent_patch};
use loom_contract::error::ErrorKind;
use loom_contract::maybe::Maybe;
use loom_contract::profile::agent_guard::agent_capabilities_codex_profile_error;
use loom_contract::profile::grant_reach::AgentRebindReach;
use loom_store::{AgentDelete, Facts, UpdatePlan};
use serde_json::{json, Map, Value};

use crate::api::{object_body, object_body_with_infinities};
use crate::archive_routes::snapshots;
use crate::error::{failed, unhandled, ApiError};
use crate::AppState;

const FRESH_SPAWN_NOTE: &str = "This grant reaches only a session spawned FRESH after this save — a session that is merely resumed or recycled keeps whatever connections it already had.";

/// SQLite's own text, which the reference's catch-all answers as a 400 when a poll job, trigger or webhook still names the agent.
const FOREIGN_KEY_REFUSAL: &str = "FOREIGN KEY constraint failed";

fn agent_not_found() -> ApiError {
    ApiError::not_found("agent not found")
}

fn invalid(message: impl Into<String>) -> ApiError {
    ApiError::new(ErrorKind::Invalid, message)
}

fn agent_members(agent: &Agent) -> Map<String, Value> {
    match serde_json::to_value(agent) {
        Ok(Value::Object(members)) => members,
        _ => Map::new(),
    }
}

pub async fn list(State(state): State<AppState>, Path(project_id): Path<String>) -> Response {
    match state.store.agents_list(project_id).await {
        Ok(agents) => Json(agents).into_response(),
        Err(e) => failed(&e),
    }
}

pub async fn list_all(State(state): State<AppState>) -> Response {
    match state.store.agents_list_all().await {
        Ok(agents) => Json(agents).into_response(),
        Err(e) => failed(&e),
    }
}

/// `b.startupPrompt ?? ""`. Anything else that is not text reaches the insert in the reference, where stripping its control bytes throws
/// `text.replace is not a function`: Fastify's own 500, after every other refusal.
fn create_prompt(body: &Map<String, Value>) -> Result<String, Box<Response>> {
    match body.get("startupPrompt") {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(text)) => Ok(text.clone()),
        Some(_) => Err(Box::new(unhandled(None, "text.replace is not a function"))),
    }
}

fn decide_create(facts: &Facts<'_>, project_id: &str, body: &Map<String, Value>) -> Result<Agent, Box<Response>> {
    if !facts.project_exists(project_id) {
        return Err(Box::new(ApiError::not_found("project not found").into_response()));
    }
    let Some(name) = body.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()) else {
        return Err(Box::new(invalid("name required").into_response()));
    };
    let scope = facts.new_name_scope(project_id);
    let name = resolve_agent_name(name, &scope).map_err(|e| Box::new(invalid(e).into_response()))?;
    Ok(Agent {
        id: uuid::Uuid::new_v4().to_string(),
        project_id: project_id.to_owned(),
        name,
        startup_prompt: create_prompt(body)?,
        position: scope.siblings.len() as i64,
        profile_id: None,
        endpoint: false,
        io_schema: Value::Null,
        connections: vec![],
        capabilities: vec![],
    })
}

pub async fn create(State(state): State<AppState>, Path(project_id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let body = match object_body(&headers, body).await {
        Ok(body) => body,
        Err(refusal) => return *refusal,
    };
    match state.store.agent_create_with(move |facts| decide_create(facts, &project_id, &body)).await {
        Ok(Ok(agent)) => (StatusCode::CREATED, Json(agent)).into_response(),
        Ok(Err(refusal)) => *refusal,
        Err(e) => failed(&e),
    }
}

/// What the response of an edit adds to the row.
struct EditNotes {
    fresh_spawn_note: bool,
    rebind_reach: Option<AgentRebindReach>,
}

fn decide_edit(facts: &Facts<'_>, id: &str, body: &Map<String, Value>) -> Result<(UpdatePlan, EditNotes), ApiError> {
    let existing = facts.agent(id).ok_or_else(agent_not_found)?;
    let rename = RenameScope {
        agent_id: existing.id.clone(),
        current_name: existing.name.clone(),
        scope: facts.new_name_scope(&existing.project_id),
    };
    let patch = validate_agent_patch(body, |profile| facts.profile(profile).is_some(), &rename).map_err(|r| {
        if r.not_found {
            ApiError::not_found(&r.error)
        } else {
            invalid(r.error)
        }
    })?;
    let refusal = if patch.connections.is_some() || patch.capabilities.is_some() {
        agent_credential_grant_write_error(&existing, &patch, facts)
    } else if let Maybe::Value(profile_id) = &patch.profile_id {
        agent_capabilities_codex_profile_error(&existing.capabilities, facts.profile(profile_id).and_then(|p| p.harness).as_ref())
    } else {
        None
    };
    if let Some(error) = refusal {
        return Err(invalid(error));
    }
    let (rebind_reach, audit) = facts.rebind_audit(&existing, &patch, "rest");
    let fresh_spawn_note = patch.connections.iter().flatten().any(|c| !existing.connections.contains(c));
    let mark_bindings = patch.connections.clone();
    Ok((
        UpdatePlan { agent_id: existing.id, patch, audit, mark_bindings, reset_human_schedules: false },
        EditNotes { fresh_spawn_note, rebind_reach },
    ))
}

pub async fn edit(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (mut body, infinities) = match object_body_with_infinities(&headers, body).await {
        Ok(read) => read,
        Err(refusal) => return *refusal,
    };
    // `ioSchema` is stored as sent: `JSON.stringify` writes each overflowing number in it as `null`, not the validators' stand-in.
    if let Some(schema) = body.get_mut("ioSchema") {
        infinities.under("ioSchema").null_out(schema);
    }
    let edited = match state.store.agent_update_with(move |facts| decide_edit(facts, &id, &body)).await {
        Ok(Ok(edited)) => edited,
        Ok(Err(refusal)) => return refusal.into_response(),
        Err(e) => return failed(&e),
    };
    let (updated, notes) = edited;
    if updated.name_changed || updated.inbox_changed {
        state.fleet.broadcast(&json!({ "t": "questions" }));
    }
    let Some(agent) = updated.agent else { return agent_not_found().into_response() };
    let mut row = agent_members(&agent);
    if notes.fresh_spawn_note {
        row.insert("connectionsFreshSpawnNote".into(), Value::from(FRESH_SPAWN_NOTE));
    }
    if let Some(reach) = notes.rebind_reach {
        row.insert("rebindReach".into(), serde_json::to_value(reach).unwrap_or(Value::Null));
    }
    Json(row).into_response()
}

fn decide_grant(facts: &Facts<'_>, id: &str, body: &Map<String, Value>) -> Result<(String, String), ApiError> {
    let existing = facts.agent(id).ok_or_else(agent_not_found)?;
    let Some(connection_id) = body.get("connectionId").and_then(Value::as_str).filter(|c| !c.is_empty()) else {
        return Err(invalid("connectionId must be a non-empty string"));
    };
    if facts.connection(connection_id).is_none() {
        return Err(ApiError::not_found("connection not found"));
    }
    let after_add =
        AgentPatch { connections: Some([existing.connections.clone(), vec![connection_id.to_owned()]].concat()), ..AgentPatch::default() };
    if let Some(error) = agent_credential_grant_write_error(&existing, &after_add, facts) {
        return Err(invalid(error));
    }
    Ok((existing.id, connection_id.to_owned()))
}

pub async fn grant_connection(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let body = match object_body(&headers, body).await {
        Ok(body) => body,
        Err(refusal) => return *refusal,
    };
    let granted = match state.store.agent_add_connection_with(move |facts| decide_grant(facts, &id, &body)).await {
        Ok(Ok(Some(granted))) => granted,
        Ok(Ok(None)) => return agent_not_found().into_response(),
        Ok(Err(refusal)) => return refusal.into_response(),
        Err(e) => return failed(&e),
    };
    if granted.inbox_changed {
        state.fleet.broadcast(&json!({ "t": "questions" }));
    }
    let Some(agent) = granted.agent else { return agent_not_found().into_response() };
    let mut row = agent_members(&agent);
    row.insert("added".into(), Value::Bool(granted.added));
    if granted.added {
        row.insert("connectionsFreshSpawnNote".into(), Value::from(FRESH_SPAWN_NOTE));
    }
    Json(row).into_response()
}

pub async fn delete(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(refusal) = object_body(&headers, body).await {
        return *refusal;
    }
    let (agent, deleted) = match state.store.agent_delete_if_idle(id.clone()).await {
        Ok(AgentDelete::NotFound) => return agent_not_found().into_response(),
        Ok(AgentDelete::Live(live)) => {
            return invalid(format!("cannot delete an agent with live sessions — stop the fleet first ({live} still live)")).into_response()
        }
        Ok(AgentDelete::Deleted(gone)) => (gone.agent, gone.deleted),
        Err(e) if e.is_foreign_key_violation() => return invalid(FOREIGN_KEY_REFUSAL).into_response(),
        Err(e) => return failed(&e),
    };
    for session in &deleted.session_ids {
        state.fleet.broadcast(&json!({ "t": "session:remove", "id": session }));
    }
    if deleted.questions_changed {
        state.fleet.broadcast(&json!({ "t": "questions" }));
    }
    let (archives, project_id, sessions): (PathBuf, String, Vec<String>) =
        (state.projects.dirs.archives.clone(), agent.project_id, deleted.session_ids.clone());
    let _ = tokio::task::spawn_blocking(move || sessions.iter().for_each(|s| snapshots::remove(&archives, &project_id, s))).await;
    Json(json!({ "ok": true, "deleted": { "agent": id, "sessions": deleted.session_ids.len() } })).into_response()
}

#[cfg(test)]
mod tests;

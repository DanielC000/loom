//! `/api/project-links`: the owner-declared symmetric links that gate `peer_message` between two projects. TS: `gateway/server.ts`
//! 3363 to 3386 and `projects/links.ts`.
//!
//! The list is a `Tier::Public` read, the other two are `Tier::Human`; none has an MCP twin: an agent must never be able to widen its own cross-project reach.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use serde_json::{json, Value};

use crate::api::object_body;
use crate::error::ApiError;
use crate::AppState;

fn invalid(message: impl Into<String>) -> Response {
    ApiError::new(ErrorKind::Invalid, message).into_response()
}

pub async fn list(State(state): State<AppState>) -> Response {
    match state.store.project_links_list().await {
        Ok(links) => Json(links).into_response(),
        Err(e) => ApiError::from_error(&e).into_response(),
    }
}

/// Why a pair cannot be linked, in the order `createProjectLink` checks: a missing or empty id, a self-link, an unknown project.
async fn link_refusal(state: &AppState, a: &str, b: &str) -> Result<Option<String>, ApiError> {
    if a.is_empty() || b.is_empty() {
        return Ok(Some("projectAId and projectBId are required".into()));
    }
    if a == b {
        return Ok(Some("cannot link a project to itself".into()));
    }
    for id in [a, b] {
        match state.store.project_get(id.to_owned()).await {
            Ok(Some(_)) => {}
            Ok(None) => return Ok(Some(format!("project not found: {id}"))),
            Err(e) => return Err(ApiError::from_error(&e)),
        }
    }
    match state.store.projects_are_linked(a.to_owned(), b.to_owned()).await {
        Ok(true) => Ok(Some(ALREADY_LINKED.into())),
        Ok(false) => Ok(None),
        Err(e) => Err(ApiError::from_error(&e)),
    }
}

const ALREADY_LINKED: &str = "these projects are already linked";

pub async fn create(State(state): State<AppState>, headers: axum::http::HeaderMap, body: axum::body::Body) -> Response {
    let input = match object_body(&headers, body).await {
        Ok(input) => input,
        Err(reply) => return *reply,
    };
    let (Some(Value::String(a)), Some(Value::String(b))) = (input.get("projectA"), input.get("projectB")) else {
        return invalid("projectA and projectB must be strings");
    };
    match link_refusal(&state, a, b).await {
        Err(e) => return e.into_response(),
        Ok(Some(message)) => return invalid(message),
        Ok(None) => {}
    }
    match state.store.project_link_create(a.clone(), b.clone()).await {
        Ok(Some(link)) => (StatusCode::CREATED, Json(link)).into_response(),
        Ok(None) => invalid(ALREADY_LINKED),
        Err(e) => ApiError::from_error(&e).into_response(),
    }
}

pub async fn delete(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: axum::http::HeaderMap,
    body: axum::body::Body,
) -> Response {
    if let Err(refusal) = object_body(&headers, body).await {
        return *refusal;
    }
    match state.store.project_link_delete(id).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => ApiError::from_error(&e).into_response(),
    }
}

#[cfg(test)]
mod tests;

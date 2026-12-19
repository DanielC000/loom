//! `POST /api/sessions/:id/resume` and `POST /api/sessions/:id/restore`. TS: `gateway/server.ts` 7107-7127 and 7989-8002 (the reference copy).
//!
//! Both are human-only writes (`Tier::Human`): neither is an agent tool. The mappings differ on purpose: `/resume` answers a refusal 409 and any
//! other failure 500, `/restore` answers the same refusals 409 but every other failure 400, including the barred-manager and setup-sibling ones.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use serde_json::{json, Value};

use crate::api::object_body;
use crate::error::{unhandled, ApiError};
use crate::session_control::{ResumeFailure, StartFailure, StartKind, StopMode};
use crate::AppState;

fn body(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

fn held(message: &str, holder_session_id: &str) -> Response {
    (StatusCode::CONFLICT, Json(json!({ "error": message, "holderSessionId": holder_session_id }))).into_response()
}

fn unavailable() -> Response {
    ApiError::new(ErrorKind::Cancelled, "the session layer is not available").into_response()
}

/// What the reference's `role ===` ladder (gateway/server.ts:7135-7164) makes of the body's `role`.
#[derive(Debug, PartialEq, Eq)]
enum Dispatch {
    Refused(&'static str),
    /// A start this build does not carry yet (card C): the named role.
    NotBuilt(&'static str),
    Start(StartKind),
}

const RUN_REFUSED: &str = "the 'run' session kind is not human-spawnable; Agent Runs are started internally (R3 adds the keyed trigger)";
const OPERATOR_REFUSED: &str = "the 'operator' session role was retired";

/// A role that is absent, not text, or unknown starts a plain-by-profile session, never a refusal (the ladder falls through to `startNew`).
fn dispatch(role: Option<&str>) -> Dispatch {
    match role {
        Some("run") => Dispatch::Refused(RUN_REFUSED),
        Some("operator") => Dispatch::Refused(OPERATOR_REFUSED),
        Some("manager") => Dispatch::Start(StartKind::Manager),
        Some("plain") => Dispatch::Start(StartKind::Plain),
        Some("platform") => Dispatch::NotBuilt("platform"),
        Some("auditor") => Dispatch::NotBuilt("auditor"),
        Some("workspace-auditor") => Dispatch::NotBuilt("workspace-auditor"),
        Some("setup") => Dispatch::NotBuilt("setup"),
        _ => Dispatch::Start(StartKind::Auto),
    }
}

/// `POST /api/agents/:id/sessions`. TS: `gateway/server.ts` 7129-7171.
pub async fn start(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, request: axum::body::Body) -> Response {
    let members = match object_body(&headers, request).await {
        Ok(members) => members,
        Err(refusal) => return *refusal,
    };
    let kind = match dispatch(members.get("role").and_then(Value::as_str)) {
        Dispatch::Refused(message) => return body(StatusCode::BAD_REQUEST, message),
        Dispatch::NotBuilt(role) => {
            return ApiError::new(ErrorKind::Unsupported, format!("not supported by this build yet: starting a {role} session"))
                .into_response()
        }
        Dispatch::Start(kind) => kind,
    };
    match state.sessions.start(id, kind).await {
        Ok(session) => Json(session).into_response(),
        Err(StartFailure::AgentNotFound) => body(StatusCode::NOT_FOUND, "agent not found"),
        Err(StartFailure::SecondLiveManager { message, holder_session_id }) => held(&message, &holder_session_id),
        Err(StartFailure::Refused(message)) => body(StatusCode::CONFLICT, &message),
        Err(StartFailure::Other(message)) => unhandled(None, &message),
        Err(StartFailure::Unavailable) => unavailable(),
    }
}

/// `POST /api/sessions/:id/stop`. TS: `gateway/server.ts` 7297-7306. Always `{ok:true}`: an unknown or already-stopped session is not an error, and
/// the kill is not awaited. Host shells (the reference's 409, decision 710a34fa) do not exist here.
pub async fn stop(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, request: axum::body::Body) -> Response {
    let members = match object_body(&headers, request).await {
        Ok(members) => members,
        Err(refusal) => return *refusal,
    };
    let mode = if members.get("mode").and_then(Value::as_str) == Some("hard") { StopMode::Hard } else { StopMode::Graceful };
    match state.sessions.stop(id, mode).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(message) => unhandled(None, &message),
    }
}

pub async fn resume(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    match state.sessions.resume(id).await {
        Ok(session) => Json(session).into_response(),
        Err(ResumeFailure::NotFound) => body(StatusCode::NOT_FOUND, "session not found"),
        Err(ResumeFailure::Refusal(message) | ResumeFailure::Barred(message)) => body(StatusCode::CONFLICT, &message),
        Err(ResumeFailure::SecondLiveManager { message, holder_session_id }) => held(&message, &holder_session_id),
        Err(ResumeFailure::Other(message)) => unhandled(None, &message),
        Err(ResumeFailure::Unavailable) => unavailable(),
    }
}

#[cfg(test)]
mod stop_tests;
#[cfg(test)]
mod tests;

pub async fn restore(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    match state.store.session_get(id.clone()).await {
        Ok(Some(_)) => {}
        Ok(None) => return body(StatusCode::NOT_FOUND, "session not found"),
        Err(error) => return ApiError::from_error(&error).into_response(),
    }
    match state.sessions.restore(id.clone()).await {
        Ok(()) => Json(json!({ "restored": id })).into_response(),
        Err(ResumeFailure::Refusal(message)) => body(StatusCode::CONFLICT, &message),
        Err(ResumeFailure::SecondLiveManager { message, holder_session_id }) => held(&message, &holder_session_id),
        Err(ResumeFailure::NotFound) => body(StatusCode::BAD_REQUEST, "session not found"),
        Err(ResumeFailure::Barred(message) | ResumeFailure::Other(message)) => body(StatusCode::BAD_REQUEST, &message),
        Err(ResumeFailure::Unavailable) => unavailable(),
    }
}

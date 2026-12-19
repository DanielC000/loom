//! The two human usage-limit clear routes. TS: `gateway/server.ts` `POST /api/usage/clear-hold` and `POST /api/sessions/:id/rate-limit/clear`.
//!
//! Both are `Tier::Human` (the reference's uniform loopback-secret guard on every `/api/*` write, and never an agent tool). A clear that cannot drop the
//! usage record answers 500 with the failure's text and changes nothing else (@decision 4deac1f1: the reference clears the record first too, but a
//! failure there never reached the human, and sessions were resumed into a gate that stayed held).

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

use crate::error::{unhandled, ApiError};
use crate::AppState;

#[cfg(test)]
mod tests;

pub async fn clear_hold(State(state): State<AppState>) -> Response {
    match state.usage.clear_hold().await {
        Ok(cleared) => Json(json!({ "cleared": true, "resumed": cleared.resumed })).into_response(),
        Err(message) => unhandled(None, &message),
    }
}

pub async fn clear_session(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    match state.store.session_get(id.clone()).await {
        Ok(Some(_)) => {}
        Ok(None) => return (StatusCode::NOT_FOUND, Json(json!({ "error": "session not found" }))).into_response(),
        Err(error) => return ApiError::from_error(&error).into_response(),
    }
    if let Err(message) = state.usage.clear_session(id.clone()).await {
        return unhandled(None, &message);
    }
    match state.store.session_get(id).await {
        Ok(Some(session)) => Json(session).into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "error": "session not found" }))).into_response(),
        Err(error) => ApiError::from_error(&error).into_response(),
    }
}

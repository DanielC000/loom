//! `/api/preset-prompts` and `/api/preset-prompt-suggestions`: the global terminal action-buttons and the candidates proposed for them.
//! TS: `gateway/server.ts` 1620 to 1690.
//!
//! Plain human and UI data: the reads are `Tier::Public`, the writes `Tier::Human`, and no MCP tool or remote caller reaches them
//! (they are not on the remote Tier-1 list). The one agent-side producer of a suggestion is the auditors' MCP tool, which calls the same store method.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use loom_contract::number::{js_trim, Infinities, JsNum};
use loom_contract::preset::{validate_preset_field, validate_preset_suggestion, PRESET_LABEL_MAX, PRESET_PROMPT_MAX};
use loom_store::{Adopt, Dismiss, PresetPatch, Suggested};
use serde_json::{json, Map, Value};

use crate::api::{object_body, object_body_with_infinities};
use crate::error::ApiError;
use crate::AppState;

fn invalid(message: impl Into<String>) -> Response {
    ApiError::new(ErrorKind::Invalid, message).into_response()
}

fn failed<E: loom_contract::error::Classify + std::fmt::Display>(error: &E) -> Response {
    ApiError::from_error(error).into_response()
}

/// The text of a member the validator has already accepted as a string.
fn text(input: &Map<String, Value>, key: &str) -> String {
    input.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

pub async fn list(State(state): State<AppState>) -> Response {
    match state.store.preset_list().await {
        Ok(presets) => Json(presets).into_response(),
        Err(e) => failed(&e),
    }
}

pub async fn create(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let input = match object_body(&headers, body).await {
        Ok(input) => input,
        Err(reply) => return *reply,
    };
    let error = validate_preset_field("label", input.get("label"), PRESET_LABEL_MAX)
        .or_else(|| validate_preset_field("prompt", input.get("prompt"), PRESET_PROMPT_MAX));
    if let Some(error) = error {
        return invalid(error);
    }
    match state.store.preset_create(js_trim(&text(&input, "label")).to_owned(), text(&input, "prompt")).await {
        Ok(created) => (StatusCode::CREATED, Json(created)).into_response(),
        Err(e) => failed(&e),
    }
}

/// The patch a PUT body asks for, or the 400 that refuses it: label, then prompt, then position, each checked only when sent.
fn preset_patch(input: &Map<String, Value>, infinities: &Infinities) -> Result<PresetPatch, String> {
    let mut patch = PresetPatch::default();
    if let Some(label) = input.get("label") {
        if let Some(error) = validate_preset_field("label", Some(label), PRESET_LABEL_MAX) {
            return Err(error);
        }
        patch.label = Some(js_trim(&text(input, "label")).to_owned());
    }
    if let Some(prompt) = input.get("prompt") {
        if let Some(error) = validate_preset_field("prompt", Some(prompt), PRESET_PROMPT_MAX) {
            return Err(error);
        }
        patch.prompt = Some(text(input, "prompt"));
    }
    if let Some(position) = input.get("position") {
        match JsNum::of(position, infinities, &["position"]) {
            Some(JsNum::Finite(position)) => patch.position = Some(position),
            _ => return Err("position must be a finite number".into()),
        }
    }
    Ok(patch)
}

pub async fn update(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (input, infinities) = match object_body_with_infinities(&headers, body).await {
        Ok(read) => read,
        Err(reply) => return *reply,
    };
    match state.store.preset_get(id.clone()).await {
        Ok(Some(_)) => {}
        Ok(None) => return ApiError::not_found("preset prompt not found").into_response(),
        Err(e) => return failed(&e),
    }
    let patch = match preset_patch(&input, &infinities) {
        Ok(patch) => patch,
        Err(message) => return invalid(message),
    };
    if let Err(e) = state.store.preset_update(id.clone(), patch).await {
        return failed(&e);
    }
    match state.store.preset_get(id).await {
        Ok(row) => Json(row).into_response(),
        Err(e) => failed(&e),
    }
}

pub async fn delete(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(refusal) = object_body(&headers, body).await {
        return *refusal;
    }
    match state.store.preset_delete(id).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => failed(&e),
    }
}

pub async fn suggestions(State(state): State<AppState>) -> Response {
    match state.store.suggestion_list().await {
        Ok(rows) => Json(rows).into_response(),
        Err(e) => failed(&e),
    }
}

pub async fn suggest(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let input = match object_body(&headers, body).await {
        Ok(input) => input,
        Err(reply) => return *reply,
    };
    if let Some(error) = validate_preset_suggestion(input.get("label"), input.get("prompt"), input.get("rationale")) {
        return invalid(error);
    }
    let rationale = input.get("rationale").and_then(Value::as_str).map(|r| js_trim(r).to_owned());
    match state.store.suggestion_suggest(js_trim(&text(&input, "label")).to_owned(), text(&input, "prompt"), rationale).await {
        Ok(Suggested::Fresh(row)) => (StatusCode::CREATED, Json(row)).into_response(),
        Ok(Suggested::Deduped { reason }) => Json(json!({ "deduped": true, "reason": reason })).into_response(),
        Err(e) => failed(&e),
    }
}

fn already(id: &str, status: &loom_contract::enums::SuggestionStatus) -> Response {
    ApiError::new(ErrorKind::Conflict, format!("suggestion {id} is already {}", status.as_str())).into_response()
}

const SUGGESTION_NOT_FOUND: &str = "preset prompt suggestion not found";

pub async fn adopt(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(refusal) = object_body(&headers, body).await {
        return *refusal;
    }
    match state.store.suggestion_adopt(id.clone()).await {
        Ok(Adopt::Adopted(preset)) => (StatusCode::CREATED, Json(preset)).into_response(),
        Ok(Adopt::NotFound) => ApiError::not_found(SUGGESTION_NOT_FOUND).into_response(),
        Ok(Adopt::NotPending(status)) => already(&id, &status),
        Err(e) => failed(&e),
    }
}

pub async fn dismiss(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(refusal) = object_body(&headers, body).await {
        return *refusal;
    }
    match state.store.suggestion_dismiss(id.clone()).await {
        Ok(Dismiss::Done) => Json(json!({ "ok": true })).into_response(),
        Ok(Dismiss::NotFound) => ApiError::not_found(SUGGESTION_NOT_FOUND).into_response(),
        Ok(Dismiss::NotPending(status)) => already(&id, &status),
        Err(e) => failed(&e),
    }
}

#[cfg(test)]
mod tests;

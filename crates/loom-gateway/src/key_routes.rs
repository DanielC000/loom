//! `/api/projects/{id}/keys` and `/api/keys/{id}`: list, mint, edit, rotate and delete a project API key. TS: `gateway/server.ts` 6440 to 6523.
//!
//! The writes are `Tier::Human` and no key route is on the remote Tier-1 list, so a remote caller is refused by the wall whatever token it holds.
//! The answer is always `ApiKey` (the public metadata): salt and hash are never read here. The plaintext is returned once, by mint and rotate.
//! The refusals come in the order of the reference. The allowlist is read before the caps and the status only to keep that order; the store
//! transaction checks it again, so an agent demoted in between still refuses the write. `POST /api/keys/{id}/kill` is not ported.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::enums::KeyStatus;
use loom_contract::keys::{ApiKey, ApiKeyCaps};
use loom_contract::number::{js_string_at, Infinities, JsNum, JsNumber};
use loom_keys::{mint_credential, TokenKind};
use loom_store::{ApiKeyPatch, KeyWrite, NewApiKey, StoreError};
use serde_json::{json, Map, Value};

use crate::api::{object_body, object_body_with_infinities};
use crate::error::{failed, invalid, mint_failed, ApiError};
use crate::AppState;

const CAP_FIELDS: [&str; 3] = ["maxConcurrentRuns", "dailyTokenCap", "dailySpendCap"];

/// A refusal the handler returns as it is; boxed so a validator's `Result` stays small.
type Refusal = Box<Response>;

fn refuse(message: impl Into<String>) -> Refusal {
    Box::new(invalid(message))
}

fn key_not_found() -> Response {
    ApiError::not_found("key not found").into_response()
}

fn bad_agent(id: &str) -> Response {
    invalid(format!("agent {id} is not an endpoint agent in this project"))
}

/// The answer to a key write: `on_written` for the stored key, the one 400 text for an allowlist entry the transaction refused, a 404 for a key
/// that is gone.
fn answer_write(write: Result<KeyWrite, StoreError>, on_written: impl FnOnce(ApiKey) -> Response) -> Response {
    match write {
        Ok(KeyWrite::Written(key)) => on_written(key),
        Ok(KeyWrite::BadEndpointAgent(bad)) => bad_agent(&bad),
        Ok(KeyWrite::NotFound) => key_not_found(),
        Err(e) => failed(&e),
    }
}

/// A `status` member the reference accepts: one of the three, as a string.
fn status_of(input: &Map<String, Value>) -> Result<Option<KeyStatus>, Refusal> {
    match input.get("status") {
        None => Ok(None),
        Some(Value::String(text)) => match KeyStatus::from(text.as_str()) {
            KeyStatus::Other(_) => Err(refuse("status must be active|paused|revoked")),
            known => Ok(Some(known)),
        },
        Some(_) => Err(refuse("status must be active|paused|revoked")),
    }
}

/// An `endpointAgentIds` member: absent, or a string array whose every id is an endpoint agent of the project.
async fn allowlist_of(state: &AppState, project_id: &str, input: &Map<String, Value>) -> Result<Option<Vec<String>>, Refusal> {
    let Some(raw) = input.get("endpointAgentIds") else { return Ok(None) };
    let ids: Option<Vec<String>> = raw.as_array().and_then(|items| items.iter().map(|v| v.as_str().map(str::to_owned)).collect());
    let Some(ids) = ids else { return Err(refuse("endpointAgentIds must be a string[]")) };
    match state.store.first_non_endpoint_agent(project_id.to_owned(), ids.clone()).await {
        Ok(None) => Ok(Some(ids)),
        Ok(Some(bad)) => Err(Box::new(bad_agent(&bad))),
        Err(e) => Err(Box::new(failed(&e))),
    }
}

/// A `caps` member: each dimension absent, null or a non-negative number. Anything that is not an object has no members.
fn caps_of(raw: Option<&Value>, infinities: &Infinities) -> Result<ApiKeyCaps, Refusal> {
    let none = Map::new();
    let members = raw.and_then(Value::as_object).unwrap_or(&none);
    let mut caps = [None; 3];
    for (slot, field) in caps.iter_mut().zip(CAP_FIELDS) {
        let member = members.get(field);
        *slot = match (member, member.and_then(|v| JsNum::of(v, infinities, &["caps", field]))) {
            (None | Some(Value::Null), None) => None,
            (_, Some(JsNum::Finite(v))) if v >= 0.0 => Some(JsNumber(v)),
            _ => return Err(refuse(format!("{field} must be a non-negative number or null"))),
        };
    }
    let [max_concurrent_runs, daily_token_cap, daily_spend_cap] = caps;
    Ok(ApiKeyCaps { max_concurrent_runs, daily_token_cap, daily_spend_cap })
}

pub async fn list(State(state): State<AppState>, Path(project_id): Path<String>) -> Response {
    match state.store.project_get(project_id.clone()).await {
        Ok(Some(_)) => {}
        Ok(None) => return ApiError::not_found("project not found").into_response(),
        Err(e) => return failed(&e),
    }
    match state.store.api_keys_list(project_id).await {
        Ok(keys) => Json(keys).into_response(),
        Err(e) => failed(&e),
    }
}

pub async fn create(State(state): State<AppState>, Path(project_id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (input, infinities) = match object_body_with_infinities(&headers, body).await {
        Ok(read) => read,
        Err(reply) => return *reply,
    };
    match state.store.project_get(project_id.clone()).await {
        Ok(Some(_)) => {}
        Ok(None) => return ApiError::not_found("project not found").into_response(),
        Err(e) => return failed(&e),
    }
    let status = match status_of(&input) {
        Ok(status) => status,
        Err(refusal) => return *refusal,
    };
    let endpoint_agent_ids = match allowlist_of(&state, &project_id, &input).await {
        Ok(ids) => ids.unwrap_or_default(),
        Err(refusal) => return *refusal,
    };
    let caps = match caps_of(input.get("caps"), &infinities) {
        Ok(caps) => caps,
        Err(refusal) => return *refusal,
    };
    let minted = match mint_credential(TokenKind::ApiKey, None) {
        Ok(minted) => minted,
        Err(e) => return mint_failed(TokenKind::ApiKey, &e),
    };
    let name = input.get("name").map(|n| js_string_at(n, &infinities, &mut vec!["name".to_owned()])).unwrap_or_default();
    let new = NewApiKey { id: minted.id, salt: minted.salt, hash: minted.hash.into(), project_id, name, endpoint_agent_ids, caps, status };
    answer_write(state.store.api_key_create(new).await, |key| created(key, minted.plaintext.as_str()))
}

fn created(key: ApiKey, plaintext: &str) -> Response {
    (StatusCode::CREATED, Json(json!({ "key": key, "plaintext": plaintext }))).into_response()
}

pub async fn edit(State(state): State<AppState>, Path(key_id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (input, infinities) = match object_body_with_infinities(&headers, body).await {
        Ok(read) => read,
        Err(reply) => return *reply,
    };
    let existing = match state.store.api_key_get(key_id.clone()).await {
        Ok(Some(existing)) => existing,
        Ok(None) => return key_not_found(),
        Err(e) => return failed(&e),
    };
    let mut patch = ApiKeyPatch { name: input.get("name").and_then(Value::as_str).map(str::to_owned), ..ApiKeyPatch::default() };
    match allowlist_of(&state, &existing.project_id, &input).await {
        Ok(ids) => patch.endpoint_agent_ids = ids,
        Err(refusal) => return *refusal,
    }
    if let Some(raw) = input.get("caps") {
        match caps_of(Some(raw), &infinities) {
            Ok(caps) => patch.caps = Some(caps),
            Err(refusal) => return *refusal,
        }
    }
    match status_of(&input) {
        Ok(status) => patch.status = status,
        Err(refusal) => return *refusal,
    }
    answer_write(state.store.api_key_update(key_id, patch).await, |key| Json(key).into_response())
}

pub async fn rotate(State(state): State<AppState>, Path(key_id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(reply) = object_body(&headers, body).await {
        return *reply;
    }
    match state.store.api_key_get(key_id.clone()).await {
        Ok(Some(_)) => {}
        Ok(None) => return key_not_found(),
        Err(e) => return failed(&e),
    }
    let minted = match mint_credential(TokenKind::ApiKey, Some(&key_id)) {
        Ok(minted) => minted,
        Err(e) => return mint_failed(TokenKind::ApiKey, &e),
    };
    match state.store.api_key_rotate(key_id, minted.salt.as_str().to_owned(), minted.hash).await {
        Ok(Some(key)) => Json(json!({ "key": key, "plaintext": minted.plaintext.as_str() })).into_response(),
        Ok(None) => key_not_found(),
        Err(e) => failed(&e),
    }
}

pub async fn delete(State(state): State<AppState>, Path(key_id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(reply) = object_body(&headers, body).await {
        return *reply;
    }
    match state.store.api_key_get(key_id.clone()).await {
        Ok(Some(_)) => {}
        Ok(None) => return key_not_found(),
        Err(e) => return failed(&e),
    }
    match state.store.api_key_delete(key_id).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => failed(&e),
    }
}

#[cfg(test)]
mod tests;

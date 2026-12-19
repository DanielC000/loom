//! `/api/profiles`: list, read, create, edit and delete a profile (the rig an agent runs under), and the four bundled-profile routes
//! (reset, update diff, merge preview, adopt). TS: `gateway/server.ts` 4995 to 5149.
//!
//! The reads are `Tier::Public` (the list and the single read also on the remote Tier-1 list), the writes `Tier::Human`: every human-only key
//! (`harness`, `codexProvider`, `browserTesting`, `documentConversion`, `vaultWrite`, `allowDelta`) is settable here and nowhere an agent can
//! reach. The validators, the grant reach and the customization merge are `loom_contract::profile`; this file only reads the facts they need
//! and sequences the refusals in the reference's order. Reset and adopt each do their read, check and write in one store call.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::agent::{CodexProvider, Profile};
use loom_contract::enums::SessionRole;
use loom_contract::error::ErrorKind;
use loom_contract::profile::agent_guard::bound_agent_capabilities_codex_flip_error;
use loom_contract::profile::codex_provider::{codex_provider_binding_connection, codex_provider_binding_error, ConnectionFacts};
use loom_contract::profile::customization::CustomizationState;
use loom_contract::profile::grant_reach::{profile_delete_grant_reach, profile_delete_widens, profile_grant_reach, GrantFields};
use loom_contract::profile::validate::{validate_profile, ProfileCheck};
use loom_store::{ProfileAdopt, ProfilePatch, StoreError, Written};
use serde_json::{json, Map, Value};

use crate::api::request_body;
use crate::error::{failed, invalid, unhandled, ApiError};
use crate::AppState;

/// Computed fields a GET carries and a PUT must therefore drop, so a verbatim GET-then-PUT round trip passes the strict validator.
const COMPUTED_KEYS: [&str; 5] = ["id", "bundled", "customized", "updateAvailable", "grantReach"];

fn not_found() -> Response {
    ApiError::not_found("profile not found").into_response()
}

/// `req.body`: no body reads as `null`.
async fn read_body(headers: &HeaderMap, body: axum::body::Body) -> Result<Value, Box<Response>> {
    request_body(headers, body).await.map(|(body, _)| body.into_value().unwrap_or(Value::Null))
}

fn no_bundled_version() -> Response {
    ApiError::not_found("no bundled version for this profile").into_response()
}

/// A snapshot the reference throws on is its unhandled 500; every other store fault is the usual answer.
fn store_failed(error: &StoreError) -> Response {
    match error {
        StoreError::ProfileSnapshot(message) => unhandled(None, message),
        other => failed(other),
    }
}

/// The customization state a read adds to a row: `bundled: true` with `customized` and `updateAvailable` for a profile whose NAME is a bundled
/// one (a REST-created profile named like one included), and `bundled: false` alone for every other.
fn customization_state(state: Option<CustomizationState>) -> Map<String, Value> {
    match state {
        None => Map::from_iter([("bundled".to_owned(), Value::Bool(false))]),
        Some(s) => Map::from_iter([
            ("bundled".to_owned(), Value::Bool(true)),
            ("customized".to_owned(), Value::Bool(s.customized)),
            ("updateAvailable".to_owned(), Value::Bool(s.update_available)),
        ]),
    }
}

fn profile_json(profile: &Profile) -> Value {
    serde_json::to_value(profile).unwrap_or(Value::Null)
}

fn row_json(profile: &Profile, state: Option<CustomizationState>) -> Value {
    let mut row = profile_json(profile);
    if let Value::Object(members) = &mut row {
        members.extend(customization_state(state));
    }
    row
}

/// Warms the markitdown venv when a profile turns document conversion on. The Python provisioning is not ported, so there is nothing to warm.
fn prewarm_markitdown() {}

pub async fn list(State(state): State<AppState>) -> Response {
    match state.store.profile_views().await {
        Ok(rows) => Json(rows.iter().map(|v| row_json(&v.profile, v.state)).collect::<Vec<_>>()).into_response(),
        Err(e) => store_failed(&e),
    }
}

pub async fn get(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    match state.store.profile_view(id).await {
        Ok(Some(v)) => Json(row_json(&v.profile, v.state)).into_response(),
        Ok(None) => not_found(),
        Err(e) => store_failed(&e),
    }
}

/// The connection a codex provider is bound to, read only when there is one to bind. A refusal carries the reference's suffix: until the
/// provider is fixed or cleared, no save of the profile can succeed.
async fn provider_binding_error(state: &AppState, provider: Option<&CodexProvider>) -> Result<Option<String>, Box<Response>> {
    let Some((provider, connection_id)) = provider.and_then(|p| Some((p, codex_provider_binding_connection(p)?))) else { return Ok(None) };
    let row = state.store.connection_get(connection_id.to_owned()).await.map_err(|e| Box::new(failed(&e)))?;
    let facts = row.map(|c| ConnectionFacts { host: c.host, auth_scheme: c.auth_scheme.as_str().to_owned() });
    Ok(codex_provider_binding_error(provider, facts.as_ref())
        .map(|e| format!("{e} — until the codex model provider is fixed or cleared on this profile, no save of this profile can succeed")))
}

pub async fn create(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let raw = match read_body(&headers, body).await {
        Ok(raw) => raw,
        Err(refusal) => return *refusal,
    };
    let valid = match validate_profile(&raw, &ProfileCheck::default()) {
        Ok(valid) => valid,
        Err(error) => return invalid(format!("invalid profile: {error}")),
    };
    match provider_binding_error(&state, valid.codex_provider.as_ref()).await {
        Ok(None) => {}
        Ok(Some(error)) => return invalid(error),
        Err(refusal) => return *refusal,
    }
    let id = uuid::Uuid::new_v4().to_string();
    if let Err(e) = state.store.profile_insert(valid.clone().into_profile(id.clone())).await {
        return failed(&e);
    }
    if valid.document_conversion {
        prewarm_markitdown();
    }
    (StatusCode::CREATED, Json(valid.inserted_json(&id))).into_response()
}

/// `(req.body ?? {})` spread into an object, minus the computed keys. An array or a string spreads into its index keys (a string by UTF-16
/// unit, like JS), which the strict validator then names as unrecognized.
fn patch_members(raw: Value) -> Map<String, Value> {
    let members: Map<String, Value> = match raw {
        Value::Object(members) => members,
        Value::Array(items) => items.into_iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        Value::String(text) => {
            text.encode_utf16().enumerate().map(|(i, unit)| (i.to_string(), Value::from(String::from_utf16_lossy(&[unit])))).collect()
        }
        _ => Map::new(),
    };
    members.into_iter().filter(|(key, _)| !COMPUTED_KEYS.contains(&key.as_str())).collect()
}

pub async fn update(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let raw = match read_body(&headers, body).await {
        Ok(raw) => raw,
        Err(refusal) => return *refusal,
    };
    let existing = match state.store.profile_get(id.clone()).await {
        Ok(Some(existing)) => existing,
        Ok(None) => return not_found(),
        Err(e) => return failed(&e),
    };
    let patch = patch_members(raw);
    let mut merged: Map<String, Value> = match profile_json(&existing) {
        Value::Object(members) => members.into_iter().filter(|(key, _)| key != "id").collect(),
        _ => Map::new(),
    };
    merged.extend(patch.clone());
    let patch = Value::Object(patch);
    let check = ProfileCheck { previous_role: existing.role.as_ref().map(SessionRole::as_str), patch: Some(&patch) };
    let valid = match validate_profile(&Value::Object(merged), &check) {
        Ok(valid) => valid,
        Err(error) => return invalid(format!("invalid profile: {error}")),
    };
    let agents = match state.store.agents_list_all().await {
        Ok(agents) => agents,
        Err(e) => return failed(&e),
    };
    if let Some(error) = bound_agent_capabilities_codex_flip_error(&agents, &id, existing.harness.as_ref(), valid.harness.as_ref()) {
        return invalid(error);
    }
    match provider_binding_error(&state, valid.codex_provider.as_ref()).await {
        Ok(None) => {}
        Ok(Some(error)) => return invalid(error),
        Err(refusal) => return *refusal,
    }
    if let Err(e) = state.store.profile_update(id.clone(), ProfilePatch::from(&valid)).await {
        return failed(&e);
    }
    let bound_now = match state.store.agents_list_all().await {
        Ok(agents) => agents,
        Err(e) => return failed(&e),
    };
    let reach = profile_grant_reach(&id, &GrantFields::from(&existing), &GrantFields::from(&valid), &bound_now);
    if let Some(reach) = &reach {
        state.store.profile_reach_event_file(&id, &valid.name, "rest", reach).await;
    }
    if valid.document_conversion {
        prewarm_markitdown();
    }
    match state.store.profile_get(id).await {
        Ok(Some(saved)) => {
            let mut row = profile_json(&saved);
            if let (Some(reach), Value::Object(members)) = (&reach, &mut row) {
                members.insert("grantReach".into(), serde_json::to_value(reach).unwrap_or(Value::Null));
            }
            Json(row).into_response()
        }
        Ok(None) => not_found(),
        Err(e) => failed(&e),
    }
}

/// Idempotent: an unknown id is still `{ok: true}`. The agents are read in the same store transaction as the delete (so their bindings are
/// what the delete saw, and a read fault aborts it); the event is filed only after the delete succeeded.
pub async fn delete(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(refusal) = read_body(&headers, body).await {
        return *refusal;
    }
    let existing = match state.store.profile_get(id.clone()).await {
        Ok(existing) => existing,
        Err(e) => return failed(&e),
    };
    let widens = existing.as_ref().filter(|p| profile_delete_widens(p));
    let agents = match state.store.profile_delete_reading_agents(id.clone(), widens.is_some()).await {
        Ok(agents) => agents,
        Err(e) => return failed(&e),
    };
    let reach = widens.and_then(|existing| profile_delete_grant_reach(&id, existing, &agents));
    let Some(reach) = reach else { return Json(json!({ "ok": true })).into_response() };
    if let Some(existing) = &existing {
        state.store.profile_reach_event_file(&id, &existing.name, "rest", &reach).await;
    }
    Json(json!({ "ok": true, "grantReach": reach })).into_response()
}

/// A write that happened, answered the way the reference does: the new row, its state, then the reach when the write widened a grant. The
/// reach event is filed after the persisted write and never fails it.
async fn written_answer(state: &AppState, id: &str, source: &str, written: Written) -> Response {
    let Written { before, after, state: customization, agents } = written;
    let reach = profile_grant_reach(id, &GrantFields::from(&before), &GrantFields::from(&after), &agents);
    if let Some(reach) = &reach {
        state.store.profile_reach_event_file(id, &after.name, source, reach).await;
    }
    let mut row = row_json(&after, Some(customization));
    if let (Some(reach), Value::Object(members)) = (&reach, &mut row) {
        members.insert("grantReach".into(), serde_json::to_value(reach).unwrap_or(Value::Null));
    }
    Json(row).into_response()
}

pub async fn reset(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(refusal) = read_body(&headers, body).await {
        return *refusal;
    }
    match state.store.profile_reset_to_bundled(id.clone()).await {
        Ok(Some(written)) => written_answer(&state, &id, "reset", written).await,
        Ok(None) => no_bundled_version(),
        Err(e) => store_failed(&e),
    }
}

pub async fn update_diff(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    match state.store.profile_versions(id).await {
        Ok(Some(versions)) => Json(json!({ "changed": versions.update_diff() })).into_response(),
        Ok(None) => no_bundled_version(),
        Err(e) => store_failed(&e),
    }
}

pub async fn merge_preview(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    match state.store.profile_versions(id).await {
        Ok(Some(versions)) if versions.update_available() => Json(versions.merge_preview()).into_response(),
        Ok(Some(_)) => ApiError::new(ErrorKind::Conflict, "no update available").into_response(),
        Ok(None) => no_bundled_version(),
        Err(e) => store_failed(&e),
    }
}

/// `body.resolutions`: what is not an object picks nothing (indexing a string, an array or a number yields no choice in the reference).
fn resolutions_of(raw: &Value) -> Map<String, Value> {
    raw.get("resolutions").and_then(Value::as_object).cloned().unwrap_or_default()
}

pub async fn adopt(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let raw = match read_body(&headers, body).await {
        Ok(raw) => raw,
        Err(refusal) => return *refusal,
    };
    match state.store.profile_adopt_update(id.clone(), resolutions_of(&raw)).await {
        Ok(ProfileAdopt::Adopted(written)) => written_answer(&state, &id, "adopt", *written).await,
        Ok(ProfileAdopt::NotBundled) => no_bundled_version(),
        Ok(ProfileAdopt::NoUpdate) => ApiError::new(ErrorKind::Conflict, "no update available").into_response(),
        Ok(ProfileAdopt::Unresolved(fields)) => {
            (StatusCode::CONFLICT, Json(json!({ "error": "merge has conflicts; resolve and resubmit", "unresolved": fields })))
                .into_response()
        }
        Err(e) => store_failed(&e),
    }
}

#[cfg(test)]
mod tests;

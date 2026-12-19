//! `/api/connections` and `/api/connections/{id}`: list, create, edit and delete an api-key or bearer connection. TS: `gateway/server.ts` 2915 to 3050.
//!
//! None of these four is on the remote Tier-1 list, so a remote caller is refused by the wall whatever token it holds; the writes are `Tier::Human`.
//! The secret is encrypted before it reaches the store and never leaves it: every answer is the hand-built masked view of the non-secret columns.
//! A fault after the input was accepted answers a fixed 500. A refusal because of the key file (missing while secrets are stored,
//! unreadable, not creatable) answers 409 with a stable `code` and the error's own path-free text (primary 6ad95cfe); a SQLite fault logs its text
//! (it carries no bound value). The reference answers a create's fault with a 400 carrying that text, which
//! is the one deviation; an edit's fault is the same fixed 500 there.
//! The ssh, oauth2 and sonarqube connection routes are separate cards.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::connection::edit::{plan_edit, EditEnv, EditError, Fault};
use loom_contract::connection::new::{validate_new, NewInput};
use loom_contract::connection::view::{connection_view, connection_view_flagged};
use loom_contract::enums::ConnectionAuthScheme;
use loom_contract::error::ErrorKind;
use loom_contract::secret::Secret;
use loom_keys::{encrypt_secret, KeysError};
use loom_store::{ConnectionEditPlan, CreateOutcome, EventInput, NewConnection};
use serde_json::{json, Map, Value};

use crate::api::{object_body, typed_body};
use crate::error::{failed, invalid, secret_key_refusal, ApiError};
use crate::AppState;

const SAVE_FAILED: &str = "could not save the connection";

/// The answer to any fault after the input was accepted. Its text is fixed; the caller has logged the fault by a fixed line.
fn save_failed() -> Response {
    ApiError::fault_shown(SAVE_FAILED).into_response()
}

/// A key-file refusal answers 409 with its code; any other seal fault is the fixed 500, logged by the kind of error only (a key-file
/// error's own text is path-free, and the others name no path either).
fn seal_failed(error: &KeysError) -> Response {
    secret_key_refusal(error).unwrap_or_else(|| {
        tracing::error!(%error, "encrypting a connection secret failed");
        save_failed()
    })
}

pub(crate) fn key_path(state: &AppState) -> PathBuf {
    state.projects.dirs.home.join("secret.key")
}

/// The ports a saved plain-http host may not point back at: the daemon's own, and the remote-access proxy's when one is set.
async fn reserved_ports(state: &AppState) -> Vec<u16> {
    let mut ports = vec![state.config.validator_env.daemon_port];
    if let Ok((_, typed)) = state.store.platform_config_view().await {
        let resolved = loom_contract::config::resolve_config(None, Some(&typed), &state.config.layer);
        let proxy = resolved.remote_access.proxy_port.map(|n| n.0);
        if let Some(port) = proxy.filter(|p| p.fract() == 0.0 && (0.0..=65535.0).contains(p)) {
            ports.push(port as u16);
        }
    }
    ports
}

pub async fn list(State(state): State<AppState>) -> Response {
    let rows = match state.store.connections_list().await {
        Ok(rows) => rows,
        Err(e) => return failed(&e),
    };
    let auto: HashSet<String> = match state.store.connection_auto_provisioned_ids().await {
        Ok(ids) => ids.into_iter().collect(),
        Err(e) => return failed(&e),
    };
    let reserved = [state.config.validator_env.daemon_port];
    Json(rows.iter().map(|row| connection_view_flagged(row, &reserved, auto.contains(&row.id))).collect::<Vec<_>>()).into_response()
}

fn text<'a>(input: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    input.get(key).and_then(Value::as_str)
}

/// `projectId`, when given, must name an existing project.
async fn scope_of(state: &AppState, input: &Map<String, Value>) -> Result<Option<String>, Box<Response>> {
    let refusal = || Box::new(invalid("projectId, when given, must be an existing project's id"));
    match input.get("projectId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) => match state.store.project_get(id.clone()).await {
            Ok(Some(_)) => Ok(Some(id.clone())),
            Ok(None) => Err(refusal()),
            Err(e) => Err(Box::new(failed(&e))),
        },
        Some(_) => Err(refusal()),
    }
}

pub async fn create(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let input = match object_body(&headers, body).await {
        Ok(input) => input,
        Err(reply) => return *reply,
    };
    let (Some(name), Some(host), Some(secret)) = (text(&input, "name"), text(&input, "host"), text(&input, "secret")) else {
        return invalid("name, host, and secret must be strings");
    };
    let scheme = match text(&input, "authScheme") {
        Some("api-key") => ConnectionAuthScheme::ApiKey,
        Some("bearer") => ConnectionAuthScheme::Bearer,
        _ => return invalid("authScheme must be 'api-key' or 'bearer'"),
    };
    let project_id = match scope_of(&state, &input).await {
        Ok(id) => id,
        Err(reply) => return *reply,
    };
    let reserved = reserved_ports(&state).await;
    let new = NewInput {
        name,
        host,
        auth_scheme: &scheme,
        secret,
        allow_plain_http: input.get("allowPlainHttp"),
        api_key_header: input.get("apiKeyHeader"),
    };
    let fields = match validate_new(&new, &reserved) {
        Ok(fields) => fields,
        Err(message) => return invalid(message),
    };
    let (plain, path) = (fields.secret.as_str().to_owned(), key_path(&state));
    let mut row = NewConnection::new(&fields.name, &fields.host, scheme, "");
    row.project_id = project_id;
    row.allow_plain_http = fields.allow_plain_http;
    row.api_key_header = fields.api_key_header;
    match state.store.connection_create_sealed(row, move |sealed| encrypt_secret(&plain, sealed, &path).map(Secret::from)).await {
        Ok(CreateOutcome::Created(created)) => {
            (StatusCode::CREATED, Json(connection_view(&created, &[state.config.validator_env.daemon_port]))).into_response()
        }
        Ok(CreateOutcome::NameTaken) => ApiError::new(ErrorKind::Conflict, "a connection with that name already exists").into_response(),
        Ok(CreateOutcome::SealFailed(error)) => seal_failed(&error),
        Err(e) => {
            tracing::error!(error = %e, "saving a connection failed");
            save_failed()
        }
    }
}

pub async fn delete(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(reply) = object_body(&headers, body).await {
        return *reply;
    }
    match state.store.connection_delete(id).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => failed(&e),
    }
}

/// `Object.keys(req.body ?? {})` as the reference's edit reads it: an array or a non-empty string has the own key "0", which no edit may name.
fn keyed_members(value: Option<Value>) -> Map<String, Value> {
    match value {
        Some(Value::Object(members)) => members,
        Some(Value::Array(items)) => items.into_iter().next().map(|first| Map::from_iter([("0".to_owned(), first)])).unwrap_or_default(),
        Some(Value::String(text)) if !text.is_empty() => Map::from_iter([("0".to_owned(), Value::Null)]),
        _ => Map::new(),
    }
}

pub async fn edit(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let patch = match typed_body(&headers, body).await {
        Ok((body, _)) => keyed_members(body),
        Err(reply) => return *reply,
    };
    let reserved = reserved_ports(&state).await;
    let path = key_path(&state);
    let target = id.clone();
    let seal_error = Arc::new(Mutex::new(None::<KeysError>));
    let stash = seal_error.clone();
    let edited = state
        .store
        .connection_edit(id.clone(), move |row, reads| {
            let name_owner = |name: &str| {
                (reads.name_owner)(name).map_err(|e| {
                    tracing::error!(error = %e, "reading a connection name failed");
                    Fault
                })
            };
            let codex_users = |connection_id: &str| {
                (reads.codex_users)(connection_id).map_err(|e| {
                    tracing::error!(error = %e, "reading the codex bindings of a connection failed");
                    Fault
                })
            };
            let encrypt = |plain: &str| {
                encrypt_secret(plain, reads.sealed, &path).map(Into::into).map_err(|error| {
                    *stash.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(error);
                    Fault
                })
            };
            let env = EditEnv { reserved_ports: &reserved, name_owner: &name_owner, codex_users: &codex_users, encrypt: &encrypt };
            let edit = plan_edit(row, &patch, &env)?;
            let event =
                edit.audit_detail(&target).map(|detail| EventInput { kind: "connection_updated".into(), detail, ..Default::default() });
            Ok::<_, EditError>(ConnectionEditPlan { patch: edit.patch, event })
        })
        .await;
    match edited {
        Ok(Ok(row)) => {
            let auto = match state.store.connection_auto_provisioned_ids().await {
                Ok(ids) => ids.contains(&id),
                Err(e) => return failed(&e),
            };
            Json(connection_view_flagged(&row, &[state.config.validator_env.daemon_port], auto)).into_response()
        }
        Ok(Err(EditError::Input(refusal))) => ApiError::new(refusal.kind, refusal.message).into_response(),
        Ok(Err(EditError::Fault)) => match seal_error.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take() {
            Some(error) => seal_failed(&error),
            None => save_failed(),
        },
        Err(e) => {
            tracing::error!(error = %e, "saving a connection failed");
            save_failed()
        }
    }
}

#[cfg(test)]
mod tests;

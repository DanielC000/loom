//! `GET /api/secret-key` and `POST /api/secret-key/fresh`: Settings -> Secret key. TS: `gateway/server.ts` 2969 to 2975 over `keys/secretKeyStatus.ts`.
//!
//! HUMAN-ONLY loopback REST: neither route is on the remote Tier-1 list (so a remote caller is refused by the wall whatever token it holds), the
//! POST is `Tier::Human`, and no MCP router registers either. The status names the key file only as `<LOOM_HOME>/secret.key` and carries no
//! ciphertext; the GET also raises or clears the missing-key episode (idempotent bookkeeping in `app_meta`). Each runs as ONE store job, so
//! the key file read and the meta writes cannot interleave with another observer's. @decision 6ad95cfe
//!
//! A store fault answers Fastify's default 500 body, as in the reference, where nothing in these handlers catches.

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_keys::{read_status, start_fresh_key, FreshOutcome};
use serde_json::{json, Value};

use crate::api::typed_body;
use crate::connection_routes::key_path;
use crate::error::unhandled;
use crate::AppState;

#[cfg(test)]
mod tests;

const CONFIRM_MISMATCH: &str = "CONFIRM_MISMATCH";

fn faulted(what: &str, fault: &str) -> Response {
    tracing::error!("[secret-key] {what} failed: {fault}");
    unhandled(None, fault)
}

pub async fn status(State(state): State<AppState>) -> Response {
    let (path, now) = (key_path(&state), loom_store::iso_now());
    match state.store.secret_key_job(move |s| read_status(s, &path, &now)).await {
        Ok(Ok(status)) => Json(status).into_response(),
        Ok(Err(fault)) => faulted("the status read", &fault.to_string()),
        Err(error) => faulted("the status read", &error.to_string()),
    }
}

pub async fn fresh(State(state): State<AppState>, headers: axum::http::HeaderMap, body: axum::body::Body) -> Response {
    let body = match typed_body(&headers, body).await {
        Ok((body, _)) => body,
        Err(reply) => return *reply,
    };
    let confirm = body.as_ref().and_then(|v| v.get("confirm")).and_then(Value::as_str).map(str::to_owned);
    let (path, now) = (key_path(&state), loom_store::iso_now());
    match state.store.secret_key_job(move |s| start_fresh_key(s, confirm.as_deref(), &path, &now)).await {
        Ok(Ok(FreshOutcome::Started(status))) => Json(status).into_response(),
        Ok(Ok(FreshOutcome::Refused(refusal))) => {
            let status = if refusal.code == CONFIRM_MISMATCH { StatusCode::BAD_REQUEST } else { StatusCode::CONFLICT };
            (status, Json(json!({ "error": refusal.error, "code": refusal.code }))).into_response()
        }
        Ok(Err(fault)) => faulted("starting a fresh key", &fault.to_string()),
        Err(error) => faulted("starting a fresh key", &error.to_string()),
    }
}

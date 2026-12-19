//! The pause switch and the orchestration status. TS: `gateway/server.ts` 1148-1162 (the routes) and 978 (the fleet `status` frame).
//!
//! `pause`, `resume` and `kill` are `Tier::Human`, which is the reference's uniform loopback-secret guard on every `/api/*` write (server.ts 837-912; none
//! of the routes carries a guard of its own) and keeps them off the remote tier, where only the status read is allowed.

use std::sync::{Arc, Weak};

use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use serde_json::{json, Value};

use crate::api::object_body;
use crate::error::{unhandled, ApiError};
use crate::fleet::FleetHub;
use crate::pause_latch::{PauseLatch, GLOBAL_SCOPE};
use crate::AppState;

/// The latch and the one boot-time fact the status reports beside it. `scheduler_enabled` is whether the schedule runner STARTED, fixed at boot
/// (index.ts:1244: the reported value and the ticker's gate are the same const), so it stays false until boot-order row 20 starts a runner.
#[derive(Clone)]
pub struct OrchestrationContext {
    pub pause: Arc<PauseLatch>,
    pub scheduler_enabled: bool,
}

fn status_payload(latch: &PauseLatch, scheduler_enabled: bool) -> Value {
    json!({ "pausedScopes": latch.paused_scopes(), "schedulerEnabled": scheduler_enabled })
}

impl OrchestrationContext {
    fn status(&self) -> Value {
        status_payload(&self.pause, self.scheduler_enabled)
    }

    /// Makes every pause and resume broadcast a `status` frame to the fleet sockets (server.ts 977-979), the same payload the status route answers.
    pub fn broadcast_changes_to(&self, hub: FleetHub) {
        let (latch, scheduler_enabled): (Weak<PauseLatch>, bool) = (Arc::downgrade(&self.pause), self.scheduler_enabled);
        self.pause.set_on_change(move || {
            if let Some(latch) = latch.upgrade() {
                let mut frame = status_payload(&latch, scheduler_enabled);
                frame["t"] = json!("status");
                hub.broadcast(&frame);
            }
        });
    }
}

/// `scope ?? "global"` of the body: absent or null is the global scope. The reference would also latch a number or an object as a scope no manager id
/// can ever match, a stuck entry in the status; this answers 400 instead.
fn scope_of(members: &serde_json::Map<String, Value>) -> Result<String, ApiError> {
    match members.get("scope") {
        None | Some(Value::Null) => Ok(GLOBAL_SCOPE.to_owned()),
        Some(Value::String(scope)) => Ok(scope.clone()),
        Some(_) => Err(ApiError::new(ErrorKind::Invalid, "scope must be a string")),
    }
}

async fn scope_from(headers: &HeaderMap, body: axum::body::Body) -> Result<String, Box<Response>> {
    let members = object_body(headers, body).await?;
    scope_of(&members).map_err(|refusal| Box::new(refusal.into_response()))
}

pub async fn pause(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let scope = match scope_from(&headers, body).await {
        Ok(scope) => scope,
        Err(refusal) => return *refusal,
    };
    state.orchestration.pause.pause(&scope);
    Json(json!({ "ok": true, "pausedScopes": state.orchestration.pause.paused_scopes() })).into_response()
}

pub async fn resume(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let scope = match scope_from(&headers, body).await {
        Ok(scope) => scope,
        Err(refusal) => return *refusal,
    };
    state.orchestration.pause.resume(&scope);
    Json(json!({ "ok": true, "pausedScopes": state.orchestration.pause.paused_scopes() })).into_response()
}

/// `POST /api/orchestration/kill`. TS: `gateway/server.ts` 1161 and `killAllWorkers`. The body is never read, but a body the reference's parser refuses
/// is refused here too, before anything is paused or stopped. The global pause is latched before the stop of any worker, so no exit of a stopped
/// worker can drain a cap queue into a new spawn mid-kill (@decision 289f2607). The same latch bumps the kill epoch, so a start decided before the kill is
/// refused at its claim (@decision 2f667dc3).
pub async fn kill(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    if let Err(refusal) = object_body(&headers, body).await {
        return *refusal;
    }
    state.orchestration.pause.kill();
    match state.sessions.kill_all_workers().await {
        // `unverified` is additive: present only when the kill left a held session alone because it could not tell whether it was a worker.
        Ok(outcome) if outcome.unverified.is_empty() => Json(json!({ "stopped": outcome.stopped })).into_response(),
        Ok(outcome) => Json(json!({ "stopped": outcome.stopped, "unverified": outcome.unverified })).into_response(),
        Err(message) => unhandled(None, &message),
    }
}

pub async fn status(State(state): State<AppState>) -> Response {
    Json(state.orchestration.status()).into_response()
}

#[cfg(test)]
mod tests;

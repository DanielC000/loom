//! `GET /api/platform/home` and `GET /api/setup/home`: how the web finds the two reserved homes, which the project picker hides. TS: `gateway/server.ts`
//! 4625 to 4696. Both are `Tier::Public` reads. The store reads each page in one job, so the lead repair and the lists agree.

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use loom_contract::session::Session;
use loom_store::{HomePage, SetupFacts};
use serde_json::{json, Value};

use crate::config_routes::project_response;
use crate::error::{failed, ApiError};
use crate::AppState;

fn live_session(s: &Session) -> Value {
    json!({
        "id": s.id, "agentId": s.agent_id, "role": s.role, "processState": s.process_state,
        "busy": s.busy, "createdAt": s.created_at, "lastActivity": s.last_activity,
    })
}

/// The members every home answer starts with, in the reference's order.
fn page_members(page: &HomePage) -> Result<serde_json::Map<String, Value>, ApiError> {
    let fault = |e: serde_json::Error| ApiError::new(ErrorKind::Fault, e.to_string());
    let mut members = serde_json::Map::new();
    members.insert("project".into(), project_response(&page.project, None).map_err(fault)?);
    members.insert("agents".into(), serde_json::to_value(&page.agents).map_err(fault)?);
    members.insert("liveSessions".into(), Value::Array(page.live_sessions.iter().map(live_session).collect()));
    Ok(members)
}

pub async fn platform(State(state): State<AppState>) -> Response {
    match state.store.platform_home_page().await {
        Ok(None) => Json(json!({ "project": null, "agents": [], "liveSessions": [] })).into_response(),
        Ok(Some(page)) => match page_members(&page) {
            Ok(members) => Json(Value::Object(members)).into_response(),
            Err(e) => e.into_response(),
        },
        Err(e) => failed(&e),
    }
}

fn resolved_lead(facts: &SetupFacts) -> Value {
    match &facts.lead {
        Some(lead) => json!({ "agentId": lead.id, "role": if facts.lead_sanctioned { "platform" } else { "setup" } }),
        None => json!({ "agentId": null, "role": null }),
    }
}

pub async fn setup(State(state): State<AppState>) -> Response {
    let page = match state.store.setup_home_page(state.skills.dev).await {
        Ok(Some(page)) => page,
        Ok(None) => return ApiError::not_found("no reserved setup home").into_response(),
        Err(e) => return failed(&e),
    };
    let (Some(facts), Ok(mut members)) = (&page.setup, page_members(&page)) else {
        return ApiError::new(ErrorKind::Fault, "the setup home page was incomplete").into_response();
    };
    members.insert("resolvedLead".into(), resolved_lead(facts));
    members.insert("seededAgentIds".into(), json!({ "workspaceAuditor": facts.workspace_auditor_id, "companion": facts.companion_id }));
    Json(Value::Object(members)).into_response()
}

#[cfg(test)]
mod tests;

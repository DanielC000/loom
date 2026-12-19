//! The reads of a session's pending wakes and of the orchestration event log. TS: `gateway/server.ts` 7226-7227 and 1439-1450.
//!
//! Both are `Tier::Public` reads that emit no event. Neither has an MCP twin here: the agent-facing reads bring their own.

use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use loom_contract::event_kinds::ORCHESTRATION_EVENT_KINDS;
use serde_json::Value;

use crate::error::ApiError;
use crate::AppState;

/// The ceiling of a cross-session `kinds` read: newest first, sized for rare detector-fired kinds (decision 43084723), never a paging value.
const KINDS_READ_LIMIT: i64 = 500;

/// A session's pending wakes, soonest first. An unknown session has none, so it answers `[]`, never a 404.
pub async fn wakes(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let rows = match state.store.wake_list_for_session(id).await {
        Ok(rows) => rows,
        Err(e) => return ApiError::from_error(&e).into_response(),
    };
    match rows.iter().map(loom_store::WakeRow::to_wire).collect::<Result<Vec<_>, _>>() {
        Ok(wire) => Json(Value::Array(wire)).into_response(),
        Err(e) => ApiError::new(ErrorKind::Fault, e.to_string()).into_response(),
    }
}

/// What the query asks for: `kinds` wins over `managerId`, and a request with neither (or with blanks only) reads nothing.
#[derive(Debug, PartialEq, Eq)]
enum Read {
    Nothing,
    Kinds(Vec<String>),
    Manager(String),
    UnknownKind,
}

fn param<'a>(query: &'a [(String, String)], name: &str) -> Option<&'a str> {
    query.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str()).filter(|value| !value.is_empty())
}

fn read_of(query: &[(String, String)]) -> Read {
    if let Some(kinds) = param(query, "kinds") {
        let requested: Vec<String> = kinds.split(',').map(str::trim).filter(|kind| !kind.is_empty()).map(str::to_owned).collect();
        if requested.iter().any(|kind| !ORCHESTRATION_EVENT_KINDS.contains(&kind.as_str())) {
            return Read::UnknownKind;
        }
        return if requested.is_empty() { Read::Nothing } else { Read::Kinds(requested) };
    }
    param(query, "managerId").map_or(Read::Nothing, |id| Read::Manager(id.to_owned()))
}

pub async fn events(State(state): State<AppState>, Query(query): Query<Vec<(String, String)>>) -> Response {
    let read = match read_of(&query) {
        Read::Nothing => return Json(Value::Array(Vec::new())).into_response(),
        Read::UnknownKind => return ApiError::new(ErrorKind::Invalid, "unknown event kind in 'kinds'").into_response(),
        Read::Kinds(kinds) => state.store.events_recent_by_kinds(kinds, KINDS_READ_LIMIT).await,
        Read::Manager(id) => state.store.events_for_manager(id).await,
    };
    match read {
        Ok(events) => Json(events).into_response(),
        Err(e) => ApiError::from_error(&e).into_response(),
    }
}

#[cfg(test)]
mod tests;

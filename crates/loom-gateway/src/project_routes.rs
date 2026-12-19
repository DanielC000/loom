//! The project routes that list, archive, restore and remove: `GET /api/projects`, `GET /api/projects/archived`,
//! `DELETE /api/projects/{id}` (archive), `POST .../restore`, `DELETE .../permanent`, `GET .../purge-preview`, `POST .../purge`.
//! TS: `gateway/server.ts` 4609, 5789 to 6083. The two lists and the preview are `Tier::Public` (a loopback read needs no secret, as in the reference); every write is `Tier::Human`
//! and have no MCP twin: an agent can never archive or delete a project.
//!
//! A permanent delete and a purge take a snapshot of the database first (no snapshot, no delete), then check again and write in
//! one store call (`Store::project_act`), so a restore, a session start or a rename that lands during the snapshot refuses the
//! delete with a 409 and keeps the snapshot. After the rows go, the project's archives and work directory are removed.

use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use loom_contract::project::Project;
use loom_store::{Acted, Confirm, Guard, HomeJobError, ProjectAction, Refusal};
use serde_json::{json, Value};

use crate::api::{object_body, request_body};
use crate::config_routes::project_response;
use crate::error::ApiError;
use crate::project_dirs::{measure_work_dir, remove_project_dir, Removal};
use crate::AppState;

type Reply = Result<Response, ApiError>;

fn project_json(project: &Project) -> Result<Value, ApiError> {
    project_response(project, None).map_err(|e| ApiError::new(ErrorKind::Fault, e.to_string()))
}

fn projects_json(projects: &[Project]) -> Reply {
    Ok(Json(projects.iter().map(project_json).collect::<Result<Vec<_>, _>>()?).into_response())
}

pub async fn list(State(state): State<AppState>) -> Reply {
    projects_json(&state.store.projects_list().await.map_err(|e| ApiError::from_error(&e))?)
}

pub async fn archived(State(state): State<AppState>) -> Reply {
    projects_json(&state.store.projects_list_archived().await.map_err(|e| ApiError::from_error(&e))?)
}

fn verb(action: ProjectAction) -> &'static str {
    match action {
        ProjectAction::Archive => "archive",
        ProjectAction::Delete => "delete",
        ProjectAction::Purge => "purge",
    }
}

/// The answer a refusal gets, with the exact text the web shows.
fn refusal_error(action: ProjectAction, refusal: &Refusal) -> ApiError {
    let verb = verb(action);
    let (kind, text) = match refusal {
        Refusal::NotFound => (ErrorKind::NotFound, "project not found".to_owned()),
        Refusal::Reserved => (ErrorKind::Invalid, format!("cannot {verb} a reserved/system project (your platform home board)")),
        Refusal::NotArchived => (ErrorKind::Invalid, "only an ARCHIVED project can be purged — archive it first".to_owned()),
        Refusal::Live(n) => {
            (ErrorKind::Invalid, format!("cannot {verb} a project with live sessions — stop the fleet first ({n} still live)"))
        }
        Refusal::GateBusy => (
            ErrorKind::Invalid,
            format!("cannot {verb} a project with a gate still running or queued for it — wait for it to settle first"),
        ),
        Refusal::NameMismatch => (ErrorKind::Invalid, "confirmName must equal the project name exactly".to_owned()),
    };
    ApiError::new(kind, text)
}

fn guard(state: &AppState, id: &str, action: ProjectAction, confirm: Confirm) -> Guard {
    Guard { action, gate_busy: action != ProjectAction::Archive && state.projects.gates.busy(id), confirm }
}

/// The refusal the action would meet now, or the project's name. Writes nothing.
async fn precheck(state: &AppState, id: &str, action: ProjectAction, confirm: Confirm) -> Result<String, ApiError> {
    let checked =
        state.store.project_guard(id.to_owned(), guard(state, id, action, confirm)).await.map_err(|e| ApiError::from_error(&e))?;
    checked.map(|p| p.name).map_err(|r| refusal_error(action, &r))
}

pub async fn archive(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: axum::http::HeaderMap,
    body: axum::body::Body,
) -> Reply {
    if let Err(refusal) = object_body(&headers, body).await {
        return Ok(*refusal);
    }
    let action = ProjectAction::Archive;
    match state.store.project_act(id.clone(), guard(&state, &id, action, Confirm::NotAsked)).await.map_err(|e| ApiError::from_error(&e))? {
        Acted::Refused(r) => Err(refusal_error(action, &r)),
        Acted::Deleted(_) => Err(ApiError::new(ErrorKind::Fault, "an archive answered as a delete")),
        Acted::Archived => {
            let usage = measure_work_dir(&state.projects.dirs, &id).await;
            Ok(Json(json!({ "ok": true, "workDir": { "bytes": usage.bytes, "truncated": usage.truncated } })).into_response())
        }
    }
}

pub async fn restore(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: axum::http::HeaderMap,
    body: axum::body::Body,
) -> Reply {
    if let Err(refusal) = object_body(&headers, body).await {
        return Ok(*refusal);
    }
    state
        .store
        .project_get(id.clone())
        .await
        .map_err(|e| ApiError::from_error(&e))?
        .ok_or_else(|| ApiError::not_found("project not found"))?;
    state.store.project_restore(id.clone()).await.map_err(|e| ApiError::from_error(&e))?;
    let restored = state.store.project_get(id).await.map_err(|e| ApiError::from_error(&e))?;
    project_json(&restored.ok_or_else(|| ApiError::new(ErrorKind::Fault, "the project vanished while it was restored"))?)
        .map(|v| Json(v).into_response())
}

/// What a finished delete leaves for the caller.
struct Removed {
    backup: String,
    sessions: usize,
}

/// The one irreversible-delete sequence behind both routes: the snapshot, then the second check and the delete in one call,
/// then the notifications and the two directory removals.
async fn backed_up_delete(state: &AppState, id: &str, action: ProjectAction, confirm: Confirm) -> Result<Removed, ApiError> {
    let dirs = &state.projects.dirs;
    let backup = match loom_store::take_pre_purge_backup(state.home.clone(), dirs.db.clone(), dirs.pre_purge.clone()).await {
        Ok(Some(backup)) => backup,
        Ok(None) | Err(HomeJobError::Panicked | HomeJobError::Cancelled) => {
            return Err(ApiError::fault_shown("could not take the pre-delete database backup — nothing was deleted"));
        }
        Err(HomeJobError::Refused(refused)) => {
            return Err(ApiError::fault_shown(format!("the pre-delete database backup was refused: {refused} — nothing was deleted")));
        }
    };
    let backup = backup.to_string_lossy().into_owned();
    let acted = state.store.project_act(id.to_owned(), guard(state, id, action, confirm)).await.map_err(|e| ApiError::from_error(&e))?;
    let deleted = match acted {
        Acted::Refused(r) => {
            let changed = refusal_error(action, &r).message().to_owned();
            return Err(ApiError::new(ErrorKind::Conflict, format!("{changed} (the project changed while the backup was being taken — nothing was deleted; the backup was kept at {backup})")));
        }
        Acted::Archived => return Err(ApiError::new(ErrorKind::Fault, "a delete answered as an archive")),
        Acted::Deleted(deleted) => deleted,
    };
    for session in &deleted.session_ids {
        state.fleet.broadcast(&json!({ "t": "session:remove", "id": session }));
    }
    if deleted.questions_changed {
        state.fleet.broadcast(&json!({ "t": "questions" }));
    }
    for (root, what) in [(&dirs.archives, "archives"), (&dirs.work, "work")] {
        match remove_project_dir(root, id).await {
            Removal::Removed => {}
            other => tracing::warn!(project = id, what, outcome = ?other, "the project directory was left on disk"),
        }
    }
    Ok(Removed { backup, sessions: deleted.session_ids.len() })
}

pub async fn permanent(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: axum::http::HeaderMap,
    body: axum::body::Body,
) -> Reply {
    if let Err(refusal) = object_body(&headers, body).await {
        return Ok(*refusal);
    }
    let action = ProjectAction::Delete;
    precheck(&state, &id, action, Confirm::NotAsked).await?;
    let done = backed_up_delete(&state, &id, action, Confirm::NotAsked).await?;
    Ok(Json(json!({ "ok": true, "backup": done.backup, "deleted": { "project": id, "agents": true, "sessions": done.sessions } }))
        .into_response())
}

fn items(rows: Vec<(&'static str, i64)>) -> Value {
    Value::Array(rows.into_iter().map(|(kind, count)| json!({ "kind": kind, "count": count })).collect())
}

pub async fn purge_preview(State(state): State<AppState>, Path(id): Path<String>) -> Reply {
    let name = precheck(&state, &id, ProjectAction::Purge, Confirm::NotAsked).await?;
    let rows = state.store.project_purge_preview(id.clone()).await.map_err(|e| ApiError::from_error(&e))?;
    let dir = state.projects.dirs.pre_purge.to_string_lossy().into_owned();
    Ok(Json(json!({ "project": { "id": id, "name": name }, "items": items(rows), "backupDir": dir })).into_response())
}

pub async fn purge(State(state): State<AppState>, Path(id): Path<String>, headers: axum::http::HeaderMap, body: axum::body::Body) -> Reply {
    let given = match request_body(&headers, body).await {
        Ok((body, _)) => body.into_value(),
        Err(reply) => return Ok(*reply),
    };
    let typed = given.as_ref().and_then(|b| b.get("confirmName")).and_then(Value::as_str).map(str::to_owned);
    let action = ProjectAction::Purge;
    let confirm = || Confirm::Name(typed.clone());
    precheck(&state, &id, action, confirm()).await?;
    let rows = state.store.project_purge_preview(id.clone()).await.map_err(|e| ApiError::from_error(&e))?;
    let done = backed_up_delete(&state, &id, action, confirm()).await?;
    Ok(Json(json!({ "ok": true, "backup": done.backup, "removed": { "project": id, "sessions": done.sessions, "items": items(rows) } }))
        .into_response())
}

#[cfg(test)]
mod tests;

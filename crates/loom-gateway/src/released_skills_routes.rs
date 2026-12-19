//! The three released-skill routes of a project: `GET /api/projects/{id}/skills/released`, `GET .../skills/{name}/released-diff` and
//! `POST .../skills/{name}/readopt` (TS `gateway/server.ts` 4942 to 4986, decision 8b38b920). They read and write the project's own shared
//! doctrine directory (`<repoPath>/.claude/skills`), the one a manager session's spawn injects into.
//!
//! The two reads are `Tier::Public` (a loopback read needs no secret) and the readopt, which overwrites files in the user's repository, is
//! `Tier::Human`; none has an MCP twin and none is reachable remotely. The git-tracked answer comes from the injector's `TrackedCheck`, which
//! is fail-closed until the canonical git call replaces it (P8-6): a copy inside a repository reads `unknown` and its readopt is a 409.

use std::path::PathBuf;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use loom_contract::number::JsNumber;
use loom_contract::project::Project;
use loom_skills::inject::{ReAdoptCode, ReleasedDiffSummary, ReleasedSkill, Tracked};
use loom_skills::text::is_valid_skill_name;
use serde_json::{json, Value};

use crate::api::object_body;
use crate::error::ApiError;
use crate::AppState;

type Reply = Result<Response, ApiError>;

const NO_DIR: &str = "this project has no shared doctrine dir";

/// Runs one injector call on the blocking pool. Not through `skills_routes::on_pool`: every injector method takes the store lock for its own
/// whole call, and that lock is not reentrant, so wrapping one in `on_pool` would deadlock on itself.
async fn blocking<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(job).await.map_err(|e| {
        tracing::error!(error = %e, "a released-skill task failed");
        ApiError::new(ErrorKind::Fault, "internal error")
    })
}

async fn project_of(state: &AppState, id: String) -> Result<Project, ApiError> {
    state.store.project_get(id).await.map_err(|e| ApiError::from_error(&e))?.ok_or_else(|| ApiError::not_found("project not found"))
}

fn valid_name(name: &str) -> Result<(), ApiError> {
    if is_valid_skill_name(name) {
        Ok(())
    } else {
        Err(ApiError::new(ErrorKind::Invalid, "invalid skill name"))
    }
}

fn tracked_text(tracked: Tracked) -> &'static str {
    match tracked {
        Tracked::Tracked => "tracked",
        Tracked::Untracked => "untracked",
        Tracked::Unknown => "unknown",
    }
}

fn row(r: &ReleasedSkill) -> Value {
    json!({ "name": r.name, "reason": r.reason.as_str(), "firstSeenAt": JsNumber(r.first_seen_at), "tracked": tracked_text(r.tracked) })
}

fn summary(d: &ReleasedDiffSummary) -> Value {
    json!({
        "name": d.name,
        "reason": d.reason.as_str(),
        "firstSeenAt": JsNumber(d.first_seen_at),
        "currentFingerprint": d.current_fingerprint,
        "tracked": tracked_text(d.tracked),
        "files": d.files.iter().map(|f| json!({ "path": f.path, "differs": f.differs })).collect::<Vec<_>>(),
    })
}

pub async fn list(State(state): State<AppState>, Path(id): Path<String>) -> Reply {
    let project = project_of(&state, id).await?;
    if project.repo_path.is_empty() {
        return Ok(Json(json!({ "released": [] })).into_response());
    }
    let (injector, cwd) = (state.skills.injector.clone(), PathBuf::from(project.repo_path));
    let rows = blocking(move || injector.released_skills_at(&cwd)).await?;
    Ok(Json(json!({ "released": rows.iter().map(row).collect::<Vec<_>>() })).into_response())
}

pub async fn diff(
    State(state): State<AppState>,
    Path((id, name)): Path<(String, String)>,
    Query(query): Query<Vec<(String, String)>>,
) -> Reply {
    let project = project_of(&state, id).await?;
    valid_name(&name)?;
    if project.repo_path.is_empty() {
        return Err(ApiError::not_found(NO_DIR));
    }
    let (injector, cwd) = (state.skills.injector.clone(), PathBuf::from(project.repo_path));
    let mut paths = query.into_iter().filter(|(k, _)| k == "path").map(|(_, v)| v);
    // A repeated `path` is an array to the reference, not a string, so it falls through to the summary.
    if let (Some(rel), None) = (paths.next(), paths.next()) {
        if !rel.is_empty() {
            let file = blocking(move || injector.released_skill_diff_file(&cwd, &name, &rel)).await?;
            let file = file.ok_or_else(|| ApiError::not_found("not a tracked file of this released skill"))?;
            return Ok(Json(json!({ "path": file.path, "onDisk": file.on_disk, "store": file.store })).into_response());
        }
    }
    let found = blocking(move || injector.released_skill_diff_summary(&cwd, &name)).await?;
    let found = found.ok_or_else(|| ApiError::not_found("this skill is not currently released at this project"))?;
    Ok(Json(summary(&found)).into_response())
}

pub async fn readopt(
    State(state): State<AppState>,
    Path((id, name)): Path<(String, String)>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Reply {
    let body = match object_body(&headers, body).await {
        Ok(members) => members,
        Err(refusal) => return Ok(*refusal),
    };
    let project = project_of(&state, id.clone()).await?;
    valid_name(&name)?;
    if project.repo_path.is_empty() {
        return Err(ApiError::not_found(NO_DIR));
    }
    let fingerprint = match body.get("fingerprint") {
        Some(Value::String(f)) if !f.is_empty() => f.clone(),
        _ => return Err(ApiError::new(ErrorKind::Invalid, "fingerprint required (re-open the diff to get one)")),
    };
    let stored = state.store.project_config_override(id).await.map_err(|e| ApiError::from_error(&e))?;
    let typed = stored.map(|read| read.typed).unwrap_or_default();
    let obsidian = loom_contract::config::obsidian_auto_start(Some(&typed), &state.config.layer);
    let (injector, cwd) = (state.skills.injector.clone(), PathBuf::from(project.repo_path));
    match blocking(move || injector.readopt_released_skill(&cwd, &name, &fingerprint, obsidian)).await? {
        Ok(()) => Ok(Json(json!({ "ok": true })).into_response()),
        Err(refusal) => Err(match refusal.code {
            ReAdoptCode::NotReleased => ApiError::not_found(&refusal.message),
            ReAdoptCode::FingerprintMismatch | ReAdoptCode::Tracked | ReAdoptCode::TrackUnknown => {
                ApiError::new(ErrorKind::Conflict, refusal.message)
            }
            ReAdoptCode::CopyFailed => ApiError::fault_shown(refusal.message),
        }),
    }
}

#[cfg(test)]
mod tests;

//! `POST /api/setup/project-init`: a brand-new project directory under the workspace base, bound as a project. TS: `gateway/server.ts` 4721 to 4770,
//! decisions 3a5c5d4a, 87b1c8a1 and 097902b9. `Tier::Human`: it makes a directory and runs `git init` on the host.
//!
//! The order is the reference's: the body first, then the target and every validator and the pin pre-flight BEFORE anything is created, then the
//! directory, then the insert. The creating half runs as a task the client cannot cancel by hanging up, so a hang-up cannot strand a half-made
//! directory. A directory this request made is removed when the creating task panics or the store or a walk faults after it (the reference left
//! it: decision 3a5c5d4a's accepted residual), and never anything it did not make. An insert-time pin conflict LEAVES it: the conflict proves
//! another project now binds that path.

use std::path::Path;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use loom_contract::number::{js_string_at, js_trim, Infinities};
use loom_contract::project::Project;
use loom_setup_host::{bootstrap_project_dir, check_commit_identity, remove_created, resolve_project_init_target, Git, RealGit};
use loom_store::PinWrite;
use serde_json::{Map, Value};

use crate::api::object_body_with_infinities;
use crate::config_routes::project_response;
use crate::error::ApiError;
use crate::project_write_routes::{bad, conflict, finish, on_pool, paths_of, validate_create, walks_of, Halt};
use crate::AppState;

pub async fn init(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (members, infinities) = match object_body_with_infinities(&headers, body).await {
        Ok(read) => read,
        Err(reply) => return *reply,
    };
    match tokio::spawn(finish(init_project(state, members, infinities))).await {
        Ok(response) => response,
        Err(e) => {
            tracing::error!(error = %e, "project-init task failed");
            ApiError::new(ErrorKind::Fault, "internal error").into_response()
        }
    }
}

/// `b.dirName`: absent or null falls back to the slug. A value that is not text makes the reference throw (a 500); here it is the leaf refusal.
fn dir_name_of(b: &Map<String, Value>, infinities: &Infinities) -> Result<Option<String>, Halt> {
    match b.get("dirName") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(d)) => Ok(Some(d.clone())),
        Some(other) => Err(bad(format!(
            "invalid directory name \"{}\" — must be a single path segment (no separators, no \"..\", not absolute)",
            js_string_at(other, infinities, &mut vec!["dirName".to_owned()])
        ))),
    }
}

async fn rollback(base: &Path, dir: &Path) {
    let (base, dir) = (base.to_path_buf(), dir.to_path_buf());
    if on_pool(move || remove_created(&base, &dir)).await.is_err() {
        tracing::warn!("the directory of a refused project-init could not be removed (the blocking pool refused the job)");
    }
}

async fn init_project(state: AppState, b: Map<String, Value>, infinities: Infinities) -> Result<Response, Halt> {
    let name = match b.get("name") {
        Some(Value::String(n)) if !js_trim(n).is_empty() => n.clone(),
        _ => return Err(bad("name required")),
    };
    let is_git = match b.get("kind") {
        None | Some(Value::Null) => true,
        Some(Value::String(kind)) => kind == "git",
        Some(_) => false,
    };
    let dir_name = dir_name_of(&b, &infinities)?;
    let base = state.projects.dirs.workspaces.clone();
    let (resolve_base, resolve_name) = (base.clone(), name.clone());
    let target = on_pool(move || resolve_project_init_target(&resolve_base, &resolve_name, dir_name.as_deref())).await?.map_err(bad)?;
    let target_text = target.to_string_lossy().into_owned();
    let vault_path = if is_git { String::new() } else { target_text.clone() };
    let checked = validate_create(&state, &b, &target_text, &vault_path, !is_git, &infinities.under("config")).await?;
    let project = Project {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        repo_path: target_text,
        vault_path,
        config: checked.config,
        created_at: loom_store::iso_now(),
        archived_at: None,
        reserved: false,
        reference_repos: checked.reference_repos,
        no_gate_by_design: checked.no_gate_by_design,
        deny_globs: checked.deny_globs,
        repos: checked.repos,
        vault_only: !is_git,
    };
    let mut pinned = vec![project.repo_path.clone()];
    pinned.extend(paths_of(&project.repos));
    let probe = state.projects.probe.clone();
    let walks = walks_of(&probe, pinned.clone()).await?;
    if let Some(text) = state.store.project_pin_preflight(project.clone(), walks).await? {
        return Err(conflict(text));
    }
    let (make_base, make_target) = (base.clone(), target.clone());
    let made = on_pool(move || {
        let git = RealGit::new();
        bootstrap_project_dir(&make_base, &make_target, is_git.then_some(&git as &dyn Git))
    })
    .await;
    match made {
        Ok(Ok(_)) => {}
        Ok(Err(text)) => return Err(bad(text)),
        Err(halt) => {
            rollback(&base, &target).await;
            return Err(halt);
        }
    }
    let outcome = match walks_of(&probe, pinned).await {
        Ok(walks) => state.store.project_insert(project.clone(), walks).await.map_err(Halt::from),
        Err(halt) => Err(halt),
    };
    match outcome {
        Ok(PinWrite::Done) => {}
        Ok(PinWrite::PinConflict(text)) => return Err(conflict(text)),
        Err(halt) => {
            rollback(&base, &target).await;
            return Err(halt);
        }
    }
    let mut body = project_response(&project, None).map_err(|e| ApiError::new(ErrorKind::Fault, e.to_string()))?;
    if is_git {
        let advisory = on_pool(move || check_commit_identity(&RealGit::new(), &target)).await?;
        add_advisories(&mut body, advisory, None);
    }
    add_advisories(&mut body, None, checked.warning);
    Ok((StatusCode::CREATED, Json(body)).into_response())
}

/// The reference's reply order: the project, then `identityWarning`, then `warning`.
fn add_advisories(body: &mut Value, identity: Option<String>, warning: Option<String>) {
    if let Some(text) = identity {
        body["identityWarning"] = Value::String(text);
    }
    if let Some(text) = warning {
        body["warning"] = Value::String(text);
    }
}

#[cfg(test)]
mod tests;

//! `POST /api/projects` and `PATCH /api/projects/{id}` (TS `gateway/server.ts` 5718 to 5781 and 5800 to 5974). Both are `Tier::Human`:
//! a project's repo, vault and registry paths are a trust boundary, and no agent tool reaches them.
//!
//! Every filesystem and git walk runs here, on the blocking pool, through the `PathProbe` BEFORE the one store write, never inside the
//! store call. The store gets the pin walks it needs as `Walks`; a path with no walk counts there as a failed walk.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::config::host::expand_tilde;
use loom_contract::config::resolve_config;
use loom_contract::error::ErrorKind;
use loom_contract::number::{js_trim, Infinities};
use loom_contract::project::Project;
use loom_store::{PinWrite, ProjectPatch, Walks};
use serde_json::{json, Map, Value};

use crate::api::{object_body, object_body_with_infinities};
use crate::config_routes::project_response;
use crate::error::ApiError;
use crate::project_validate::create::{validate_project_create_input, CreateContext, CreateRaw, Validated};
use crate::project_validate::foreign::foreign_repo_context;
use crate::project_validate::lists::{validate_deny_globs, validate_reference_repos};
use crate::project_validate::probe::pin_walks;
use crate::project_validate::prompt_lint::{lint_stale_prompts, ProjectChange};
use crate::project_validate::rebind::{
    check_live_worktree_sessions, check_repo_rebind, LiveSession, OperationalDirs, RebindInput, Refusal,
};
use crate::project_validate::repos::{
    compose_repo_registry_change_note, diff_repo_registry, validate_repo_registry, RegistryContext, RegistryDiff,
};
use crate::project_validate::vault_path::{
    check_vault_only_on_update, check_vault_path_update, check_vault_repo_triple_containment, validate_vault_path, ForeignRepoContext,
    PairPatch, Triple,
};
use crate::project_validate::{Host, PathProbe, WINDOWS};
use crate::AppState;

/// A response that ends the request early: the answer is already chosen.
pub(crate) struct Halt(pub(crate) Box<Response>);

impl From<ApiError> for Halt {
    fn from(e: ApiError) -> Self {
        Halt(Box::new(e.into_response()))
    }
}

impl From<loom_store::StoreError> for Halt {
    fn from(e: loom_store::StoreError) -> Self {
        Halt(Box::new(ApiError::from_error(&e).into_response()))
    }
}

pub(crate) fn bad(text: impl Into<String>) -> Halt {
    ApiError::new(ErrorKind::Invalid, text).into()
}

pub(crate) fn conflict(text: impl Into<String>) -> Halt {
    ApiError::new(ErrorKind::Conflict, text).into()
}

/// A live-session refusal also names the sessions, which an `ApiError` cannot carry.
fn refused(r: Refusal) -> Halt {
    let mut body = json!({ "error": r.error });
    if let Some(live) = r.live_sessions {
        body["liveSessions"] = Value::Array(live.iter().map(LiveSession::to_json).collect());
    }
    Halt(Box::new((StatusCode::BAD_REQUEST, Json(body)).into_response()))
}

pub(crate) async fn on_pool<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> Result<T, Halt> {
    tokio::task::spawn_blocking(job).await.map_err(|e| {
        tracing::error!(error = %e, "a project validation task failed");
        Halt(Box::new(ApiError::new(ErrorKind::Fault, "internal error").into_response()))
    })
}

pub(crate) async fn finish(run: impl std::future::Future<Output = Result<Response, Halt>>) -> Response {
    run.await.unwrap_or_else(|Halt(response)| *response)
}

/// `b.<name>?.trim()` then `expandTilde`: `None` for an absent, null or blank value. A value that is not text makes `?.trim` throw in the
/// reference (a 500); here it is a 400.
fn optional_path(body: &Map<String, Value>, name: &str, home: &str) -> Result<Option<String>, Halt> {
    match body.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let trimmed = js_trim(s);
            Ok((!trimmed.is_empty()).then(|| expand_tilde(trimmed, home, WINDOWS)))
        }
        Some(_) => Err(bad(format!("{name} must be a string"))),
    }
}

pub(crate) fn js_falsy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => true,
        Some(Value::Bool(b)) => !b,
        Some(Value::String(s)) => s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() == Some(0.0),
        Some(_) => false,
    }
}

pub(crate) fn paths_of(repos: &[Value]) -> Vec<String> {
    repos.iter().filter_map(|r| r.get("path").and_then(Value::as_str).map(str::to_owned)).collect()
}

pub(crate) async fn foreign_for(state: &AppState, exclude: Option<&str>) -> Result<ForeignRepoContext, Halt> {
    let all = state.store.projects_list_live_then_archived().await?;
    let (_, typed) = state.store.platform_config_view().await?;
    let roots = resolve_config(None, Some(&typed), &state.config.layer).platform.shared_vault_roots;
    Ok(foreign_repo_context(&all, exclude, roots))
}

/// The pin walk of every non-blank path, as the store compares it with the pins it reads.
pub(crate) async fn walks_of(probe: &Arc<dyn PathProbe>, paths: Vec<String>) -> Result<Walks, Halt> {
    let probe = probe.clone();
    on_pool(move || pin_walks(probe.as_ref(), &paths)).await
}

pub(crate) fn host(state: &AppState) -> &str {
    &state.config.validator_env.home
}

pub async fn create(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (members, infinities) = match object_body_with_infinities(&headers, body).await {
        Ok(read) => read,
        Err(reply) => return *reply,
    };
    finish(create_project(state, members, infinities.under("config"))).await
}

/// `validateProjectCreateInput` for the body `b` and the paths the route resolved first: every refusal of the chain is a 400, before any side effect.
pub(crate) async fn validate_create(
    state: &AppState,
    b: &Map<String, Value>,
    repo_path: &str,
    vault_path: &str,
    pairing_is_intentional: bool,
    config_infinities: &Infinities,
) -> Result<Validated, Halt> {
    let foreign = foreign_for(state, None).await?;
    let (env, raw, home) = (state.config.validator_env.clone(), b.clone(), host(state).to_owned());
    let config_infinities = config_infinities.clone();
    let (probe, repo, vault) = (state.projects.probe.clone(), repo_path.to_owned(), vault_path.to_owned());
    on_pool(move || {
        let raw = CreateRaw {
            reference_repos: raw.get("referenceRepos"),
            no_gate_by_design: raw.get("noGateByDesign"),
            deny_globs: raw.get("denyGlobs"),
            repos: raw.get("repos"),
            config: raw.get("config"),
            config_infinities: Some(&config_infinities),
        };
        let ctx = CreateContext {
            repo_path: &repo,
            vault_path: &vault,
            pairing_is_intentional,
            host: Host { home: &home },
            env: &env,
            foreign: &foreign,
        };
        validate_project_create_input(&raw, &ctx, probe.as_ref())
    })
    .await?
    .map_err(bad)
}

async fn create_project(state: AppState, b: Map<String, Value>, config_infinities: Infinities) -> Result<Response, Halt> {
    let home = host(&state).to_owned();
    let repo_path = optional_path(&b, "repoPath", &home)?;
    let mut vault_path = optional_path(&b, "vaultPath", &home)?;
    if let Some(v) = &vault_path {
        vault_path = Some(validate_vault_path(v, Host { home: &home }).map_err(bad)?);
    }
    if js_falsy(b.get("name")) || (repo_path.is_none() && vault_path.is_none()) {
        return Err(bad("name required, plus at least one of repoPath or vaultPath"));
    }
    let Some(Value::String(name)) = b.get("name") else { return Err(bad("name must be a string")) };
    let probe = state.projects.probe.clone();
    let (final_repo, final_vault) = match (&repo_path, &vault_path) {
        (Some(repo), vault) => {
            let (p, repo) = (probe.clone(), repo.clone());
            if !on_pool(move || p.is_git_repo(&repo)).await? {
                return Err(bad(format!("repoPath is not an existing git repository: {}", repo_path.as_deref().unwrap_or_default())));
            }
            (repo_path.clone().unwrap_or_default(), vault.clone().unwrap_or_default())
        }
        (None, Some(vault)) => {
            let (p, v) = (probe.clone(), vault.clone());
            if !on_pool(move || p.is_dir(&v)).await? {
                return Err(bad(format!("vaultPath is not an existing directory: {vault}")));
            }
            (vault.clone(), vault.clone())
        }
        (None, None) => return Err(bad("name required, plus at least one of repoPath or vaultPath")),
    };
    let vault_only = repo_path.is_none();
    let project_id = uuid::Uuid::new_v4().to_string();
    let checked = validate_create(&state, &b, &final_repo, &final_vault, vault_only, &config_infinities).await?;
    let mut pinned = vec![final_repo.clone()];
    pinned.extend(paths_of(&checked.repos));
    let walks = walks_of(&probe, pinned).await?;
    let project = Project {
        id: project_id,
        name: name.clone(),
        repo_path: final_repo,
        vault_path: final_vault,
        config: checked.config,
        created_at: loom_store::iso_now(),
        archived_at: None,
        reserved: false,
        reference_repos: checked.reference_repos,
        no_gate_by_design: checked.no_gate_by_design,
        deny_globs: checked.deny_globs,
        repos: checked.repos,
        vault_only,
    };
    if let PinWrite::PinConflict(text) = state.store.project_insert(project.clone(), walks).await? {
        return Err(conflict(text));
    }
    let body = project_response(&project, checked.warning).map_err(|e| ApiError::new(ErrorKind::Fault, e.to_string()))?;
    Ok((StatusCode::CREATED, Json(body)).into_response())
}

pub async fn update(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let members = match object_body(&headers, body).await {
        Ok(members) => members,
        Err(reply) => return *reply,
    };
    finish(update_project(state, id, members)).await
}

/// A member that must be text when present; `what` is the refusal.
fn text_member<'a>(b: &'a Map<String, Value>, name: &str, what: &str, non_blank: bool) -> Result<Option<&'a str>, Halt> {
    match b.get(name) {
        None => Ok(None),
        Some(Value::String(s)) if !non_blank || !js_trim(s).is_empty() => Ok(Some(s)),
        Some(_) => Err(bad(what)),
    }
}

/// What a PATCH asks to change, after the field checks that need no walk.
struct Wanted {
    name: Option<String>,
    repo_path: Option<String>,
    vault_raw: Option<String>,
}

fn wanted(state: &AppState, b: &Map<String, Value>) -> Result<Wanted, Halt> {
    let name = text_member(b, "name", "name must be a non-empty string", true)?.map(|n| js_trim(n).to_owned());
    let vault_raw = text_member(b, "vaultPath", "vaultPath must be a string", false)?.map(str::to_owned);
    let repo = text_member(b, "repoPath", "repoPath must be a non-empty string", true)?;
    let repo_path = repo.map(|r| expand_tilde(js_trim(r), host(state), WINDOWS));
    Ok(Wanted { name, repo_path, vault_raw })
}

pub(crate) fn operational(state: &AppState) -> (String, String) {
    let dirs = &state.projects.dirs;
    (dirs.home.to_string_lossy().into_owned(), dirs.worktrees.to_string_lossy().into_owned())
}

async fn rebind_check(state: &AppState, p: &Project, repo_path: &str) -> Result<(), Halt> {
    if p.reserved {
        return Err(bad("cannot rebind the repoPath of a reserved/system project (your platform home board)"));
    }
    let managers: Vec<LiveSession> =
        state.store.session_live_managers_in_project(p.id.clone()).await?.iter().map(LiveSession::manager).collect();
    let worktrees: Vec<LiveSession> =
        state.store.session_live_worktrees_in_project(p.id.clone()).await?.iter().map(LiveSession::worktree).collect();
    let (project, repo, probe, (loom_home, worktrees_dir)) =
        (p.clone(), repo_path.to_owned(), state.projects.probe.clone(), operational(state));
    on_pool(move || {
        let input = RebindInput {
            project: Some(&project),
            human_authorized: true,
            live_managers: &managers,
            live_worktrees: &worktrees,
            dirs: OperationalDirs { loom_home: &loom_home, worktrees_dir: &worktrees_dir },
        };
        check_repo_rebind(probe.as_ref(), &repo, &input)
    })
    .await?
    .map_err(refused)
}

/// The registry a PATCH stores, and what it must tell the live sessions.
#[derive(Default)]
struct RegistryOutcome {
    value: Option<Vec<Value>>,
    warning: Option<String>,
    diff: Option<RegistryDiff>,
}

async fn registry_check(
    state: &AppState,
    p: &Project,
    b: &Map<String, Value>,
    w: &Wanted,
    vault: Option<&str>,
) -> Result<RegistryOutcome, Halt> {
    let home = host(state).to_owned();
    let effective_repo = w.repo_path.clone().unwrap_or_else(|| p.repo_path.clone());
    let effective_vault = vault.map_or_else(|| p.vault_path.clone(), str::to_owned);
    let stored_keys: std::collections::HashSet<String> =
        p.repos.iter().filter_map(|r| r.get("key").and_then(Value::as_str).map(str::to_owned)).collect();
    let probe = state.projects.probe.clone();
    let validate = |input: Value| {
        let (probe, home, repo, vault, keys) =
            (probe.clone(), home.clone(), effective_repo.clone(), effective_vault.clone(), stored_keys.clone());
        async move {
            on_pool(move || {
                let ctx = RegistryContext { repo_path: &repo, vault_path: &vault, existing_keys: &keys };
                validate_repo_registry(&input, &ctx, Host { home: &home }, probe.as_ref())
            })
            .await
        }
    };
    if let Some(input) = b.get("repos") {
        let checked = validate(input.clone()).await?.map_err(bad)?;
        let warning = (!checked.warnings.is_empty()).then(|| checked.warnings.join(" | "));
        let mut diff = None;
        if serde_json::to_string(&checked.value).ok() != serde_json::to_string(&p.repos).ok() {
            let live: Vec<LiveSession> =
                state.store.session_live_worktrees_in_project(p.id.clone()).await?.iter().map(LiveSession::worktree).collect();
            check_live_worktree_sessions(&live).map_err(refused)?;
            diff = Some(diff_repo_registry(&p.repos, &checked.value));
        }
        return Ok(RegistryOutcome { value: Some(checked.value), warning, diff });
    }
    if (w.repo_path.is_some() || vault.is_some()) && !p.repos.is_empty() {
        let checked = validate(Value::Array(p.repos.clone())).await?;
        let checked = checked.map_err(|e| bad(format!("repoPath/vaultPath rebind conflicts with the existing repos registry: {e}")))?;
        return Ok(RegistryOutcome { value: Some(checked.value), ..RegistryOutcome::default() });
    }
    Ok(RegistryOutcome::default())
}

async fn update_project(state: AppState, id: String, b: Map<String, Value>) -> Result<Response, Halt> {
    let p = state.store.project_get(id.clone()).await?.ok_or_else(|| ApiError::not_found("project not found"))?;
    let w = wanted(&state, &b)?;
    if let Some(repo) = &w.repo_path {
        rebind_check(&state, &p, repo).await?;
    }
    let home = host(&state).to_owned();
    let vault = check_vault_path_update(&p, w.vault_raw.as_deref(), Host { home: &home }).map_err(bad)?;
    let probe = state.projects.probe.clone();
    let reference_repos = match b.get("referenceRepos") {
        None => None,
        Some(v) => {
            let (v, probe, home) = (v.clone(), probe.clone(), home.clone());
            Some(on_pool(move || validate_reference_repos(&v, Host { home: &home }, probe.as_ref())).await?.map_err(bad)?)
        }
    };
    let no_gate = match b.get("noGateByDesign") {
        None => None,
        Some(Value::Bool(flag)) => Some(*flag),
        Some(_) => return Err(bad("noGateByDesign must be a boolean")),
    };
    let deny_globs = b.get("denyGlobs").map(validate_deny_globs).transpose().map_err(bad)?;
    let registry = registry_check(&state, &p, &b, &w, vault.as_deref()).await?;
    if w.repo_path.is_some() || vault.is_some() || registry.value.is_some() {
        triple_check(&state, &p, &w, vault.as_deref(), registry.value.as_deref()).await?;
    }
    let vault_only = {
        let (probe, project, repo, vault) = (probe.clone(), p.clone(), w.repo_path.clone(), vault.clone());
        on_pool(move || {
            check_vault_only_on_update(probe.as_ref(), &project, &PairPatch { repo_path: repo.as_deref(), vault_path: vault.as_deref() })
        })
        .await?
        .map_err(bad)?
    };
    let mut pinned: Vec<String> = w.repo_path.iter().cloned().collect();
    pinned.extend(registry.value.as_deref().map(paths_of).unwrap_or_default());
    let walks = walks_of(&probe, pinned).await?;
    let patch = ProjectPatch {
        name: w.name.clone(),
        vault_path: vault.clone(),
        repo_path: w.repo_path.clone(),
        reference_repos,
        no_gate_by_design: no_gate,
        deny_globs,
        repos: registry.value.clone(),
        vault_only,
    };
    if let PinWrite::PinConflict(text) = state.store.project_update(id.clone(), patch, walks).await? {
        return Err(conflict(text));
    }
    if w.name.is_some() && state.store.project_has_questions(id.clone()).await? {
        state.fleet.broadcast(&json!({ "t": "questions" }));
    }
    let agents = state.store.agents_list(id.clone()).await?;
    let change = ProjectChange { name: w.name.as_deref(), repo_path: w.repo_path.as_deref(), vault_path: vault.as_deref() };
    let stale: Vec<Value> = lint_stale_prompts(&p, &change, &agents).iter().map(|s| s.to_json()).collect();
    if let Some(diff) = &registry.diff {
        tell_sessions(&state, &id, w.name.as_deref().unwrap_or(&p.name), diff).await?;
    }
    let stored =
        state.store.project_get(id).await?.ok_or_else(|| ApiError::new(ErrorKind::Fault, "the project vanished while it was updated"))?;
    let mut body = project_response(&stored, None).map_err(|e| ApiError::new(ErrorKind::Fault, e.to_string()))?;
    body["staleStartupPrompts"] = Value::Array(stale);
    if let Some(warning) = registry.warning {
        body["warning"] = Value::String(warning);
    }
    Ok(Json(body).into_response())
}

async fn triple_check(state: &AppState, p: &Project, w: &Wanted, vault: Option<&str>, repos: Option<&[Value]>) -> Result<(), Halt> {
    let foreign = foreign_for(state, Some(&p.id)).await?;
    let repo = w.repo_path.clone().unwrap_or_else(|| p.repo_path.clone());
    let vault = vault.map_or_else(|| p.vault_path.clone(), str::to_owned);
    let registry = paths_of(repos.unwrap_or(&p.repos));
    let (probe, intentional) = (state.projects.probe.clone(), p.vault_only);
    on_pool(move || {
        let triple = Triple { repo_path: &repo, vault_path: &vault, repos: &registry };
        check_vault_repo_triple_containment(probe.as_ref(), &triple, intentional, Some(&foreign))
    })
    .await?
    .map_err(bad)
}

/// The write already succeeded, so a session that cannot be told is logged and skipped.
async fn tell_sessions(state: &AppState, id: &str, project_name: &str, diff: &RegistryDiff) -> Result<(), Halt> {
    let managers = state.store.session_live_managers_in_project(id.to_owned()).await?;
    let leads = state.store.session_live_platform().await?;
    let manager_note = compose_repo_registry_change_note(diff, None);
    let lead_note = compose_repo_registry_change_note(diff, Some(project_name));
    let sends = managers.iter().map(|s| (s, &manager_note)).chain(leads.iter().map(|s| (s, &lead_note)));
    for (session, note) in sends {
        if let Err(error) = state.projects.notifier.nudge(&session.id, note) {
            tracing::warn!(session = %session.id, %error, "the repo registry note was not delivered");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;

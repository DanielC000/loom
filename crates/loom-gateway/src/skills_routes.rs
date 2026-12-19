//! The twelve `/api/skills` routes (TS `gateway/server.ts` 4790 to 4935): the Skills UI's own read and write path over the skill store.
//! The five reads (list, read, update-diff, file-diff, merge-preview) are `Tier::Public`; the seven writes are `Tier::Human`, and none has an MCP twin that could reach a bundled skill or a base snapshot.
//!
//! Each store call is blocking filesystem work and runs on the blocking pool. A name is checked against the kebab-slug rule before any
//! path is built, and every change goes through the store's `fs_guard`.

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::error::ErrorKind;
use loom_contract::number::{Infinities, JsNum};
use loom_skills::fs_guard::{GuardError, HOME_REFUSED_CLIENT_TEXT};
use loom_skills::permission_widening::permission_widening_field;
use loom_skills::text::{is_valid_skill_name, skill_template};
use loom_skills::{AdoptOutcome, Provenance, PublishOutcome, ResetOutcome, ResolveRefusal, SkillStore, StoreLock, Take};
use serde_json::{json, Value};

use crate::api::{object_body, object_body_with_infinities};
use crate::error::{unhandled, ApiError};
use crate::AppState;

/// What the skills routes need: the store, whether this is a dev or self-host build (read once at boot), and the one injector the
/// project's released-skill routes read through (it shares the store's lock).
#[derive(Clone)]
pub struct SkillsContext {
    pub store: SkillStore,
    pub dev: bool,
    pub injector: loom_skills::inject::Injector,
}

impl SkillsContext {
    /// The one injector for `store`: the spawn path takes it from here, so every caller shares one `InjectEnv`, one lock and one set of claims.
    pub fn new(store: SkillStore, dev: bool, worktrees_dir: std::path::PathBuf) -> Self {
        let injector = loom_skills::inject::Injector::new(loom_skills::inject::InjectEnv::for_home(store.clone(), worktrees_dir));
        Self { store, dev, injector }
    }
}

fn refuse(kind: ErrorKind, text: &str) -> Response {
    ApiError::new(kind, text).into_response()
}

fn invalid(text: &str) -> Response {
    refuse(ErrorKind::Invalid, text)
}

fn fault(text: &str) -> Response {
    ApiError::fault_shown(text).into_response()
}

/// Node's `ERR_INVALID_ARG_TYPE` tail for a JSON value that is not text: ` Received type number (5)`, ` Received an instance of Array`. A number
/// prints as `Number.prototype.toString` does, `Infinity` for a number too large for a double. `path` is where `v` sits in the body.
fn received(v: &Value, infinities: &Infinities, path: &[&str]) -> String {
    match v {
        Value::Number(_) => {
            format!("type number ({})", JsNum::of(v, infinities, path).map_or_else(|| "0".to_owned(), JsNum::text))
        }
        Value::Bool(b) => format!("type boolean ({b})"),
        Value::Array(_) => "an instance of Array".into(),
        _ => "an instance of Object".into(),
    }
}

/// A bad component (a Windows device name) is the one thing the store refuses that the reference would have failed on at the OS.
fn guard_failed(e: GuardError) -> Response {
    match e {
        GuardError::BadComponent(_) => invalid("invalid skill name"),
        GuardError::Home(_) => fault(HOME_REFUSED_CLIENT_TEXT),
        other => {
            tracing::error!(error = %other, "a skill write failed");
            unhandled(None, &other.to_string())
        }
    }
}

/// Runs one WHOLE store call on the blocking pool under the store-wide lock, so two requests never interleave as they could not in the
/// reference, which ran on one thread. The lock is taken inside the blocking job, never held across an `.await`.
async fn on_pool<T: Send + 'static>(lock: StoreLock, job: impl FnOnce() -> T + Send + 'static) -> Result<T, Box<Response>> {
    tokio::task::spawn_blocking(move || lock.run(job)).await.map_err(|e| {
        tracing::error!(error = %e, "a skills task failed");
        Box::new(ApiError::new(ErrorKind::Fault, "internal error").into_response())
    })
}

const NO_BUNDLED: &str = "no bundled version for this skill";
const BAD_NAME: &str = "invalid skill name";
const NO_UPDATE: &str = "no update available";

pub async fn list(State(state): State<AppState>) -> Response {
    let store = state.skills.store.clone();
    match on_pool(state.skills.store.lock(), move || store.list_skills()).await {
        Ok(rows) => Json(Value::Array(rows)).into_response(),
        Err(r) => *r,
    }
}

pub async fn get(State(state): State<AppState>, Path(name): Path<String>) -> Response {
    let store = state.skills.store.clone();
    match on_pool(state.skills.store.lock(), move || store.read_skill(&name)).await {
        Err(r) => *r,
        Ok(None) => refuse(ErrorKind::NotFound, "skill not found"),
        Ok(Some(skill)) => {
            let mut body = skill.to_json();
            if let Value::Object(map) = &mut body {
                map.extend(permission_widening_field(&skill.content));
            }
            Json(body).into_response()
        }
    }
}

/// `String(value)` for the shapes a JSON body can carry, used only to ask whether the name regex would have accepted the coerced text.
fn js_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f >= 0.0 && f.fract() == 0.0 && f < 1e21 => f.to_string(),
            _ => "0.5".into(),
        },
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn js_falsy(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::Bool(b) => !b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f == 0.0),
        Value::String(s) => s.is_empty(),
        _ => false,
    }
}

pub async fn create(State(state): State<AppState>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let (input, infinities) = match object_body_with_infinities(&headers, body).await {
        Ok(read) => read,
        Err(reply) => return *reply,
    };
    const BAD_CREATE: &str = "invalid skill name (kebab-case: a-z, 0-9, -)";
    let name = match input.get("name") {
        Some(v) if !js_falsy(v) => v,
        _ => return invalid(BAD_CREATE),
    };
    if !is_valid_skill_name(&js_string(name)) {
        return invalid(BAD_CREATE);
    }
    // A coerced-valid but non-string name reaches `path.join` in the reference and throws there.
    let Value::String(name) = name else {
        return unhandled(
            Some("ERR_INVALID_ARG_TYPE"),
            &format!("The \"path\" argument must be of type string. Received {}", received(name, &infinities, &["name"])),
        );
    };
    let name = name.clone();
    let content = input.get("content").filter(|c| !c.is_null()).cloned();
    let store = state.skills.store.clone();
    let result = on_pool(state.skills.store.lock(), move || -> Result<Response, GuardError> {
        if store.read_skill(&name).is_some() {
            return Ok(refuse(ErrorKind::Conflict, "skill already exists"));
        }
        let text = match content {
            None => skill_template(&name),
            Some(Value::String(s)) => s,
            Some(other) => {
                store.make_skill_dir(&name)?;
                let message = format!(
                    "The \"data\" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received {}",
                    received(&other, &infinities, &["content"])
                );
                return Ok(unhandled(Some("ERR_INVALID_ARG_TYPE"), &message));
            }
        };
        if store.write_skill(&name, &text, Some(Provenance::Human))? {
            Ok((StatusCode::CREATED, Json(json!({ "name": name }))).into_response())
        } else {
            Ok(invalid(BAD_NAME))
        }
    })
    .await;
    match result {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => guard_failed(e),
        Err(r) => *r,
    }
}

pub async fn put(State(state): State<AppState>, Path(name): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let input = match object_body(&headers, body).await {
        Ok(input) => input,
        Err(reply) => return *reply,
    };
    let Some(Value::String(content)) = input.get("content").cloned() else { return invalid("content required") };
    let store = state.skills.store.clone();
    match on_pool(state.skills.store.lock(), move || store.write_skill(&name, &content, Some(Provenance::Human))).await {
        Err(r) => *r,
        Ok(Err(e)) => guard_failed(e),
        Ok(Ok(false)) => invalid(BAD_NAME),
        Ok(Ok(true)) => Json(json!({ "ok": true })).into_response(),
    }
}

pub async fn delete(State(state): State<AppState>, Path(name): Path<String>) -> Response {
    if !is_valid_skill_name(&name) {
        return invalid(BAD_NAME);
    }
    let store = state.skills.store.clone();
    match on_pool(state.skills.store.lock(), move || store.delete_skill(&name)).await {
        Err(r) => *r,
        Ok(Err(e)) => guard_failed(e),
        Ok(Ok(_)) => Json(json!({ "ok": true })).into_response(),
    }
}

pub async fn reset(State(state): State<AppState>, Path(name): Path<String>) -> Response {
    if !is_valid_skill_name(&name) {
        return invalid(BAD_NAME);
    }
    let store = state.skills.store.clone();
    let done = on_pool(state.skills.store.lock(), move || store.reset_skill_to_bundled(&name).map(|o| (o, store.read_skill(&name)))).await;
    match done {
        Err(r) => *r,
        Ok(Err(e)) => guard_failed(e),
        Ok(Ok((ResetOutcome::NotBundled, _))) => refuse(ErrorKind::NotFound, NO_BUNDLED),
        Ok(Ok((ResetOutcome::StampFailed, _))) => {
            fault("reset to the bundled version, but failed to record its provenance as human-reviewed — retry to re-stamp it")
        }
        Ok(Ok((ResetOutcome::Clean, skill))) => Json(skill.map_or(Value::Null, |s| s.to_json())).into_response(),
    }
}

pub async fn update_diff(State(state): State<AppState>, Path(name): Path<String>) -> Response {
    if !is_valid_skill_name(&name) {
        return invalid(BAD_NAME);
    }
    let store = state.skills.store.clone();
    match on_pool(state.skills.store.lock(), move || store.skill_update_diff(&name)).await {
        Err(r) => *r,
        Ok(None) => refuse(ErrorKind::NotFound, NO_BUNDLED),
        Ok(Some(d)) => Json(d).into_response(),
    }
}

pub async fn file_diff(State(state): State<AppState>, Path(name): Path<String>, Query(query): Query<Vec<(String, String)>>) -> Response {
    if !is_valid_skill_name(&name) {
        return invalid(BAD_NAME);
    }
    let mut paths = query.into_iter().filter(|(k, _)| k == "path").map(|(_, v)| v);
    let rel = match (paths.next(), paths.next()) {
        (Some(p), None) if !p.is_empty() => p,
        _ => return invalid("path required"),
    };
    let store = state.skills.store.clone();
    match on_pool(state.skills.store.lock(), move || store.skill_file_diff(&name, &rel)).await {
        Err(r) => *r,
        Ok(None) => refuse(ErrorKind::NotFound, "not a tracked file of this skill"),
        Ok(Some(d)) => Json(d).into_response(),
    }
}

fn non_empty_string(input: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    match input.get(key) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

pub async fn file_resolve(State(state): State<AppState>, Path(name): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let input = match object_body(&headers, body).await {
        Ok(input) => input,
        Err(reply) => return *reply,
    };
    if !is_valid_skill_name(&name) {
        return invalid(BAD_NAME);
    }
    let Some(rel) = non_empty_string(&input, "path") else { return invalid("path required") };
    let take = match input.get("take").and_then(Value::as_str) {
        Some("mine") => Take::Mine,
        Some("shipped") => Take::Shipped,
        _ => return invalid("take must be \"mine\" or \"shipped\""),
    };
    let Some(hash) = non_empty_string(&input, "shippedHash") else { return invalid("shippedHash required (re-open the diff to get one)") };
    let store = state.skills.store.clone();
    match on_pool(state.skills.store.lock(), move || store.resolve_skill_file(&name, &rel, take, &hash).map(|r| (r, rel))).await {
        Err(r) => *r,
        Ok(Err(e)) => guard_failed(e),
        Ok(Ok((Ok(()), rel))) => Json(json!({ "ok": true, "path": rel, "take": take.as_str() })).into_response(),
        Ok(Ok((Err(refusal), _))) => match refusal {
            ResolveRefusal::Invalid(m) => invalid(m),
            ResolveRefusal::NotFound(m) => refuse(ErrorKind::NotFound, m),
            ResolveRefusal::NotDiverged(m) => refuse(ErrorKind::Conflict, m),
            ResolveRefusal::Stale { message, shipped_hash } => {
                (StatusCode::CONFLICT, Json(json!({ "error": message, "shippedHash": shipped_hash }))).into_response()
            }
        },
    }
}

pub async fn merge_preview(State(state): State<AppState>, Path(name): Path<String>) -> Response {
    if !is_valid_skill_name(&name) {
        return invalid(BAD_NAME);
    }
    let store = state.skills.store.clone();
    match on_pool(state.skills.store.lock(), move || store.skill_update_available(&name).then(|| store.preview_skill_merge(&name))).await {
        Err(r) => *r,
        Ok(None) => refuse(ErrorKind::Conflict, NO_UPDATE),
        Ok(Some(None)) => refuse(ErrorKind::NotFound, NO_BUNDLED),
        Ok(Some(Some(m))) => Json(m.to_json()).into_response(),
    }
}

pub async fn adopt(State(state): State<AppState>, Path(name): Path<String>, headers: HeaderMap, body: axum::body::Body) -> Response {
    let input = match object_body(&headers, body).await {
        Ok(input) => input,
        Err(reply) => return *reply,
    };
    if !is_valid_skill_name(&name) {
        return invalid(BAD_NAME);
    }
    let given = non_empty_string(&input, "content");
    let store = state.skills.store.clone();
    let done = on_pool(state.skills.store.lock(), move || -> Result<Response, GuardError> {
        if !store.skill_update_available(&name) {
            return Ok(refuse(ErrorKind::Conflict, NO_UPDATE));
        }
        let content = match given {
            Some(c) => c,
            None => match store.preview_skill_merge(&name) {
                None => return Ok(refuse(ErrorKind::NotFound, NO_BUNDLED)),
                Some(m) if !m.clean => return Ok(refuse(ErrorKind::Conflict, "merge has conflicts; resolve and resubmit content")),
                Some(m) => m.merged,
            },
        };
        Ok(match store.adopt_skill_update(&name, &content)? {
            AdoptOutcome::NotBundled => refuse(ErrorKind::NotFound, NO_BUNDLED),
            AdoptOutcome::StampFailed => {
                fault("adopted the update, but failed to record its provenance as human-reviewed — retry to re-stamp it")
            }
            AdoptOutcome::Adopted(skill) => Json(skill.to_json()).into_response(),
        })
    })
    .await;
    match done {
        Err(r) => *r,
        Ok(Err(e)) => guard_failed(e),
        Ok(Ok(r)) => r,
    }
}

pub async fn publish(State(state): State<AppState>, Path(name): Path<String>) -> Response {
    if !is_valid_skill_name(&name) {
        return invalid(BAD_NAME);
    }
    if !state.skills.dev {
        return refuse(ErrorKind::Forbidden, "publish to repo is a dev/self-host-only feature");
    }
    let store = state.skills.store.clone();
    let done = on_pool(state.skills.store.lock(), move || {
        store.publish_skill_to_bundled(&name).map(|o| match o {
            PublishOutcome::NotBundled => None,
            PublishOutcome::Published => Some(store.stamp_skill_provenance_human(&name)),
        })
    })
    .await;
    match done {
        Err(r) => *r,
        Ok(Err(e)) => guard_failed(e),
        Ok(Ok(None)) => refuse(ErrorKind::NotFound, NO_BUNDLED),
        Ok(Ok(Some(false))) => {
            fault("published to the bundled asset, but failed to record its provenance as human-reviewed — retry to re-stamp it")
        }
        Ok(Ok(Some(true))) => Json(json!({ "ok": true })).into_response(),
    }
}

#[cfg(test)]
mod tests;

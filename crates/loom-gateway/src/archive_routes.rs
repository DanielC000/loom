//! The archived-session reads: `GET /api/archived-sessions/:id`, `GET /api/archived-sessions` and `GET /api/projects/:id/archive`.
//! TS: `gateway/server.ts` 8017 to 8100 and `archivedSnapshotIds` / `archivedTranscriptExists` (`sessions/transcript.ts` 414, 428).
//!
//! All three are `Tier::Public` reads and are on the remote Tier-1 list. Each row carries whether a transcript snapshot was captured when the
//! session exited, and the manager that really dispatched it (its `spawn_worker` event, else its parent: `parent_session_id` is a routing target
//! that a recycle moves, not provenance, card af87a9ff).

use std::collections::{HashMap, HashSet};
use std::path::Path;

use axum::extract::{Path as UrlPath, State};
use axum::http::Uri;
use axum::response::{IntoResponse, Response};
use axum::Json;
use loom_contract::enums::SessionRole;
use loom_contract::error::ErrorKind;
use loom_contract::number::parse_js_number;
use loom_contract::session::SessionListItem;
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::AppState;

/// The page size when the caller sends no `?limit=`; the hard clamp is the store's.
const DEFAULT_ARCHIVE_PAGE_LIMIT: i64 = 100;

/// Every value the request carries for a query key, in order. A repeated key is an array in the reference.
fn query_values(uri: &Uri, key: &str) -> Vec<String> {
    let pairs = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes());
    pairs.filter(|(k, _)| k == key).map(|(_, v)| v.into_owned()).collect()
}

/// `parsePageParam`: a non-empty value that `Number()` reads as a finite, non-negative number; anything else is the fallback. A repeated key reads
/// as NaN. A fraction is cut off here, where the reference hands it to SQLite and fails (see the card's D-items).
fn page_param(uri: &Uri, key: &str, fallback: i64) -> i64 {
    match query_values(uri, key).as_slice() {
        [value] if !value.is_empty() => {
            let n = parse_js_number(value);
            if n.is_finite() && n >= 0.0 {
                n as i64
            } else {
                fallback
            }
        }
        _ => fallback,
    }
}

/// The last value of a query key, as a string (a blank search is no search; the store decides that).
fn last_value(uri: &Uri, key: &str) -> Option<String> {
    query_values(uri, key).pop()
}

pub mod snapshots {
    #![allow(clippy::disallowed_methods, reason = "every call here runs on the blocking pool, never on the async runtime")]

    use std::path::PathBuf;

    use super::*;

    /// One path segment that cannot leave the archives root: exactly one normal component. That refuses an empty name, `.`, `..`, a root, a
    /// separator, and on Windows a drive prefix (`C:foo`), which `Path::join` would take as a replacement for the whole path.
    pub(super) fn single_segment(name: &str) -> bool {
        let mut parts = Path::new(name).components();
        matches!((parts.next(), parts.next()), (Some(std::path::Component::Normal(part)), None) if part == name) && !name.contains('\0')
    }

    /// The ids in `<root>/<project>` that have a `.jsonl` snapshot: one directory read for a whole page. Empty when the directory is missing or
    /// the project id is not one segment.
    pub(super) fn ids(root: &Path, project_id: &str) -> HashSet<String> {
        if !single_segment(project_id) {
            return HashSet::new();
        }
        let dir = root.join(project_id);
        if loom_fspath::aliases_on_windows(&dir) {
            return HashSet::new();
        }
        let Ok(entries) = std::fs::read_dir(dir) else { return HashSet::new() };
        entries.flatten().filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".jsonl")).map(str::to_owned)).collect()
    }

    /// Drops a deleted session's snapshot, best effort. A snapshot that resolves outside the root (a link out) is left alone.
    pub(crate) fn remove(root: &Path, project_id: &str, session_id: &str) {
        if let Some(file) = confined_path(root, project_id, session_id).filter(|file| file.exists()) {
            let _ = std::fs::remove_file(file);
        }
    }

    /// Whether a snapshot exists for the session. False when either id is not one segment or the file resolves outside the root (a link out).
    pub(super) fn exists(root: &Path, project_id: &str, session_id: &str) -> bool {
        confined_path(root, project_id, session_id).is_some_and(|file| file.exists())
    }

    /// `<root>/<project>/<session>.jsonl`, the one path every reader and writer of the archive store uses (TS `archivedTranscriptPath`). `None` when
    /// either id is not one segment, or the project directory or an existing file resolves outside the root (a link out). A target that does not
    /// exist yet is confined by its two single-segment names alone. Also `None` for a path with a segment ending in a dot or space: Node takes it
    /// literally, where `std::fs` would open the stripped sibling, and a snapshot is then written nowhere rather than into another directory
    /// (@decision f120b18f).
    pub fn confined_path(root: &Path, project_id: &str, session_id: &str) -> Option<PathBuf> {
        if !single_segment(project_id) || !single_segment(session_id) {
            return None;
        }
        let dir = root.join(project_id);
        let file = dir.join(format!("{session_id}.jsonl"));
        if loom_fspath::aliases_on_windows(&file) {
            return None;
        }
        let real_root = std::fs::canonicalize(root).ok();
        for target in [&dir, &file] {
            if let Ok(real) = std::fs::canonicalize(target) {
                if !real_root.as_ref().is_some_and(|real_root| real.starts_with(real_root)) {
                    return None;
                }
            }
        }
        Some(file)
    }
}

async fn blocking<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(job).await.map_err(|e| ApiError::new(ErrorKind::Fault, e.to_string()))
}

/// The row as the reference sends it: the session row, then `snapshotExists` and `dispatchedBySessionId`.
fn enriched(item: &SessionListItem, snapshot_exists: bool, dispatcher: Option<&String>) -> Result<Value, ApiError> {
    let mut row = serde_json::to_value(item).map_err(|e| ApiError::new(ErrorKind::Fault, e.to_string()))?;
    let dispatched_by = dispatcher.or(item.session.parent_session_id.as_ref());
    row["snapshotExists"] = json!(snapshot_exists);
    row["dispatchedBySessionId"] = json!(dispatched_by);
    Ok(row)
}

async fn dispatchers(state: &AppState, rows: &[SessionListItem]) -> Result<HashMap<String, String>, ApiError> {
    let ids = rows.iter().map(|r| r.session.id.clone()).collect();
    state.store.events_dispatcher_session_ids(ids).await.map_err(|e| ApiError::from_error(&e))
}

/// A page's rows, enriched. One directory read per distinct project, never one stat per row.
async fn page_items(state: &AppState, rows: &[SessionListItem]) -> Result<Vec<Value>, ApiError> {
    let dispatchers = dispatchers(state, rows).await?;
    let root = state.projects.dirs.archives.clone();
    let mut snapshots: HashMap<String, HashSet<String>> = HashMap::new();
    let projects: HashSet<&String> = rows.iter().map(|r| &r.session.project_id).collect();
    for project in projects {
        let (root, id) = (root.clone(), project.clone());
        let found = blocking(move || snapshots::ids(&root, &id)).await?;
        snapshots.insert(project.clone(), found);
    }
    rows.iter()
        .map(|r| {
            let there = snapshots.get(&r.session.project_id).is_some_and(|ids| ids.contains(&r.session.id));
            enriched(r, there, dispatchers.get(&r.session.id))
        })
        .collect()
}

pub async fn one(State(state): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    let found = match state.store.session_get_archived(id.clone()).await {
        Ok(Some(found)) => found,
        Ok(None) => return ApiError::not_found("archived session not found").into_response(),
        Err(e) => return ApiError::from_error(&e).into_response(),
    };
    let dispatchers = match dispatchers(&state, std::slice::from_ref(&found)).await {
        Ok(d) => d,
        Err(e) => return e.into_response(),
    };
    let (root, project, session) = (state.projects.dirs.archives.clone(), found.session.project_id.clone(), id.clone());
    let exists = match blocking(move || snapshots::exists(&root, &project, &session)).await {
        Ok(exists) => exists,
        Err(e) => return e.into_response(),
    };
    match enriched(&found, exists, dispatchers.get(&id)) {
        Ok(row) => Json(row).into_response(),
        Err(e) => e.into_response(),
    }
}

fn page_answer(items: Vec<Value>, total: i64, limit: i64) -> Response {
    Json(json!({ "items": items, "total": total, "limit": limit })).into_response()
}

pub async fn project_archive(State(state): State<AppState>, UrlPath(id): UrlPath<String>, uri: Uri) -> Response {
    match state.store.project_get(id.clone()).await {
        Ok(Some(_)) => {}
        Ok(None) => return ApiError::not_found("project not found").into_response(),
        Err(e) => return ApiError::from_error(&e).into_response(),
    }
    let (limit, offset) = (page_param(&uri, "limit", DEFAULT_ARCHIVE_PAGE_LIMIT), page_param(&uri, "offset", 0));
    let page = match state.store.session_archived_page(id, limit, offset, last_value(&uri, "q")).await {
        Ok(page) => page,
        Err(e) => return ApiError::from_error(&e).into_response(),
    };
    match page_items(&state, &page.rows).await {
        Ok(items) => page_answer(items, page.total, page.limit),
        Err(e) => e.into_response(),
    }
}

pub async fn all_archived(State(state): State<AppState>, uri: Uri) -> Response {
    let (limit, offset) = (page_param(&uri, "limit", DEFAULT_ARCHIVE_PAGE_LIMIT), page_param(&uri, "offset", 0));
    let role = match query_values(&uri, "role").as_slice() {
        [role] if SessionRole::VALUES.contains(&role.as_str()) => Some(role.clone()),
        _ => None,
    };
    let page = match state.store.session_all_archived_page(limit, offset, role, last_value(&uri, "q")).await {
        Ok(page) => page,
        Err(e) => return ApiError::from_error(&e).into_response(),
    };
    match page_items(&state, &page.rows).await {
        Ok(items) => page_answer(items, page.total, page.limit),
        Err(e) => e.into_response(),
    }
}

#[cfg(test)]
mod tests;

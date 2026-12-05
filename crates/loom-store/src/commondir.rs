//! The commondir trust pins: which git toplevel each registered repo path was bound to.
//!
//! TS: `Db.checkCommondirPinConflicts` to `backfillCommondirTrustPins` (db.ts 4308 to 4578) and `literalRepoPathKey`
//! (git/repo-lock.ts 124). Decision 3a5c5d4a: a pin is written at bind time, a path another project holds is never
//! silently taken over, and a pin is only ever released to another holder or deleted.
//!
//! The filesystem walk (`resolveTrustedToplevel`) is not store work and never runs here. The caller resolves it for
//! every path it passes and hands the results in as [`Walks`]; a path with no entry counts as a walk that failed (fail
//! closed). Everything the walk is compared against is read inside the caller's transaction.
//!
//! A pin is stored in `app_meta` under `commondir-trust-pin:<literal path>`, with an index row
//! `commondir-trust-pin-index:<projectId>:<repoKey>` holding the path as the project registered it.

use std::collections::HashMap;
use std::path::{Component, PathBuf};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::events::{append, NewEvent};
use crate::repo::in_tx;
use crate::time::iso_now;
use crate::{meta, projects, StoreError};

const PIN_PREFIX: &str = "commondir-trust-pin:";
const INDEX_PREFIX: &str = "commondir-trust-pin-index:";
const EVENT_KIND: &str = "commondir_trust_pinned";

/// What the caller's walk of each path found: the toplevel, or why it could not be confirmed. Keyed by the path exactly
/// as it is passed to the store.
pub type Walks = HashMap<String, Result<String, String>>;

/// `path.resolve` then no trailing separators, lower-cased on Windows. The key a pin is stored under: never a walk of
/// the filesystem, so a path that is later redirected finds no pin instead of another one (3a5c5d4a).
pub fn literal_repo_path_key(p: &str) -> String {
    let absolute = std::path::absolute(p).unwrap_or_else(|_| PathBuf::from(p));
    let mut resolved = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::ParentDir => {
                resolved.pop();
            }
            Component::CurDir => {}
            other => resolved.push(other.as_os_str()),
        }
    }
    let text = resolved.to_string_lossy();
    fold(text.trim_end_matches(['/', '\\']))
}

fn fold(p: &str) -> String {
    if cfg!(windows) {
        p.to_lowercase()
    } else {
        p.to_string()
    }
}

pub(crate) fn pin_key(path: &str) -> String {
    format!("{PIN_PREFIX}{}", literal_repo_path_key(path))
}

pub(crate) fn index_key(project_id: &str, repo_key: &str) -> String {
    format!("{INDEX_PREFIX}{project_id}:{repo_key}")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommondirPin {
    pub toplevel: String,
    pub pinned_at: String,
    pub source: String,
    pub project_id: String,
    pub repo_key: String,
}

/// A stored value that parses but is not a full pin: whatever of the owner and toplevel it names (TS casts it and reads
/// `undefined` for the rest).
pub(crate) struct Partial {
    project_id: Option<String>,
    repo_key: Option<String>,
    toplevel: Option<String>,
    raw: Value,
}

/// What `commondir-trust-pin:<path>` holds, as TS reads it (`getCommondirTrustPin`): text that is not JSON and a JSON
/// falsy value (`null`, `false`, `0`, `""`) are absent. Any other value is a holder.
pub(crate) enum PinState {
    Absent,
    Pin(CommondirPin),
    Partial(Partial),
}

impl PinState {
    fn owned_by(&self, project_id: &str, repo_key: &str) -> bool {
        match self {
            PinState::Absent => true,
            PinState::Pin(p) => p.project_id == project_id && p.repo_key == repo_key,
            PinState::Partial(p) => p.project_id.as_deref() == Some(project_id) && p.repo_key.as_deref() == Some(repo_key),
        }
    }
}

pub(crate) fn pin_state(conn: &Connection, path: &str) -> Result<PinState, StoreError> {
    let Some(raw) = meta::get(conn, &pin_key(path))? else { return Ok(PinState::Absent) };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else { return Ok(PinState::Absent) };
    let falsy = match &value {
        Value::Null | Value::Bool(false) => true,
        Value::String(s) => s.is_empty(),
        Value::Number(n) => n.as_f64() == Some(0.0),
        _ => false,
    };
    if falsy {
        return Ok(PinState::Absent);
    }
    let field = |name: &str| value.get(name).and_then(Value::as_str).map(String::from);
    Ok(serde_json::from_value(value.clone()).map_or_else(
        |_| {
            PinState::Partial(Partial {
                project_id: field("projectId"),
                repo_key: field("repoKey"),
                toplevel: field("toplevel"),
                raw: value.clone(),
            })
        },
        PinState::Pin,
    ))
}

pub(crate) fn get_pin(conn: &Connection, path: &str) -> Result<Option<CommondirPin>, StoreError> {
    Ok(match pin_state(conn, path)? {
        PinState::Pin(pin) => Some(pin),
        PinState::Absent | PinState::Partial(_) => None,
    })
}

fn walked<'a>(walks: &'a Walks, path: &str) -> Result<&'a str, String> {
    match walks.get(path) {
        Some(Ok(toplevel)) => Ok(toplevel),
        Some(Err(reason)) => Err(reason.clone()),
        None => Err(format!("no walk of \"{path}\" was supplied")),
    }
}

/// The first candidate whose path another (project, repoKey) already pins and whose live walk does not confirm that
/// pin's toplevel, as the refusal text; `None` when the whole set may bind. A path with no text binds nothing.
pub(crate) fn first_conflict(
    conn: &Connection,
    project_id: &str,
    candidates: &[(String, String)],
    walks: &Walks,
) -> Result<Option<String>, StoreError> {
    for (repo_key, path) in candidates.iter().filter(|(_, path)| !path.is_empty()) {
        let walk = walked(walks, path);
        let state = pin_state(conn, path)?;
        if matches!(state, PinState::Absent) || state.owned_by(project_id, repo_key) {
            continue;
        }
        let (owner, existing_toplevel, away) = match &state {
            PinState::Pin(e) => (
                format!("project {} (repoKey \"{}\", toplevel {})", e.project_id, e.repo_key, e.toplevel),
                Some(e.toplevel.as_str()),
                format!("project {}", e.project_id),
            ),
            PinState::Partial(p) => (
                "an unreadable owner (a pin that is not in the pin format)".to_string(),
                p.toplevel.as_deref(),
                p.project_id.as_ref().map_or("the owner".to_string(), |id| format!("project {id}")),
            ),
            PinState::Absent => continue,
        };
        if let (Ok(top), Some(existing)) = (walk.as_ref(), existing_toplevel) {
            if fold(top) == fold(existing) {
                continue;
            }
        }
        let live = match &walk {
            Ok(top) => format!("a live walk from here resolves to a DIFFERENT toplevel ({top})"),
            Err(reason) => format!("a live walk from here failed to confirm it ({reason})"),
        };
        return Ok(Some(format!(
            "cannot bind repoKey \"{repo_key}\" to {path}: this path is already pinned to {owner}, and {live} — refusing to silently overwrite another project's commondir-trust pin. To proceed, delete or rebind {away} away from this path first (restore it from the archive first if it is archived)."
        )));
    }
    Ok(None)
}

/// Pins `path`'s toplevel for (project, repoKey) unless another holder owns it, and records the index row either way.
/// A path that did not resolve (or has no text) drops the index row and pins nothing: unpinned is the fail-closed state.
/// True iff the caller owns the pin afterwards.
pub(crate) fn pin(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    path: &str,
    source: &str,
    resolved: Option<&str>,
    walks: &Walks,
) -> Result<bool, StoreError> {
    let toplevel = resolved.map(String::from).or_else(|| if path.is_empty() { None } else { walked(walks, path).ok().map(String::from) });
    let Some(toplevel) = toplevel else {
        meta::delete(conn, &index_key(project_id, repo_key))?;
        return Ok(false);
    };
    let owned = pin_state(conn, path)?.owned_by(project_id, repo_key);
    if owned {
        let pin = CommondirPin {
            toplevel,
            pinned_at: iso_now(),
            source: source.into(),
            project_id: project_id.into(),
            repo_key: repo_key.into(),
        };
        meta::set(conn, &pin_key(path), &serde_json::to_string(&pin)?)?;
    }
    meta::set(conn, &index_key(project_id, repo_key), path)?;
    Ok(owned)
}

fn current_path(conn: &Connection, project_id: &str, repo_key: &str) -> Result<Option<String>, StoreError> {
    let Some(project) = projects::get(conn, project_id)? else { return Ok(None) };
    if repo_key == "primary" {
        return Ok(Some(project.repo_path));
    }
    Ok(project
        .repos
        .iter()
        .find(|r| r.get("key").and_then(Value::as_str) == Some(repo_key))
        .and_then(|r| r.get("path").and_then(Value::as_str).map(String::from)))
}

/// A (project, repoKey) whose index row names `path` and whose registry entry still does. A row whose registry entry
/// moved on is stale: it is deleted here and never a handoff target.
pub(crate) fn other_holders(
    conn: &Connection,
    path: &str,
    excluded_project: &str,
    excluded_key: &str,
    exclude_whole_project: bool,
    first_only: bool,
) -> Result<Vec<(String, String)>, StoreError> {
    let target = literal_repo_path_key(path);
    let mut found = Vec::new();
    for (key, value) in meta::list_by_prefix(conn, INDEX_PREFIX)? {
        let rest = &key[INDEX_PREFIX.len()..];
        let Some(sep) = rest.rfind(':') else { continue };
        let (row_project, row_key) = (&rest[..sep], &rest[sep + 1..]);
        if row_project == excluded_project && (exclude_whole_project || row_key == excluded_key) {
            continue;
        }
        if literal_repo_path_key(&value) != target {
            continue;
        }
        if current_path(conn, row_project, row_key)?.is_none_or(|current| literal_repo_path_key(&current) != target) {
            meta::delete(conn, &key)?;
            continue;
        }
        found.push((row_project.to_string(), row_key.to_string()));
        if first_only {
            break;
        }
    }
    Ok(found)
}

fn pinned_event(conn: &Connection, detail: Value) -> Result<(), StoreError> {
    append(conn, &NewEvent { manager_session_id: "", kind: EVENT_KIND, detail, ..Default::default() }).map(|_| ())
}

/// Releases the pin on `path` when (project, repoKey) owns it: to another project still registered at the path, else
/// deleted. Either is recorded.
pub(crate) fn unpin_if_owned(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    path: &str,
    exclude_whole_project: bool,
) -> Result<(), StoreError> {
    let (toplevel, raw) = match pin_state(conn, path)? {
        PinState::Pin(pin) if pin.project_id == project_id && pin.repo_key == repo_key => {
            (Some(pin.toplevel.clone()), serde_json::to_value(&pin)?)
        }
        PinState::Partial(p) if p.project_id.as_deref() == Some(project_id) && p.repo_key.as_deref() == Some(repo_key) => {
            (p.toplevel, p.raw)
        }
        _ => return Ok(()),
    };
    let from = json!({"projectId": project_id, "repoKey": repo_key});
    let event = |kind: &str, tail: &[(&str, Value)]| {
        let mut detail = serde_json::Map::new();
        detail.insert("event".into(), json!(kind));
        detail.insert("repoPath".into(), json!(path));
        if let Some(t) = &toplevel {
            detail.insert("toplevel".into(), json!(t));
        }
        detail.extend(tail.iter().map(|(k, v)| (k.to_string(), v.clone())));
        Value::Object(detail)
    };
    if let Some((holder_project, holder_key)) =
        other_holders(conn, path, project_id, repo_key, exclude_whole_project, true)?.into_iter().next()
    {
        let mut handed = raw.as_object().cloned().unwrap_or_default();
        handed.insert("projectId".into(), json!(holder_project));
        handed.insert("repoKey".into(), json!(holder_key));
        meta::set(conn, &pin_key(path), &Value::Object(handed).to_string())?;
        let to = json!({"projectId": holder_project, "repoKey": holder_key});
        return pinned_event(conn, event("handoff", &[("from", from), ("to", to)]));
    }
    meta::delete(conn, &pin_key(path))?;
    pinned_event(conn, event("lost", &[("from", from)]))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinHolder {
    pub project_id: String,
    pub repo_key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepinRefusal {
    Conflict,
    WalkFailed,
    ExpectedMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Repin {
    Pinned { changed: bool, old_toplevel: Option<String>, new_toplevel: String, also_affects: Vec<PinHolder> },
    Refused { kind: RepinRefusal, error: String },
}

fn refused(kind: RepinRefusal, error: String) -> Repin {
    Repin::Refused { kind, error }
}

/// A human re-pin of `path` to the toplevel the caller's walk found, which must equal `expected_toplevel`. One
/// transaction: the conflict check, the write and the event see the same pins (TS ran them in one synchronous call
/// and still carried a "claimed between the check and the write" refusal for a window that cannot occur here; it is
/// kept as a refusal, not an assertion, for a pin that changed owner under a foreign shared toplevel).
pub(crate) fn repin(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    path: &str,
    expected_toplevel: &str,
    walks: &Walks,
) -> Result<Repin, StoreError> {
    in_tx(conn, |tx| {
        let candidates = [(repo_key.to_string(), path.to_string())];
        if let Some(error) = first_conflict(tx, project_id, &candidates, walks)? {
            let error = match get_pin(tx, path)? {
                Some(existing) => format!(
                    "cannot re-pin repoKey \"{repo_key}\" at \"{path}\" from project {project_id}: this path's commondir-trust pin is owned by a DIFFERENT project ({}, repoKey \"{}\") and a live walk does not confirm it belongs to {project_id} instead \u{2014} ask that project's owner, or call this SAME route with projectId={}, to re-pin it.",
                    existing.project_id, existing.repo_key, existing.project_id
                ),
                None => error,
            };
            return Ok(refused(RepinRefusal::Conflict, error));
        }
        let live = match walked(walks, path) {
            Ok(top) => top,
            Err(reason) => {
                return Ok(refused(RepinRefusal::WalkFailed, format!("cannot re-pin repoKey \"{repo_key}\" at \"{path}\": {reason}")))
            }
        };
        if fold(live) != fold(expected_toplevel) {
            tracing::warn!(
                project = project_id,
                repo_key,
                path,
                expected = expected_toplevel,
                live,
                "commondir-trust-pin repin refused (expected-mismatch)"
            );
            return Ok(refused(
                RepinRefusal::ExpectedMismatch,
                format!(
                    "cannot re-pin repoKey \"{repo_key}\" at \"{path}\": the live toplevel right now is \"{live}\", which does not match the expectedToplevel \"{expected_toplevel}\" passed in \u{2014} refusing rather than trusting whatever may have changed between when you read the refusal and now; re-check and pass the CURRENT live toplevel if this is still the right path."
                ),
            ));
        }
        let old_toplevel = get_pin(tx, path)?.map(|p| p.toplevel);
        let also_affects: Vec<PinHolder> = other_holders(tx, path, project_id, repo_key, false, false)?
            .into_iter()
            .map(|(project_id, repo_key)| PinHolder { project_id, repo_key })
            .collect();
        let new_toplevel = live.to_string();
        if old_toplevel.as_deref().is_some_and(|old| fold(old) == fold(&new_toplevel)) {
            return Ok(Repin::Pinned { changed: false, old_toplevel, new_toplevel, also_affects });
        }
        if !pin(tx, project_id, repo_key, path, "human-repin", Some(&new_toplevel), walks)? {
            return Ok(refused(
                RepinRefusal::Conflict,
                format!("cannot re-pin repoKey \"{repo_key}\" at \"{path}\": a DIFFERENT project claimed ownership of this pin between the conflict check above and this write (a race) \u{2014} re-check who owns it now and try again."),
            ));
        }
        pinned_event(
            tx,
            json!({"event": "human-repin", "projectId": project_id, "repoKey": repo_key, "repoPath": path, "oldToplevel": old_toplevel,
                   "newToplevel": new_toplevel, "alsoAffects": also_affects}),
        )?;
        Ok(Repin::Pinned { changed: true, old_toplevel, new_toplevel, also_affects })
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackfilledPin {
    pub project_id: String,
    pub repo_key: String,
    pub had_pin_before: bool,
}

/// Pins every registered repo (live, reserved and archived projects) that has no pin yet, from the caller's walks. One
/// event names what changed.
pub(crate) fn backfill(conn: &Connection, walks: &Walks) -> Result<Vec<BackfilledPin>, StoreError> {
    in_tx(conn, |tx| {
        let mut pins = Vec::new();
        for project in projects::list_all(tx)?.into_iter().chain(projects::list_archived(tx)?) {
            let repos = std::iter::once(("primary".to_string(), project.repo_path.clone())).chain(
                project.repos.iter().filter_map(|r| Some((r.get("key")?.as_str()?.to_string(), r.get("path")?.as_str()?.to_string()))),
            );
            for (repo_key, path) in repos {
                if !matches!(pin_state(tx, &path)?, PinState::Absent) {
                    continue;
                }
                let had_pin_before = meta::get(tx, &index_key(&project.id, &repo_key))?
                    .is_some_and(|v| literal_repo_path_key(&v) == literal_repo_path_key(&path));
                let before = meta::get(tx, &pin_key(&path))?;
                pin(tx, &project.id, &repo_key, &path, "boot-backfill", None, walks)?;
                if meta::get(tx, &pin_key(&path))? != before {
                    pins.push(BackfilledPin { project_id: project.id.clone(), repo_key, had_pin_before });
                }
            }
        }
        if !pins.is_empty() {
            let re_pinned = pins.iter().filter(|p| p.had_pin_before).count();
            pinned_event(tx, json!({"count": pins.len(), "pins": pins, "rePinnedCount": re_pinned}))?;
        }
        Ok(pins)
    })
}

/// Every path ever registered to a project, live, reserved or archived, primary or additional, deduplicated in
/// first-seen order. The paths a caller must walk before [`backfill`].
pub(crate) fn registered_repo_paths(conn: &Connection) -> Result<Vec<String>, StoreError> {
    let mut paths: Vec<String> = Vec::new();
    for project in projects::list_all(conn)?.into_iter().chain(projects::list_archived(conn)?) {
        let additional = project.repos.iter().filter_map(|r| r.get("path").and_then(Value::as_str).map(String::from));
        for path in std::iter::once(project.repo_path.clone()).chain(additional) {
            if !path.is_empty() && !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
    Ok(paths)
}

#[cfg(test)]
pub(crate) mod tests;

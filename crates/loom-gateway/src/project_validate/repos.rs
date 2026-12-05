//! The repo registry: `validateRepoRegistry`, `diffRepoRegistry` and `composeRepoRegistryChangeNote` (projects/repos.ts 94, 277, 304).

use std::collections::HashSet;

use loom_contract::config::gate_warnings::gate_state_only_step_warning;
use loom_contract::config::host::{expand_tilde, node_is_absolute};
use loom_contract::config::policies::split_gate_steps;
use loom_contract::number::js_trim;
use loom_contract::worktree_keys::{has_stale_aside_suffix, is_task_key_shape};
use serde_json::{Map, Value};

use super::paths::{canonicalize_existing_path, comparison_key};
use super::{Host, PathProbe, WINDOWS};

/// A validated registry and the advisory warnings its gate commands drew.
#[derive(Debug, PartialEq)]
pub struct Registry {
    pub value: Vec<Value>,
    pub warnings: Vec<String>,
}

/// What the entries are checked against: the project's primary paths and the keys it already stores.
pub struct RegistryContext<'a> {
    pub repo_path: &'a str,
    pub vault_path: &'a str,
    pub existing_keys: &'a HashSet<String>,
}

/// A field present with any value, `null` included (`!== undefined`); arrays carry no fields, as in JavaScript.
fn field<'a>(entry: &'a Value, name: &str) -> Option<&'a Value> {
    entry.as_object().and_then(|o| o.get(name))
}

fn non_blank(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|s| !js_trim(s).is_empty())
}

fn key_charset_ok(key: &str) -> bool {
    !key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// A gate-shaped field (`gateCommand`, `ungatedLandingCheckCommand`): a non-blank string with at least one `&&` step, plus its warning.
fn command_field(entry: &Value, key: &str, name: &str, what: &str, warnings: &mut Vec<String>) -> Result<Option<String>, String> {
    let Some(raw) = field(entry, name) else { return Ok(None) };
    let Some(text) = non_blank(Some(raw)) else {
        return Err(format!("repos entry \"{key}\" {name} must be a non-empty string when given"));
    };
    if split_gate_steps(text).is_empty() {
        return Err(format!(
            "repos entry \"{key}\" {name} must split into at least one non-empty step (via top-level \"&&\" joins) — a whitespace-only or \"&&\"-only command is not a valid {what}"
        ));
    }
    if let Some(w) = gate_state_only_step_warning(text) {
        warnings.push(format!("repos entry \"{key}\" {name}: {w}"));
    }
    Ok(Some(text.to_owned()))
}

/// The key checks, in the reference's order; returns the trimmed key.
fn checked_key(
    entry: &Value,
    existing: &HashSet<String>,
    seen: &HashSet<String>,
    folds: &mut Vec<(String, String)>,
) -> Result<String, String> {
    let Some(raw) = non_blank(field(entry, "key")) else { return Err("each repos entry needs a non-empty string key".to_owned()) };
    let key = js_trim(raw);
    if key == "primary" {
        return Err("repos entry key \"primary\" is reserved (it always means repoPath)".to_owned());
    }
    if !key_charset_ok(key) {
        return Err(format!("repos entry key \"{key}\" must match [A-Za-z0-9._-]+ — it is used as a filesystem path segment for the worktree axis, so slashes, backslashes, and other special characters are rejected"));
    }
    if key == "." || key == ".." {
        return Err(format!("repos entry key \"{key}\" is reserved — a filesystem path segment cannot be \".\" or \"..\""));
    }
    if has_stale_aside_suffix(key) && !existing.contains(key) {
        return Err(format!("repos entry key \"{key}\" looks like a renamed-aside stale worktree leftover (matches the .stale-<ts> suffix) — this shape is reserved to avoid colliding with that leftover-detection machinery"));
    }
    if is_task_key_shape(key) && !existing.contains(key) {
        return Err(format!("repos entry key \"{key}\" matches the shape of a task worktree key (12 hex characters) — this shape is reserved to avoid colliding with a primary task's worktree directory"));
    }
    if seen.contains(key) {
        return Err(format!("repos entry key \"{key}\" is duplicated — keys must be unique"));
    }
    let fold = key.to_ascii_lowercase();
    match folds.iter().find(|(f, _)| *f == fold) {
        Some((_, partner)) => {
            if !(existing.contains(key) && existing.contains(partner.as_str())) {
                return Err(format!("repos entry key \"{key}\" differs only in case from entry key \"{partner}\" — case-only-distinct keys are rejected (they would collide on a case-insensitive filesystem, e.g. the win32 worktree axis dir)"));
            }
        }
        None => folds.push((fold, key.to_owned())),
    }
    Ok(key.to_owned())
}

pub fn validate_repo_registry(input: &Value, ctx: &RegistryContext<'_>, host: Host<'_>, probe: &dyn PathProbe) -> Result<Registry, String> {
    let Some(entries) = input.as_array() else { return Err("repos must be an array".to_owned()) };
    let repo_key = comparison_key(&canonicalize_existing_path(probe, ctx.repo_path));
    let vault_key =
        if ctx.vault_path.is_empty() { String::new() } else { comparison_key(&canonicalize_existing_path(probe, ctx.vault_path)) };
    let (mut seen_keys, mut seen_paths): (HashSet<String>, HashSet<String>) = Default::default();
    let mut folds: Vec<(String, String)> = Vec::new();
    let (mut out, mut warnings) = (Vec::new(), Vec::new());
    for raw in entries {
        if !(raw.is_object() || raw.is_array()) {
            return Err("each repos entry must be an object with key + path".to_owned());
        }
        let key = checked_key(raw, ctx.existing_keys, &seen_keys, &mut folds)?;
        let Some(path) = non_blank(field(raw, "path")) else { return Err(format!("repos entry \"{key}\" needs a non-empty string path")) };
        let expanded = expand_tilde(path, host.home, WINDOWS);
        if !node_is_absolute(&expanded, WINDOWS) {
            return Err(format!("repos entry \"{key}\" path must be absolute: {expanded}"));
        }
        if !probe.is_git_repo(&expanded) {
            return Err(format!("repos entry \"{key}\" path is not an existing git repository: {expanded}"));
        }
        let canonical = canonicalize_existing_path(probe, &expanded);
        let path_key = comparison_key(&canonical);
        if path_key == repo_key {
            return Err(format!("repos entry \"{key}\" path aliases the project's primary repoPath — give it a distinct repo or drop it (use the reserved \"primary\" key implicitly instead)"));
        }
        if !vault_key.is_empty() && path_key == vault_key {
            return Err(format!("repos entry \"{key}\" path aliases the project's vaultPath"));
        }
        if seen_paths.contains(&path_key) {
            return Err(format!("repos entry \"{key}\" path duplicates another registry entry's path: {canonical}"));
        }
        let gate = command_field(raw, &key, "gateCommand", "gate", &mut warnings)?;
        let no_gate = match field(raw, "noGateByDesign") {
            None => None,
            Some(Value::Bool(b)) => Some(*b),
            Some(_) => return Err(format!("repos entry \"{key}\" noGateByDesign must be a boolean when given")),
        };
        let landing = command_field(raw, &key, "ungatedLandingCheckCommand", "check", &mut warnings)?;
        seen_keys.insert(key.clone());
        seen_paths.insert(path_key);
        let mut entry = Map::new();
        entry.insert("key".into(), Value::String(key));
        entry.insert("path".into(), Value::String(canonical));
        if let Some(g) = gate {
            entry.insert("gateCommand".into(), Value::String(g));
        }
        if let Some(b) = no_gate {
            entry.insert("noGateByDesign".into(), Value::Bool(b));
        }
        if let Some(l) = landing {
            entry.insert("ungatedLandingCheckCommand".into(), Value::String(l));
        }
        out.push(Value::Object(entry));
    }
    Ok(Registry { value: out, warnings })
}

/// Which keys a registry edit added, removed or changed, each list sorted as JavaScript sorts strings (UTF-16 code units).
#[derive(Debug, Default, PartialEq)]
pub struct RegistryDiff {
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub updated: Vec<String>,
}

fn by_key(entries: &[Value]) -> Vec<(String, &Value)> {
    let mut map: Vec<(String, &Value)> = Vec::new();
    for e in entries {
        let key = e.get("key").and_then(Value::as_str).unwrap_or_default().to_owned();
        match map.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = e,
            None => map.push((key, e)),
        }
    }
    map
}

fn utf16_sorted(mut keys: Vec<String>) -> Vec<String> {
    keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    keys
}

pub fn diff_repo_registry(before: &[Value], after: &[Value]) -> RegistryDiff {
    let (b, a) = (by_key(before), by_key(after));
    let mut diff = RegistryDiff::default();
    for (key, entry) in &a {
        match b.iter().find(|(k, _)| k == key) {
            None => diff.added.push(key.clone()),
            Some((_, prior)) if prior.to_string() != entry.to_string() => diff.updated.push(key.clone()),
            Some(_) => {}
        }
    }
    diff.removed = b.iter().filter(|(k, _)| !a.iter().any(|(ak, _)| ak == k)).map(|(k, _)| k.clone()).collect();
    RegistryDiff { added: utf16_sorted(diff.added), removed: utf16_sorted(diff.removed), updated: utf16_sorted(diff.updated) }
}

/// The nudge a live manager or Lead gets after a real registry change. `project_name` is set for a Lead, whose session spans projects.
pub fn compose_repo_registry_change_note(diff: &RegistryDiff, project_name: Option<&str>) -> String {
    let fmt = |keys: &[String]| keys.iter().map(|k| format!("`{k}`")).collect::<Vec<_>>().join(", ");
    let mut parts = Vec::new();
    if !diff.added.is_empty() {
        parts.push(format!("added: {}", fmt(&diff.added)));
    }
    if !diff.removed.is_empty() {
        parts.push(format!("removed: {}", fmt(&diff.removed)));
    }
    if !diff.updated.is_empty() {
        parts.push(format!("reconfigured (path/gateCommand/noGateByDesign/ungatedLandingCheckCommand changed): {}", fmt(&diff.updated)));
    }
    let summary = if parts.is_empty() { "its entries were updated".to_owned() } else { parts.join("; ") };
    let scope = project_name.filter(|n| !n.is_empty()).map_or_else(|| "This project's".to_owned(), |n| format!("Project \"{n}\"'s"));
    format!("[loom:repo-registry-changed] {scope} repo registry changed ({summary}). Cards are routed to a repo at CREATION time via `repoKey` (tasks_create/tasks_update); a card with no repoKey targets `primary`. A removed key can no longer be targeted — a card still carrying one will 400 at write time, so re-route or hold anything you were about to file at a removed key. A reconfigured key's new path/gate/gateless-declaration applies to any card routed there going forward.")
}

#[cfg(test)]
mod tests;

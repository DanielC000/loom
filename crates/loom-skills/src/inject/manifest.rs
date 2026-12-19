//! `.loom-skills.json`: which skill names each session injected into a working directory's skills directory. The file lives in the repo or
//! worktree and can be committed, so every entry is untrusted: it flows into a delete. TS: `skills/inject.ts` 419 to 561.

use std::fs;
use std::path::Path;

use serde_json::{json, Value};

use super::ordered::{js_entries, to_json_object, Ordered};
use crate::text::is_valid_skill_name;

pub(crate) const MANIFEST: &str = ".loom-skills.json";

pub(crate) type Manifest = Ordered<Vec<String>>;

/// `isSafeManifestEntry`: the kebab-slug shape the store itself enforces, so no separator and never `.` or `..`.
pub(crate) fn is_safe_entry(n: &str) -> bool {
    is_valid_skill_name(n)
}

/// Keep the safe names of one session's record. A non-array value reads as empty rather than switching injection off for the session.
fn sanitize_entries(raw: &Value, context: &str) -> Vec<String> {
    let Some(items) = raw.as_array() else {
        tracing::warn!("[skills] manifest record for '{context}' is not an array; treating as empty");
        return Vec::new();
    };
    let mut safe = Vec::new();
    let mut dropped = 0usize;
    for item in items {
        match item.as_str().filter(|n| is_safe_entry(n)) {
            Some(n) => safe.push(n.to_owned()),
            None => dropped += 1,
        }
    }
    if dropped > 0 {
        tracing::warn!("[skills] dropped {dropped} invalid manifest entries for '{context}'");
    }
    safe
}

/// A missing file is a first run; a corrupt one is logged and read as empty (every existing directory then reads as the repo's own and is
/// left alone). A legacy array is adopted as `session_id`'s record. Every entry is validated before it is trusted.
pub(crate) fn read_manifest(path: &Path, session_id: &str) -> Manifest {
    let Ok(bytes) = fs::read(path) else { return Manifest::default() };
    let raw: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("[skills] ignoring corrupt manifest at {}: {e}", path.display());
            return Manifest::default();
        }
    };
    let mut out = Manifest::default();
    match &raw {
        Value::Array(_) => out.insert(session_id, sanitize_entries(&raw, session_id)),
        Value::Object(map) => {
            for (sid, names) in js_entries(map) {
                out.insert(sid, sanitize_entries(names, sid));
            }
        }
        _ => {}
    }
    out
}

pub(crate) fn manifest_json(m: &Manifest) -> Value {
    to_json_object(m, |names| json!(names))
}

#[cfg(test)]
mod tests;

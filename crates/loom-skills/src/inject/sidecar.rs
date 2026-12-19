//! `.loom-skills-fingerprints.json`: the per-directory facts injection keeps beside the manifest, under four reserved keys. A file a TS daemon
//! wrote reads exactly (a pre-`lastPlaced` per-session record is folded in once and never written back). TS: `skills/inject.ts` 208 to 344
//! and 563 to 693. Every value is untrusted and bounded: a bad one reads as "no record", which only ever keeps a copy, never deletes one.

use std::fs;
use std::path::Path;

use serde_json::{json, Map, Value};

use super::fingerprint::FINGERPRINT_MAX_LEN;
use super::manifest::is_safe_entry;
use super::ordered::{js_entries, to_json_object, Ordered};

pub(crate) const FINGERPRINTS_FILE: &str = ".loom-skills-fingerprints.json";
const PENDING_KEY: &str = "__pendingReclaim";
const LAST_PLACED_KEY: &str = "__lastPlaced";
const RELEASED_KEY: &str = "__released";
const READOPTED_KEY: &str = "__readopted";
pub(crate) const LAST_PLACED_MAX_FPS: usize = 8;
pub(crate) const PENDING_MAX: usize = 200;
const RELEASED_MAX: usize = 200;
const READOPTED_MAX: usize = 200;

/// Why a copy is no longer managed. `Modified`: a fingerprint was recorded and the disk no longer matches. `UnverifiableLegacy`: a dead claim
/// with no fingerprint ever recorded. `Abandoned`: Loom gave up verifying a shared-cwd orphan (the age bound or the cap), which is not a claim
/// that anyone edited it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseReason {
    Modified,
    UnverifiableLegacy,
    Abandoned,
}

impl ReleaseReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Modified => "modified",
            Self::UnverifiableLegacy => "unverifiable-legacy",
            Self::Abandoned => "abandoned",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        [Self::Modified, Self::UnverifiableLegacy, Self::Abandoned].into_iter().find(|r| r.as_str() == s)
    }
}

/// A shared-cwd dead-claim orphan still awaiting reclaim.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Pending {
    pub dead_fingerprints: Vec<String>,
    pub first_seen_at: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Released {
    pub reason: ReleaseReason,
    pub first_seen_at: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Readopted {
    pub first_seen_at: f64,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct Sidecar {
    pub pending: Ordered<Pending>,
    /// Name to the fingerprint(s) Loom itself recorded placing there: the one fact every overwrite and delete is gated on. A placement
    /// REPLACES it with a single element.
    pub last_placed: Ordered<Vec<String>>,
    pub released: Ordered<Released>,
    pub readopted: Ordered<Readopted>,
}

fn timestamp(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}

fn fingerprint(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.is_empty() && s.encode_utf16().count() <= FINGERPRINT_MAX_LEN).map(str::to_owned)
}

/// A non-empty list of valid fingerprints, duplicates dropped, at most [`LAST_PLACED_MAX_FPS`] kept.
fn last_placed_record(raw: &Value) -> Option<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for fp in raw.as_array()?.iter().filter_map(fingerprint) {
        if !out.contains(&fp) {
            out.push(fp);
        }
    }
    out.truncate(LAST_PLACED_MAX_FPS);
    (!out.is_empty()).then_some(out)
}

fn object_entries(raw: &Value) -> Vec<(&String, &Value)> {
    raw.as_object().map(js_entries).unwrap_or_default()
}

fn union_capped(existing: &[String], more: &[String]) -> Vec<String> {
    let mut out = existing.to_vec();
    for fp in more {
        if !out.contains(fp) {
            out.push(fp.clone());
        }
    }
    out.truncate(LAST_PLACED_MAX_FPS);
    out
}

fn read_pending(raw: &Value) -> Ordered<Pending> {
    let mut out = Ordered::default();
    for (name, rec) in object_entries(raw) {
        let (Some(fps), Some(at)) = (rec.get("deadFingerprints").and_then(Value::as_array), rec.get("firstSeenAt").and_then(timestamp))
        else {
            continue;
        };
        let mut dead_fingerprints: Vec<String> = Vec::new();
        for fp in fps.iter().filter_map(fingerprint) {
            if !dead_fingerprints.contains(&fp) {
                dead_fingerprints.push(fp);
            }
        }
        if is_safe_entry(name) && !dead_fingerprints.is_empty() {
            out.insert(name, Pending { dead_fingerprints, first_seen_at: at });
        }
    }
    out
}

fn read_released(raw: &Value) -> Ordered<Released> {
    let mut out = Ordered::default();
    for (name, rec) in object_entries(raw) {
        let reason = rec.get("reason").and_then(Value::as_str).and_then(ReleaseReason::parse);
        if let (true, Some(reason), Some(at)) = (is_safe_entry(name), reason, rec.get("firstSeenAt").and_then(timestamp)) {
            out.insert(name, Released { reason, first_seen_at: at });
        }
    }
    out
}

fn read_readopted(raw: &Value) -> Ordered<Readopted> {
    let mut out = Ordered::default();
    for (name, rec) in object_entries(raw) {
        if let (true, Some(at)) = (is_safe_entry(name), rec.get("firstSeenAt").and_then(timestamp)) {
            out.insert(name, Readopted { first_seen_at: at });
        }
    }
    out
}

/// Absent and corrupt both read as empty: the same fail-toward-keeping answer a missing entry gives. A key that is none of the four reserved
/// ones is a pre-`lastPlaced` per-session record: its fingerprints fold into `last_placed` and the key itself is never kept.
pub(crate) fn read_sidecar(path: &Path) -> Sidecar {
    let Ok(bytes) = fs::read(path) else { return Sidecar::default() };
    let raw: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("[skills] ignoring corrupt fingerprints file at {}: {e}", path.display());
            return Sidecar::default();
        }
    };
    let Some(top) = raw.as_object() else { return Sidecar::default() };
    let mut out = Sidecar::default();
    for (key, value) in js_entries(top) {
        match key.as_str() {
            PENDING_KEY => out.pending = read_pending(value),
            RELEASED_KEY => out.released = read_released(value),
            READOPTED_KEY => out.readopted = read_readopted(value),
            LAST_PLACED_KEY => {
                for (name, rec) in object_entries(value) {
                    if let (true, Some(fps)) = (is_safe_entry(name), last_placed_record(rec)) {
                        let merged = union_capped(out.last_placed.get(name).map_or(&[][..], Vec::as_slice), &fps);
                        out.last_placed.insert(name, merged);
                    }
                }
            }
            _ => {
                for (name, fp) in object_entries(value) {
                    if let (true, Some(fp)) = (is_safe_entry(name), fingerprint(fp)) {
                        let merged = union_capped(out.last_placed.get(name).map_or(&[][..], Vec::as_slice), &[fp]);
                        out.last_placed.insert(name, merged);
                    }
                }
            }
        }
    }
    out
}

fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n < 9_007_199_254_740_992.0 {
        json!(n as u64)
    } else {
        serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
    }
}

impl Sidecar {
    /// The on-disk shape, each reserved key omitted while its map is empty.
    pub(crate) fn to_json(&self) -> Value {
        let mut out = Map::new();
        if !self.pending.is_empty() {
            out.insert(
                PENDING_KEY.into(),
                to_json_object(&self.pending, |p| json!({"deadFingerprints": p.dead_fingerprints, "firstSeenAt": number(p.first_seen_at)})),
            );
        }
        if !self.last_placed.is_empty() {
            out.insert(LAST_PLACED_KEY.into(), to_json_object(&self.last_placed, |fps| json!(fps)));
        }
        if !self.released.is_empty() {
            out.insert(
                RELEASED_KEY.into(),
                to_json_object(&self.released, |r| json!({"reason": r.reason.as_str(), "firstSeenAt": number(r.first_seen_at)})),
            );
        }
        if !self.readopted.is_empty() {
            out.insert(READOPTED_KEY.into(), to_json_object(&self.readopted, |r| json!({"firstSeenAt": number(r.first_seen_at)})));
        }
        Value::Object(out)
    }

    /// Record that `name` is no longer managed. A repeat sighting keeps the original reason and `firstSeenAt`.
    pub(crate) fn record_released(&mut self, name: &str, reason: ReleaseReason, now: f64) {
        if !self.released.contains(name) {
            self.released.insert(name, Released { reason, first_seen_at: now });
        }
    }

    /// Clear a stale release the moment `name` is placed again or pruned. Logged, never silent.
    pub(crate) fn clear_released(&mut self, name: &str, cwd: &Path, how: &str) {
        if self.released.remove(name).is_some() {
            tracing::info!("[skills] '{name}' at {} is Loom-managed again ({how}) — cleared its released record", cwd.display());
        }
    }

    pub(crate) fn bound_released(&mut self) {
        drop_oldest(&mut self.released, RELEASED_MAX, |r| r.first_seen_at);
    }

    pub(crate) fn bound_readopted(&mut self) {
        drop_oldest(&mut self.readopted, READOPTED_MAX, |r| r.first_seen_at);
    }
}

/// Drop the oldest entries (by `firstSeenAt`, then name) beyond `cap`. Returns the dropped names.
pub(crate) fn drop_oldest<V>(map: &mut Ordered<V>, cap: usize, first_seen: impl Fn(&V) -> f64) -> Vec<String> {
    if map.len() <= cap {
        return Vec::new();
    }
    let mut keys = map.keys();
    keys.sort_by(|a, b| {
        let (fa, fb) = (map.get(a).map_or(0.0, &first_seen), map.get(b).map_or(0.0, &first_seen));
        fa.total_cmp(&fb).then_with(|| a.cmp(b))
    });
    let dropped: Vec<String> = keys.into_iter().take(map.len() - cap).collect();
    for k in &dropped {
        map.remove(k);
    }
    dropped
}

#[cfg(test)]
mod tests;

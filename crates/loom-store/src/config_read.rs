//! Reads a stored config override blob without letting one bad field fail the rest.
//!
//! TS casts the stored JSON and reads it, so a hand-edited or legacy field of the wrong type only affects the code
//! that reads that field. Typed deserialisation here is all-or-nothing, so the read removes what serde rejects, in
//! place and with its siblings, until the rest deserialises:
//!
//! - a wrong value is dropped (it resolves to its default) and only that value is named in `bad_keys`, by dotted path;
//!   a valid value is never touched, whatever else in the blob is wrong;
//! - a containing struct is kept with that value defaulted when the value was optional, and dropped only when what is
//!   left no longer deserialises, i.e. a REQUIRED field of it is itself wrong or missing (`alertWebhook` without a
//!   readable `events`, `tls` without a `keyPath`). TS keeps such a struct half-read; that divergence is in
//!   `docs/cutover-notes.md`;
//! - a blob that is not a JSON object reads as the default and is named `<root>`.
//!
//! The original text is returned untouched so a write that starts from it keeps the bad field until a human overwrites
//! it. No durable event is filed: TS files none for an unreadable field either (it only exposes the boolean
//! `isPlatformConfigCorrupt`). The key list is logged, once per distinct (scope, stored text), so a polled config does
//! not flood the log.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, OnceLock};

use rusqlite::{Connection, Transaction};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::config_history::{record_change, Scope};
use crate::repo::in_tx;
use crate::StoreError;

pub(crate) const ROOT_KEY: &str = "<root>";
/// Distinct bad blobs remembered for the warn-once; the set is cleared when it fills, so a long run cannot grow it.
const WARNED_CAP: usize = 256;

#[derive(Debug, Clone)]
pub struct ConfigRead<T> {
    pub typed: T,
    /// The stored text exactly as read; `"{}"` when no row exists.
    pub raw: String,
    /// Dotted paths of the leaves (or structs, or `<root>`) that could not be read.
    pub bad_keys: Vec<String>,
}

pub(crate) fn read_config<T: DeserializeOwned + Default>(stored: Option<String>, scope: &str) -> ConfigRead<T> {
    let raw = stored.unwrap_or_else(|| "{}".into());
    let text = if raw.is_empty() { "{}" } else { raw.as_str() };
    let (typed, bad_keys) = match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(map)) => typed_fields::<T>(map),
        _ => (T::default(), vec![ROOT_KEY.to_owned()]),
    };
    if !bad_keys.is_empty() && first_sighting(scope, text) {
        tracing::warn!(scope, keys = ?bad_keys, "stored config has fields that cannot be read; reading them as unset");
    }
    ConfigRead { typed, raw, bad_keys }
}

/// The stored text as a JSON object (`''` reads as `{}`), or `None` when it is not one: a corrupt blob that a write must
/// refuse to build on.
pub(crate) fn stored_object(text: &str) -> Option<Map<String, Value>> {
    match serde_json::from_str::<Value>(if text.is_empty() { "{}" } else { text }) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

/// What a replace closure sees: the stored config as an untyped object, so a field this build cannot type survives a
/// merge, with retired keys already stripped. Merge, validate and echo-check against it, never against anything read
/// before the transaction.
#[derive(Debug, Clone)]
pub struct Before {
    pub config: Value,
}

/// What a config replace did. `R` is the caller's own refusal, `Q` what its `post` step returned.
#[derive(Debug, Clone, PartialEq)]
pub enum ConfigReplace<R, Q = ()> {
    /// Written and recorded (when something changed); the config before (retired keys stripped) and the one re-read
    /// after the write, both objects, and what `post` returned.
    Replaced {
        before: Value,
        after: Value,
        out: Q,
    },
    NotFound,
    /// The stored blob is not a JSON object. Replacing it would silently reset every field, so nothing was written.
    Corrupt,
    /// The caller's closure refused; nothing was written.
    Refused(R),
}

/// Where one config blob lives. The platform has one row that may be absent; a project's row must exist.
pub(crate) struct Slot<'a> {
    pub scope: Scope<'a>,
    pub load: &'a dyn Fn(&Transaction<'_>) -> Result<Option<String>, StoreError>,
    pub store: &'a dyn Fn(&Transaction<'_>, &str) -> Result<(), StoreError>,
    pub absent_is_empty: bool,
    pub strip: fn(Value) -> Value,
}

/// The one read-before, merge-and-validate (`f`), write, post-write step (`post`), read-after, record sequence of a
/// config PATCH (TS runs it synchronously), in ONE transaction: nothing can interleave, so `f` always sees the config
/// its result replaces and the history row records what really changed. `f` and `post` get the transaction for their own
/// reads and writes (resolving ids against other tables, re-keying a board); `post` also gets the old config and the
/// payload `f` computed. Neither may call back into the `Store`: its one DB thread is the one running them.
pub(crate) fn replace_in_tx<R, P, Q>(
    conn: &Connection,
    slot: &Slot<'_>,
    actor: &str,
    f: impl FnOnce(&Transaction<'_>, &Before) -> Result<(Value, P), R>,
    post: impl FnOnce(&Transaction<'_>, &Before, &Value, P) -> Result<Q, StoreError>,
) -> Result<ConfigReplace<R, Q>, StoreError> {
    in_tx(conn, |tx| replace_within(tx, slot, actor, f, post))
}

/// `replace_in_tx` for a caller that already holds the write transaction, so it can add writes of its own to the same one.
pub(crate) fn replace_within<R, P, Q>(
    tx: &Transaction<'_>,
    slot: &Slot<'_>,
    actor: &str,
    f: impl FnOnce(&Transaction<'_>, &Before) -> Result<(Value, P), R>,
    post: impl FnOnce(&Transaction<'_>, &Before, &Value, P) -> Result<Q, StoreError>,
) -> Result<ConfigReplace<R, Q>, StoreError> {
    let stored = match (slot.load)(tx)? {
        Some(text) => text,
        None if slot.absent_is_empty => "{}".to_owned(),
        None => return Ok(ConfigReplace::NotFound),
    };
    let Some(object) = stored_object(&stored) else { return Ok(ConfigReplace::Corrupt) };
    let before = Before { config: (slot.strip)(Value::Object(object)) };
    let (next, payload) = match f(tx, &before) {
        Ok((next, payload)) => ((slot.strip)(next), payload),
        Err(refusal) => return Ok(ConfigReplace::Refused(refusal)),
    };
    (slot.store)(tx, &serde_json::to_string(&next)?)?;
    let out = post(tx, &before, &next, payload)?;
    let text = (slot.load)(tx)?.unwrap_or_else(|| "{}".to_owned());
    let after = (slot.strip)(serde_json::from_str(&text)?);
    record_change(tx, slot.scope, &before.config, &after, actor)?;
    Ok(ConfigReplace::Replaced { before: before.config, after, out })
}

fn first_sighting(scope: &str, text: &str) -> bool {
    static SEEN: OnceLock<Mutex<HashSet<u64>>> = OnceLock::new();
    let mut hasher = DefaultHasher::new();
    (scope, text).hash(&mut hasher);
    let Ok(mut seen) = SEEN.get_or_init(Default::default).lock() else { return true };
    if seen.len() >= WARNED_CAP {
        seen.clear();
    }
    seen.insert(hasher.finish())
}

/// Removes, in place and with their siblings, the values serde rejects one at a time until the blob deserialises.
/// A wrong value is removed and named; a struct missing a required field is removed and named unless a value inside
/// it was already named. Every pass removes one value, so the loop ends. Names use the ORIGINAL array indices, however
/// many earlier items were removed.
fn typed_fields<T: DeserializeOwned + Default>(map: Map<String, Value>) -> (T, Vec<String>) {
    let mut blob = Value::Object(map);
    let mut bad: Vec<String> = Vec::new();
    let mut originals = Originals::default();
    loop {
        match serde_path_to_error::deserialize::<_, T>(blob.clone()) {
            Ok(typed) => return (typed, bad),
            Err(err) => {
                let missing = err.inner().to_string().starts_with(MISSING_FIELD);
                let path: Vec<Seg> = err.path().iter().map_while(Seg::from).collect();
                let name = dotted(&originals.original_path(&path));
                if path.is_empty() || !remove_at(&mut blob, &path, &mut originals) {
                    return (T::default(), vec![ROOT_KEY.to_owned()]);
                }
                let covered = bad.iter().any(|b| b.starts_with(&format!("{name}.")) || b.starts_with(&format!("{name}[")));
                if !(missing && covered) {
                    bad.push(name);
                }
            }
        }
    }
}

/// The prefix serde_json gives a missing required field (pinned by a test).
const MISSING_FIELD: &str = "missing field";

#[derive(Clone)]
enum Seg {
    Key(String),
    Item(usize),
}

impl Seg {
    /// `None` for a segment that is neither a key nor an index (an enum variant, an unknown position).
    fn from(seg: &serde_path_to_error::Segment) -> Option<Self> {
        match seg {
            serde_path_to_error::Segment::Map { key } => Some(Self::Key(key.clone())),
            serde_path_to_error::Segment::Seq { index } => Some(Self::Item(*index)),
            _ => None,
        }
    }
}

fn dotted(path: &[Seg]) -> String {
    path.iter().fold(String::new(), |mut out, seg| {
        match seg {
            Seg::Key(k) if out.is_empty() => out.push_str(k),
            Seg::Key(k) => {
                out.push('.');
                out.push_str(k);
            }
            Seg::Item(i) => out.push_str(&format!("[{i}]")),
        }
        out
    })
}

/// For every array that lost an item, which original index each remaining item has. Keyed by the array's original path.
#[derive(Default)]
struct Originals(std::collections::HashMap<String, Vec<usize>>);

impl Originals {
    /// `path` as seen now, with every array index translated back to the index the item had in the stored blob.
    fn original_path(&self, path: &[Seg]) -> Vec<Seg> {
        let mut out: Vec<Seg> = Vec::new();
        for seg in path {
            out.push(match seg {
                Seg::Item(i) => Seg::Item(self.0.get(&dotted(&out)).and_then(|m| m.get(*i)).copied().unwrap_or(*i)),
                key => key.clone(),
            });
        }
        out
    }
}

/// Removes the value at `path`; false when the path leads nowhere.
fn remove_at(root: &mut Value, path: &[Seg], originals: &mut Originals) -> bool {
    let Some((last, parents)) = path.split_last() else { return false };
    let array_key = dotted(&originals.original_path(parents));
    let mut node = &mut *root;
    for seg in parents {
        let next = match (seg, node) {
            (Seg::Key(k), Value::Object(m)) => m.get_mut(k),
            (Seg::Item(i), Value::Array(a)) => a.get_mut(*i),
            _ => None,
        };
        let Some(next) = next else { return false };
        node = next;
    }
    match (last, node) {
        (Seg::Key(k), Value::Object(m)) => m.shift_remove(k).is_some(),
        (Seg::Item(i), Value::Array(a)) if *i < a.len() => {
            let map = originals.0.entry(array_key).or_insert_with(|| (0..a.len()).collect());
            map.remove(*i);
            a.remove(*i);
            true
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use loom_contract::config::{PlatformConfigOverride, ProjectConfigOverride};

    use super::*;

    fn read(text: &str) -> ConfigRead<ProjectConfigOverride> {
        read_config(Some(text.into()), "test")
    }

    fn sorted(mut keys: Vec<String>) -> Vec<String> {
        keys.sort();
        keys
    }

    #[test]
    fn a_clean_blob_reads_whole_and_names_nothing() {
        let r = read(r#"{"pty":{"cols":100},"docLint":true,"unknownKey":1}"#);
        assert!(r.bad_keys.is_empty());
        assert_eq!(r.typed.doc_lint, Some(true));
        assert_eq!(r.typed.pty.and_then(|p| p.cols).map(|n| n.0), Some(100.0));
    }

    #[test]
    fn wrong_typed_fields_are_dropped_one_by_one_and_the_rest_survive() {
        let text = r#"{"pty":{"cols":"80","rows":30},"docLint":1,"permission":{"mode":7,"deny":["a"]},"memory":{"topK":3}}"#;
        let r = read(text);
        assert_eq!(sorted(r.bad_keys.clone()), ["docLint", "permission.mode", "pty.cols"]);
        assert_eq!(r.typed.pty.as_ref().and_then(|p| p.rows).map(|n| n.0), Some(30.0));
        assert_eq!(r.typed.pty.and_then(|p| p.cols), None);
        assert_eq!(r.typed.doc_lint, None);
        assert_eq!(r.typed.permission.and_then(|p| p.deny), Some(vec!["a".to_owned()]));
        assert_eq!(r.typed.memory.and_then(|m| m.top_k).map(|n| n.0), Some(3.0));
        assert_eq!(r.raw, text);
    }

    /// Review finding: only the wrong leaf is named, the readable `url` is not blamed, and the webhook (whose `events`
    /// is required) is dropped as a whole because what is left would not deserialise.
    #[test]
    fn a_struct_with_a_wrong_required_leaf_is_dropped_and_only_that_leaf_is_named() {
        let r = read(r#"{"orchestration":{"gateCommand":"make","alertWebhook":{"url":"https://h/x","events":"merged"}}}"#);
        assert_eq!(r.bad_keys, ["orchestration.alertWebhook.events"]);
        let orchestration = r.typed.orchestration.unwrap();
        assert_eq!(orchestration.alert_webhook, None);
        assert_eq!(orchestration.gate_command.as_deref(), Some("make"));
    }

    #[test]
    fn a_missing_required_field_names_the_struct() {
        let r: ConfigRead<PlatformConfigOverride> =
            read_config(Some(r#"{"remoteAccess":{"enabled":true,"tls":{"certPath":"c.pem"}}}"#.into()), "test");
        assert_eq!(r.bad_keys, ["remoteAccess.tls"]);
        assert_eq!(r.typed.remote_access.as_ref().and_then(|a| a.enabled), Some(true));
        assert_eq!(r.typed.remote_access.and_then(|a| a.tls), None);
    }

    #[test]
    fn a_wrong_required_leaf_of_tls_is_named_alone() {
        let r: ConfigRead<PlatformConfigOverride> =
            read_config(Some(r#"{"remoteAccess":{"tls":{"certPath":"c.pem","keyPath":5}}}"#.into()), "test");
        assert_eq!(r.bad_keys, ["remoteAccess.tls.keyPath"]);
        assert_eq!(r.typed.remote_access.and_then(|a| a.tls), None);
    }

    #[test]
    fn a_wrong_optional_leaf_keeps_its_struct_with_that_leaf_defaulted() {
        let r = read(r#"{"orchestration":{"rotationMarkers":[{"token":"T","caseSensitive":"yes","note":"n"},{"token":"U"}]}}"#);
        assert_eq!(r.bad_keys, ["orchestration.rotationMarkers[0].caseSensitive"]);
        let markers = r.typed.orchestration.unwrap().rotation_markers.unwrap();
        assert_eq!(markers.len(), 2);
        let marker = &markers[0];
        assert_eq!((marker.token.as_str(), marker.case_sensitive, marker.note.as_deref()), ("T", None, Some("n")));
    }

    #[test]
    fn a_blob_that_is_not_an_object_reads_as_empty_and_says_so() {
        for text in ["[1]", "\"x\"", "null", "{not json"] {
            let r = read(text);
            assert_eq!(r.bad_keys, [ROOT_KEY], "{text}");
            assert_eq!(r.typed, ProjectConfigOverride::default());
            assert_eq!(r.raw, text);
        }
    }

    #[test]
    fn an_absent_or_empty_row_reads_as_an_empty_override() {
        let none: ConfigRead<PlatformConfigOverride> = read_config(None, "test");
        assert!(none.bad_keys.is_empty() && none.raw == "{}");
        assert!(read("").bad_keys.is_empty());
    }

    #[test]
    fn the_warning_is_logged_once_per_distinct_blob() {
        assert!(first_sighting("warn-once", r#"{"a":1}"#));
        assert!(!first_sighting("warn-once", r#"{"a":1}"#));
        assert!(first_sighting("warn-once", r#"{"a":2}"#));
        assert!(first_sighting("other-scope", r#"{"a":1}"#));
    }

    /// Review C1: a valid required `events` array is not blamed, and the webhook is kept, when an unrelated field is wrong.
    #[test]
    fn a_valid_webhook_survives_an_unrelated_wrong_field() {
        let r = read(r#"{"docLint":1,"orchestration":{"alertWebhook":{"url":"https://h/x","events":["merged"]}}}"#);
        assert_eq!(r.bad_keys, ["docLint"]);
        let webhook = r.typed.orchestration.unwrap().alert_webhook.unwrap().unwrap();
        assert_eq!((webhook.url.as_str(), webhook.events), ("https://h/x", vec!["merged".to_owned()]));
    }

    /// The loop keys on serde's "missing field" prefix; if serde_json rewords it this fails instead of the read quietly
    /// naming a sibling.
    #[test]
    fn serde_words_a_missing_field_with_the_prefix_the_read_keys_on() {
        let err = serde_json::from_value::<loom_contract::config::AlertWebhook>(serde_json::json!({"url": "u"})).unwrap_err();
        assert!(err.to_string().starts_with(MISSING_FIELD), "{err}");
    }

    /// Review round 3: names carry the ORIGINAL index, however many earlier items were removed.
    #[test]
    fn names_use_original_array_indices_after_earlier_removals() {
        let r = read(r#"{"orchestration":{"rotationMarkers":[{"token":1},{"note":"x"},{"token":"ok"}]}}"#);
        assert_eq!(r.bad_keys, ["orchestration.rotationMarkers[0].token", "orchestration.rotationMarkers[1]"]);
        assert_eq!(r.typed.orchestration.unwrap().rotation_markers.unwrap().len(), 1);
        let r: ConfigRead<PlatformConfigOverride> = read_config(Some(r#"{"mutedBrowserNotifications":["a",1,2,"b"]}"#.into()), "test");
        assert_eq!(r.bad_keys, ["mutedBrowserNotifications[1]", "mutedBrowserNotifications[2]"]);
        assert_eq!(r.typed.muted_browser_notifications, Some(vec!["a".to_owned(), "b".to_owned()]));
    }
}

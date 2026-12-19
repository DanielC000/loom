//! Bundled-profile customization: a field-level three-way merge of what the user has (`mine`), what Loom shipped when the user last synced
//! (`base`, the stored snapshot, or the shipped entry when there is none) and what Loom ships now (`shipped`). TS: `profiles/customization.ts`.
//!
//! Pure functions over facts the caller read, so the store runs them inside one transaction. The thirteen fields below are the whole
//! merge set; `name` is the identity key and is never merged (renaming un-bundles a profile). `capabilities` and `connections` are no longer
//! profile fields (card afe1bc90), so their equality branches in the reference are not ported.

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::agent::Profile;

use super::bundled::{bundled_profile_by_name, BundledProfile};

/// The merge set, in the order every answer lists it.
pub const MERGEABLE_PROFILE_FIELDS: [&str; 13] = [
    "role",
    "description",
    "allowDelta",
    "skills",
    "model",
    "icon",
    "browserTesting",
    "documentConversion",
    "restrictedTools",
    "noCommit",
    "vaultWrite",
    "harness",
    "codexProvider",
];

const ARRAY_FIELDS: [&str; 2] = ["allowDelta", "skills"];

/// A version's fields normalized to one shape, keyed in `MERGEABLE_PROFILE_FIELDS` order.
pub type Fields = Map<String, Value>;

/// A snapshot the reference would throw on (a 500 there): the text is what its thrown error says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotFault(pub String);

impl std::fmt::Display for SnapshotFault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// One field's three values: the entry of an update diff and of a merge conflict.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FieldMerge {
    pub field: String,
    pub mine: Value,
    pub base: Value,
    pub shipped: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MergeResult {
    pub clean: bool,
    pub merged: Fields,
    pub conflicts: Vec<FieldMerge>,
}

/// The two flags a read adds to a bundled profile (`bundled: true` is implied by there being any).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CustomizationState {
    pub customized: bool,
    pub update_available: bool,
}

/// How a user settles one conflicting field: wholesale, never a partial merge of one field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resolution {
    Mine,
    Shipped,
}

/// What adopting would do.
#[derive(Debug, Clone, PartialEq)]
pub enum AdoptPlan {
    NoUpdate,
    /// The conflicting fields with no usable choice, in conflict order. Nothing is written.
    Unresolved(Vec<String>),
    /// Every field's value to write; the snapshot then becomes the shipped entry.
    Apply(Fields),
}

/// The three normalized versions of one bundled-by-name profile.
#[derive(Debug, Clone)]
pub struct Versions {
    pub base: Fields,
    pub mine: Fields,
    pub shipped: Fields,
    pub shipped_entry: &'static BundledProfile,
}

fn or_default(source: Option<&Value>, default: Value) -> Value {
    match source {
        None | Some(Value::Null) => default,
        Some(value) => value.clone(),
    }
}

/// `normalizeFields` over a parsed snapshot: a missing or null member takes its default, a primitive or an array reads as all-missing (every
/// property of one is `undefined` in JavaScript), and only `null` itself throws.
pub fn normalize_value(source: &Value) -> Result<Fields, SnapshotFault> {
    let members = match source {
        Value::Null => return Err(SnapshotFault("Cannot read properties of null (reading 'role')".into())),
        Value::Object(members) => Some(members),
        _ => None,
    };
    let get = |key: &str| members.and_then(|m| m.get(key));
    let defaults = [
        ("role", Value::Null),
        ("description", json!("")),
        ("allowDelta", json!([])),
        ("skills", Value::Null),
        ("model", Value::Null),
        ("icon", Value::Null),
        ("browserTesting", Value::Bool(false)),
        ("documentConversion", Value::Bool(false)),
        ("restrictedTools", Value::Bool(false)),
        ("noCommit", Value::Bool(false)),
        ("vaultWrite", Value::Bool(false)),
        ("harness", json!("claude")),
        ("codexProvider", Value::Null),
    ];
    Ok(defaults.into_iter().map(|(key, default)| (key.to_owned(), or_default(get(key), default))).collect())
}

pub fn normalize_profile(profile: &Profile) -> Fields {
    normalize_value(&serde_json::to_value(profile).unwrap_or(Value::Null)).unwrap_or_default()
}

/// What every mergeable field of a bundled entry resolves to, a field the entry omits included: the value a reset writes (decision 11c3dc70: never
/// a bare spread of the entry, which would leave an omitted field as the user had it), and the shipped side of every comparison.
pub fn normalized_shipped_fields(entry: &BundledProfile) -> Fields {
    normalize_value(&serde_json::from_str(&entry.snapshot_json()).unwrap_or(Value::Null)).unwrap_or_default()
}

fn sorted_texts(items: &[Value]) -> Vec<String> {
    let mut texts: Vec<String> = items.iter().map(Value::to_string).collect();
    texts.sort();
    texts
}

/// Scalars are strict; the two list fields compare as multisets, so a reorder is no edit, and `null` (every skill) is distinct from `[]`;
/// a provider compares as an object whatever its key order.
pub fn field_equal(field: &str, a: &Value, b: &Value) -> bool {
    match (ARRAY_FIELDS.contains(&field), a, b) {
        (true, Value::Array(a), Value::Array(b)) => sorted_texts(a) == sorted_texts(b),
        _ => a == b,
    }
}

fn differs(field: &str, a: &Fields, b: &Fields) -> bool {
    !field_equal(field, &a[field], &b[field])
}

/// Apply Loom's change onto the user's edits, field by field:
/// mine == base takes shipped; else shipped == base keeps mine; else mine == shipped is that value; else a conflict (merged keeps mine).
pub fn merge_profile(base: &Fields, mine: &Fields, shipped: &Fields) -> MergeResult {
    let mut merged = Fields::new();
    let mut conflicts = Vec::new();
    for field in MERGEABLE_PROFILE_FIELDS {
        let (b, m, s) = (&base[field], &mine[field], &shipped[field]);
        let value = if field_equal(field, m, b) {
            s
        } else if field_equal(field, s, b) || field_equal(field, m, s) {
            m
        } else {
            conflicts.push(FieldMerge { field: field.to_owned(), mine: m.clone(), base: b.clone(), shipped: s.clone() });
            m
        };
        merged.insert(field.to_owned(), value.clone());
    }
    MergeResult { clean: conflicts.is_empty(), merged, conflicts }
}

/// `profileEqualsOwnBaseSnapshot`: whether `mine` equals its own stored snapshot on every merge field, whether or not its name is still bundled.
/// A missing or empty snapshot is `false` (read as customized), unlike [`versions`], which reads it as the shipped entry.
pub fn equals_own_snapshot(mine: &Profile, snapshot: Option<&str>) -> Result<bool, SnapshotFault> {
    let Some(text) = snapshot.filter(|text| !text.is_empty()) else { return Ok(false) };
    let base = normalize_value(&serde_json::from_str(text).map_err(|e| SnapshotFault(e.to_string()))?)?;
    let mine = normalize_profile(mine);
    Ok(MERGEABLE_PROFILE_FIELDS.iter().all(|f| !differs(f, &mine, &base)))
}

/// The three versions, or `None` when the profile's name is not a bundled one. A missing or empty snapshot reads as the shipped entry.
pub fn versions(mine: &Profile, snapshot: Option<&str>) -> Result<Option<Versions>, SnapshotFault> {
    let Some(entry) = bundled_profile_by_name(&mine.name) else { return Ok(None) };
    let shipped = normalized_shipped_fields(entry);
    let base = match snapshot.filter(|text| !text.is_empty()) {
        None => shipped.clone(),
        Some(text) => normalize_value(&serde_json::from_str(text).map_err(|e| SnapshotFault(e.to_string()))?)?,
    };
    Ok(Some(Versions { base, mine: normalize_profile(mine), shipped, shipped_entry: entry }))
}

impl Versions {
    pub fn state(&self) -> CustomizationState {
        CustomizationState {
            customized: MERGEABLE_PROFILE_FIELDS.iter().any(|f| differs(f, &self.mine, &self.base)),
            update_available: self.update_available(),
        }
    }

    pub fn update_available(&self) -> bool {
        MERGEABLE_PROFILE_FIELDS.iter().any(|f| differs(f, &self.base, &self.shipped))
    }

    pub fn merge_preview(&self) -> MergeResult {
        merge_profile(&self.base, &self.mine, &self.shipped)
    }

    /// What shipped changed since the user's last sync: each field where base and shipped differ.
    pub fn update_diff(&self) -> Vec<FieldMerge> {
        MERGEABLE_PROFILE_FIELDS
            .iter()
            .filter(|f| differs(f, &self.base, &self.shipped))
            .map(|f| FieldMerge {
                field: (*f).to_owned(),
                mine: self.mine[*f].clone(),
                base: self.base[*f].clone(),
                shipped: self.shipped[*f].clone(),
            })
            .collect()
    }

    /// The adopt decision: no update, the conflicts left without a choice, or every field's value to write.
    pub fn plan_adopt(&self, resolutions: &Map<String, Value>) -> AdoptPlan {
        if !self.update_available() {
            return AdoptPlan::NoUpdate;
        }
        let merge = self.merge_preview();
        let mut patch = merge.merged;
        let mut unresolved = Vec::new();
        for conflict in &merge.conflicts {
            match resolution(resolutions.get(&conflict.field)) {
                Some(Resolution::Shipped) => patch[&conflict.field] = conflict.shipped.clone(),
                Some(Resolution::Mine) => patch[&conflict.field] = conflict.mine.clone(),
                None => unresolved.push(conflict.field.clone()),
            }
        }
        if unresolved.is_empty() {
            AdoptPlan::Apply(patch)
        } else {
            AdoptPlan::Unresolved(unresolved)
        }
    }
}

fn resolution(choice: Option<&Value>) -> Option<Resolution> {
    match choice.and_then(Value::as_str) {
        Some("mine") => Some(Resolution::Mine),
        Some("shipped") => Some(Resolution::Shipped),
        _ => None,
    }
}

#[cfg(test)]
mod tests;

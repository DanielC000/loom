//! The bundled-profile customization reads and the two writes that follow it, reset and adopt. TS: `profiles/customization.ts` and
//! `resetProfileToBundled` over `db.getProfile` / `updateProfile` / `setProfileBaseSnapshot`.
//!
//! The three versions are pure contract work (`loom_contract::profile::customization`); this module only reads the row and its snapshot
//! together. Reset and adopt each do their whole read, refusal check, write and agent read in ONE transaction, so nothing can change between
//! the check and the write the way an `await` between them would allow.

use loom_contract::agent::{AgentListItem, CodexProvider, Profile};
use loom_contract::enums::{Harness, SessionRole};
use loom_contract::maybe::Maybe;
use loom_contract::profile::bundled::{bundled_profile_by_name, BundledProfile};
use loom_contract::profile::customization::{
    normalized_shipped_fields, versions, AdoptPlan, CustomizationState, Fields, SnapshotFault, Versions,
};
use loom_contract::profile::grant_reach::{profile_widenings_of, GrantFields};
use rusqlite::Connection;
use serde_json::{Map, Value};

use crate::profiles::{base_snapshot, get, list, set_base_snapshot, update, ProfilePatch};
use crate::repo::in_tx;
use crate::{agents, Store, StoreError};

/// A profile and its customization state; `None` for a profile whose name is not a bundled one.
#[derive(Debug, Clone, PartialEq)]
pub struct ProfileView {
    pub profile: Profile,
    pub state: Option<CustomizationState>,
}

/// A write that happened: the row as it was, as it is, its state after, and, only when the write widened a grant, every agent (for the reach).
#[derive(Debug, Clone)]
pub struct Written {
    pub before: Profile,
    pub after: Profile,
    pub state: CustomizationState,
    pub agents: Vec<AgentListItem>,
}

#[derive(Debug, Clone)]
pub enum ProfileAdopt {
    NotBundled,
    NoUpdate,
    Unresolved(Vec<String>),
    Adopted(Box<Written>),
}

fn snapshot_fault(fault: SnapshotFault) -> StoreError {
    StoreError::ProfileSnapshot(fault.0)
}

fn versions_of(conn: &Connection, profile: &Profile) -> Result<Option<Versions>, StoreError> {
    let snapshot = base_snapshot(conn, &profile.id)?;
    versions(profile, snapshot.as_deref()).map_err(snapshot_fault)
}

fn view(conn: &Connection, profile: Profile) -> Result<ProfileView, StoreError> {
    let state = versions_of(conn, &profile)?.map(|v| v.state());
    Ok(ProfileView { profile, state })
}

fn text(fields: &Fields, key: &str) -> Option<String> {
    fields.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn nullable_text(fields: &Fields, key: &str) -> Maybe<String> {
    text(fields, key).map_or(Maybe::Null, Maybe::Value)
}

fn flag(fields: &Fields, key: &str) -> Option<bool> {
    fields.get(key).and_then(Value::as_bool)
}

fn texts(value: Option<&Value>) -> Option<Vec<String>> {
    value.and_then(Value::as_array).map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

/// Every mergeable field written, from values that came out of a normalized `mine` or the shipped entry (so each is already well typed).
fn patch_of(fields: &Fields, name: Option<String>) -> ProfilePatch {
    ProfilePatch {
        name,
        role: text(fields, "role").map_or(Maybe::Null, |r| Maybe::Value(SessionRole::from(r.as_str()))),
        description: text(fields, "description"),
        allow_delta: texts(fields.get("allowDelta")),
        skills: texts(fields.get("skills")).map_or(Maybe::Null, Maybe::Value),
        model: nullable_text(fields, "model"),
        icon: nullable_text(fields, "icon"),
        browser_testing: flag(fields, "browserTesting"),
        document_conversion: flag(fields, "documentConversion"),
        vault_write: flag(fields, "vaultWrite"),
        restricted_tools: flag(fields, "restrictedTools"),
        no_commit: flag(fields, "noCommit"),
        harness: text(fields, "harness").map_or(Maybe::Absent, |h| Maybe::Value(Harness::from(h.as_str()))),
        codex_provider: match fields.get("codexProvider") {
            Some(Value::Null) | None => Maybe::Null,
            Some(provider) => serde_json::from_value::<CodexProvider>(provider.clone()).map_or(Maybe::Absent, Maybe::Value),
        },
    }
}

/// Writes `fields` over the row, advances the snapshot to the shipped entry, and reads back what the reach needs. Inside the caller's transaction.
fn write_over(
    conn: &Connection,
    before: Profile,
    fields: &Fields,
    name: Option<String>,
    entry: &BundledProfile,
) -> Result<Written, StoreError> {
    update(conn, &before.id, &patch_of(fields, name))?;
    set_base_snapshot(conn, &before.id, Some(&entry.snapshot_json()))?;
    let after = get(conn, &before.id)?.ok_or(StoreError::Invariant("a profile vanished inside its own transaction"))?;
    let state =
        versions_of(conn, &after)?.map(|v| v.state()).ok_or(StoreError::Invariant("a bundled profile lost its bundled name in a write"))?;
    let widened = !profile_widenings_of(&GrantFields::from(&before), &GrantFields::from(&after)).is_empty();
    let agents = if widened { agents::list_all(conn)? } else { Vec::new() };
    Ok(Written { before, after, state, agents })
}

fn reset(conn: &Connection, id: &str) -> Result<Option<Written>, StoreError> {
    in_tx(conn, |tx| {
        let Some(before) = get(tx, id)? else { return Ok(None) };
        let Some(entry) = bundled_profile_by_name(&before.name) else { return Ok(None) };
        write_over(tx, before, &normalized_shipped_fields(entry), Some(entry.name.to_owned()), entry).map(Some)
    })
}

fn adopt(conn: &Connection, id: &str, resolutions: &Map<String, Value>) -> Result<ProfileAdopt, StoreError> {
    in_tx(conn, |tx| {
        let Some(before) = get(tx, id)? else { return Ok(ProfileAdopt::NotBundled) };
        let Some(v) = versions_of(tx, &before)? else { return Ok(ProfileAdopt::NotBundled) };
        match v.plan_adopt(resolutions) {
            AdoptPlan::NoUpdate => Ok(ProfileAdopt::NoUpdate),
            AdoptPlan::Unresolved(fields) => Ok(ProfileAdopt::Unresolved(fields)),
            AdoptPlan::Apply(fields) => write_over(tx, before, &fields, None, v.shipped_entry).map(|w| ProfileAdopt::Adopted(Box::new(w))),
        }
    })
}

impl Store {
    /// Every profile with its state, the row and its snapshot read together.
    pub async fn profile_views(&self) -> Result<Vec<ProfileView>, StoreError> {
        self.call(|conn| list(conn)?.into_iter().map(|p| view(conn, p)).collect()).await
    }

    pub async fn profile_view(&self, id: String) -> Result<Option<ProfileView>, StoreError> {
        self.call(move |conn| get(conn, &id)?.map(|p| view(conn, p)).transpose()).await
    }

    /// The three versions of a bundled-by-name profile (`None` when the id is unknown or its name is not bundled), for the update diff and the
    /// merge preview.
    pub async fn profile_versions(&self, id: String) -> Result<Option<Versions>, StoreError> {
        self.call(move |conn| get(conn, &id)?.map(|p| versions_of(conn, &p)).transpose().map(Option::flatten)).await
    }

    /// Restores a bundled profile to its shipped fields and advances its snapshot; `None` when the id is unknown or not bundled (nothing written).
    pub async fn profile_reset_to_bundled(&self, id: String) -> Result<Option<Written>, StoreError> {
        self.call(move |conn| reset(conn, &id)).await
    }

    /// Adopts the shipped update. A refusal writes nothing.
    pub async fn profile_adopt_update(&self, id: String, resolutions: Map<String, Value>) -> Result<ProfileAdopt, StoreError> {
        self.call(move |conn| adopt(conn, &id, &resolutions)).await
    }
}

#[cfg(test)]
mod tests;

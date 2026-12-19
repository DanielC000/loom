//! The bundled profiles and their base snapshots. TS: `profiles/seed.ts` `seedDefaultProfiles`, `seedProfileBaseSnapshots`.
//!
//! The catalogue is `loom_contract::profile::bundled`; nothing is copied here. A profile is matched to its bundled entry by NAME.

use loom_contract::profile::bundled::{bundled_profile_by_name, bundled_profiles};
use rusqlite::Connection;

use crate::{migrate, profiles, StoreError};

/// The one bundled profile that only a dev install seeds: Platform-audit, the role `auditor` (`isDevOnlyPlatformLayerProfile`, card f437d4e9).
/// Platform-lead, whose role is `platform`, seeds everywhere.
fn dev_only(role: Option<&str>) -> bool {
    role == Some("auditor")
}

/// Insert every bundled profile whose name is absent. An existing row, customized or not, is skipped, never rewritten. Returns the names added.
pub(super) fn seed_default_profiles(conn: &Connection, dev: bool) -> Result<Vec<String>, StoreError> {
    let existing: Vec<String> = profiles::list(conn)?.into_iter().map(|p| p.name).collect();
    let mut seeded = Vec::new();
    for bundled in bundled_profiles() {
        if !dev && dev_only(bundled.role) {
            continue;
        }
        if existing.iter().any(|name| name == bundled.name) {
            continue;
        }
        profiles::insert(conn, &(*bundled).into_profile(migrate::new_id()))?;
        seeded.push(bundled.name.to_owned());
    }
    Ok(seeded)
}

/// Give every bundled-by-name profile with no base snapshot the current shipped one. A snapshot already there is never replaced; a
/// profile whose name is not bundled is skipped. Returns the names given one.
pub(super) fn seed_profile_base_snapshots(conn: &Connection) -> Result<Vec<String>, StoreError> {
    let mut seeded = Vec::new();
    for profile in profiles::list(conn)? {
        let Some(shipped) = bundled_profile_by_name(&profile.name) else { continue };
        if profiles::base_snapshot(conn, &profile.id)?.is_some() {
            continue;
        }
        profiles::set_base_snapshot(conn, &profile.id, Some(&shipped.snapshot_json()))?;
        seeded.push(profile.name);
    }
    Ok(seeded)
}

//! The dev-only reserved "Loom Platform" home, its two agents, and the two prompt migrations. TS: `platform/seed.ts` (`seedPlatformHome`,
//! `migratePlatformPrompts`, `refreshPlatformPromptsPristine`).
//!
//! The whole layer exists only under `LOOM_DEV`: without it nothing here writes. The home is found through `reserved_home::platform_home`.

use loom_contract::seed_text::seed_text;
use rusqlite::Connection;

use super::homes::{insert_home, last_profile_id_named, new_agent, refresh_pristine, reserved_home, PristineSpec};
use crate::agents::{self, AgentPatch};
use crate::commondir::Walks;
use crate::reserved_home::{platform_home, PLATFORM_MARKER, PLATFORM_NAMES};
use crate::time::iso_now;
use crate::{meta, repo, StoreError};

/// Seed the home and its Lead and Auditor agents, once, on a dev install. Does nothing when a home resolves (live or archived). Each agent is
/// bound to its bundled platform profile by name, or to none when that profile is missing. One transaction where TS makes separate writes.
pub(super) fn seed_platform_home(conn: &Connection, dev: bool, home: &str, walks: &Walks) -> Result<Vec<String>, StoreError> {
    if !dev || platform_home(conn)?.is_some() {
        return Ok(Vec::new());
    }
    repo::in_tx(conn, |tx| {
        let project = reserved_home(PLATFORM_NAMES[0], home);
        insert_home(tx, &project, PLATFORM_MARKER, walks)?;
        let mut seeded = vec![format!("project:{}", project.name)];
        for (position, spec) in seed_text().platform.agents.iter().enumerate() {
            let profile = last_profile_id_named(tx, &spec.profile_name)?;
            agents::insert(tx, &new_agent(&project.id, &spec.name, &spec.startup_prompt, position as i64, profile))?;
            seeded.push(format!("agent:{}", spec.name));
        }
        Ok(seeded)
    })
}

/// The one-shot refresh of an already-seeded agent whose prompt still carries the phase-gated NOTE (byte-identical to the old text) onto the
/// clean text. Runs once per home: with no platform home it stamps nothing and retries on a later dev boot; the stamp lands last, in the same
/// transaction as the rewrites, so a failed rewrite leaves no stamp. A customized or renamed agent is never touched. Returns the count rewritten.
pub(super) fn migrate_prompts(conn: &Connection) -> Result<usize, StoreError> {
    let text = &seed_text().platform;
    if meta::get(conn, &text.migration_key)?.is_some() {
        return Ok(0);
    }
    let Some(home) = platform_home(conn)? else { return Ok(0) };
    repo::in_tx(conn, |tx| {
        let mut migrated = 0;
        for agent in agents::list(tx, &home.id)? {
            let Some(refresh) = text.refresh.get(&agent.name) else { continue };
            if agent.startup_prompt != refresh.prior {
                continue;
            }
            agents::update(tx, &agent.id, &AgentPatch { startup_prompt: Some(refresh.clean.clone()), ..AgentPatch::default() })?;
            migrated += 1;
        }
        meta::set(tx, &text.migration_key, &iso_now())?;
        Ok(migrated)
    })
}

/// Move the platform home's pristine agents to their current prompt text (see `homes::refresh_pristine`). With no home (every non-dev install)
/// this does nothing.
pub(super) fn refresh_prompts_pristine(conn: &Connection) -> Result<Vec<String>, StoreError> {
    let Some(home) = platform_home(conn)? else { return Ok(Vec::new()) };
    let text = &seed_text().platform;
    let specs = [
        PristineSpec { agent_name: "Platform Lead", marker_key: None, current: &text.lead.current, prior: &text.lead.prior },
        PristineSpec { agent_name: "Platform Auditor", marker_key: None, current: &text.audit.current, prior: &text.audit.prior },
    ];
    refresh_pristine(conn, &home, &specs)
}

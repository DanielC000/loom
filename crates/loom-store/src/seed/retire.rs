//! The boot retirement of the Operator role (the "Elevated Operator", the `loom-operator` router). TS: `setup/retire-operator.ts`, decision 7f6c1cbb:
//! never delete a customized agent or profile; demote (profile role to none) instead.
//!
//! This file is the only place that names the retired role, its seeded agent and profile, and its config key. Every step is idempotent: a second run
//! changes nothing. The TS makes each write on its own; here the whole retirement is ONE transaction, so a failure part-way leaves the store as it
//! was and the next boot retries from clean (the end state of a run that succeeds is the same).

use std::collections::HashSet;

use loom_contract::agent::Profile;
use loom_contract::maybe::Maybe;
use loom_contract::profile::customization::equals_own_snapshot;
use rusqlite::Connection;
use serde::Serialize;

use super::homes::{migrated_key, seeded_agent};
use crate::profiles::ProfilePatch;
use crate::repo::in_tx;
use crate::reserved_home::setup_home;
use crate::{agents, meta, platform_config, profiles, StoreError};

/// The id marker the retired seeder stamped on its agent. Found by marker only: a name match would adopt a human's same-named agent.
const OPERATOR_MARKER: &str = "setup.operatorAgentId";
const OPERATOR_PROFILE_NAME: &str = "Elevated Operator";

const PROMPT_INTRO_FIRST: &str = "You are the **Elevated Operator** — a bounded operator a human spawns deliberately to act on THEIR CURRENT PROJECT's working tree: switch/create local branches, commit changes, write notes into that project's vault, and push its current branch to its own remote. You are confined to the one project you're started in; you can never reach another project, run host/deploy commands, send data to a webhook, edit Loom's bundled skills, create schedules, or spawn/elevate other sessions.";
const PROMPT_INTRO_SECOND: &str = "You are the **Elevated Operator** — a bounded, own-workspace-confined operator a human spawns deliberately to act on THEIR CURRENT PROJECT's working tree: switch/create local branches, commit changes, write notes into that project's vault, and push its current branch to its own remote. You are confined to the one project you're started in; you can never reach another project, run host/deploy commands, send data to a webhook, edit Loom's bundled skills, create schedules, or spawn/elevate other sessions.";
const PROMPT_OUTRO: &str = "Act only on the explicit task the human gives you this session. Confirm before an irreversible or ambiguous step. When you're done, say plainly what you changed (branch/commit/push/vault write) so the human can verify.";

/// Every startup prompt the retired seeder ever shipped, byte for byte.
fn shipped_prompts() -> [String; 2] {
    [format!("{PROMPT_INTRO_FIRST}\n\n{PROMPT_OUTRO}"), format!("{PROMPT_INTRO_SECOND}\n\n{PROMPT_OUTRO}")]
}

/// What one retirement did; `changed` is true when anything at all was, and drives the one boot log line.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetireOperatorResult {
    pub changed: bool,
    pub config_key_stripped: bool,
    pub sessions_demoted: usize,
    pub agent_deleted: bool,
    /// The seeded agent existed but was customized or had history, so it was kept.
    pub agent_kept: bool,
    pub profiles_deleted: usize,
    pub profiles_demoted: usize,
}

/// Still named as seeded AND still equal to its OWN seed snapshot, so a field a later default migration rewrote does not read as an edit. A
/// missing snapshot reads as customized (kept).
fn is_pristine_profile(conn: &Connection, profile: &Profile) -> Result<bool, StoreError> {
    if profile.name != OPERATOR_PROFILE_NAME {
        return Ok(false);
    }
    let snapshot = profiles::base_snapshot(conn, &profile.id)?;
    equals_own_snapshot(profile, snapshot.as_deref()).map_err(|fault| StoreError::ProfileSnapshot(fault.0))
}

/// The seeded agent is deleted only when its prompt is a shipped one, it is bound to the pristine seeded profile (or to none, or to one that no
/// longer exists), it has no session history and no endpoint. Anything else is kept.
fn retire_agent(conn: &Connection, result: &mut RetireOperatorResult) -> Result<(), StoreError> {
    let marked = match setup_home(conn)? {
        Some(home) => seeded_agent(conn, &home, OPERATOR_MARKER)?,
        None => None,
    };
    if let Some(agent) = marked {
        let bound = match &agent.profile_id {
            Some(id) => profiles::get(conn, id)?,
            None => None,
        };
        let profile_pristine = match &bound {
            Some(profile) => is_pristine_profile(conn, profile)?,
            None => true,
        };
        let prompt_pristine = shipped_prompts().contains(&agent.startup_prompt);
        let has_history = agents::count_unarchived_sessions(conn, &agent.id)? > 0;
        if prompt_pristine && profile_pristine && !has_history && !agent.endpoint {
            agents::delete_in(conn, &agent.id)?;
            result.agent_deleted = true;
        } else {
            result.agent_kept = true;
        }
    }
    Ok(())
}

/// Every profile still carrying the retired role: deleted when it is the pristine seeded rig and no surviving agent is bound to it, otherwise its
/// role is cleared and the user's profile is kept. Agents are read AFTER the agent step, so a just-deleted agent no longer pins its profile.
fn retire_profiles(conn: &Connection, result: &mut RetireOperatorResult) -> Result<(), StoreError> {
    let retired: HashSet<String> = profiles::ids_with_retired_operator_role(conn)?.into_iter().collect();
    if retired.is_empty() {
        return Ok(());
    }
    let bound: HashSet<String> = agents::list_all(conn)?.into_iter().filter_map(|item| item.agent.profile_id).collect();
    for profile in profiles::list(conn)? {
        if !retired.contains(&profile.id) {
            continue;
        }
        if is_pristine_profile(conn, &profile)? && !bound.contains(&profile.id) {
            profiles::delete(conn, &profile.id)?;
            result.profiles_deleted += 1;
        } else {
            profiles::update(conn, &profile.id, &ProfilePatch { role: Maybe::Null, ..ProfilePatch::default() })?;
            result.profiles_demoted += 1;
        }
    }
    Ok(())
}

pub(super) fn retire_operator_role(conn: &Connection) -> Result<RetireOperatorResult, StoreError> {
    in_tx(conn, |tx| {
        let config_key_stripped = platform_config::strip_retired_keys(tx)?;
        let sessions_demoted = profiles::retire_operator_session_roles(tx)?;
        let mut result = RetireOperatorResult { config_key_stripped, sessions_demoted, ..RetireOperatorResult::default() };
        let had_marker = meta::get(tx, OPERATOR_MARKER)?.is_some() || meta::get(tx, &migrated_key(OPERATOR_MARKER))?.is_some();
        retire_agent(tx, &mut result)?;
        if had_marker {
            meta::delete(tx, OPERATOR_MARKER)?;
            meta::delete(tx, &migrated_key(OPERATOR_MARKER))?;
        }
        retire_profiles(tx, &mut result)?;
        result.changed = result.config_key_stripped
            || result.sessions_demoted > 0
            || result.agent_deleted
            || result.agent_kept
            || had_marker
            || result.profiles_deleted > 0
            || result.profiles_demoted > 0;
        Ok(result)
    })
}

#[cfg(test)]
mod tests;

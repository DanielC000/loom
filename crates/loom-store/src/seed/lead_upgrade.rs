//! The boot upgrade of an existing non-dev install's setup-home operator to the full Platform Lead, and its one-time offer card. TS: `setup/seed.ts`
//! (`migrateSetupHomeToLead`, `fileLeadUpgradeOfferCardOnce`), decision be9cb999, card 02a608a9.
//!
//! A pristine Setup Assistant operator (the current or a prior shipped prompt) is rebound to the Lead profile and prompt. A customized one is never
//! rewritten: it gets ONE offer card, and the Lead marker is pinned onto it anyway so a later manual opt-in is not refused by the one-Lead guard.

use loom_contract::agent::Agent;
use loom_contract::maybe::Maybe;
use loom_contract::project::Project;
use loom_contract::seed_text::seed_text;
use rusqlite::Connection;

use super::homes::first_profile_id_named;
use super::setup::{card, landing_column, LEAD_AGENT_MARKER, LEAD_PROFILE, OPERATOR_NAME, SETUP_PROFILE};
use crate::agents::{self, AgentPatch};
use crate::repo::in_tx;
use crate::reserved_home::{binds_platform_role, resolve_home_lead_agent, setup_home};
use crate::time::{iso_now, millis_from_iso};
use crate::{meta, profiles, tasks, StoreError};

/// The one-shot: the upgrade ran (or had nothing to do). Stamped last.
pub(crate) const MIGRATION_MARKER: &str = "setup.platformLeadUpgradeApplied";
/// The one-shot: the offer card was filed. Never derived from the board, so a deleted card is not filed again.
pub(crate) const OFFER_MARKER: &str = "setup.platformLeadUpgradeOfferCardFiled";
const OFFER_TITLE: &str = "Upgrade Platform to a full Platform Lead";
const NO_AGENT_WARNING: &str = "[setup] platform-lead upgrade: no resolvable operator agent in the setup home; filed a generic offer card";

/// What the upgrade did, for the boot log.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct LeadUpgrade {
    pub migrated: bool,
    pub offered: bool,
}

fn is_set(conn: &Connection, key: &str) -> Result<bool, StoreError> {
    Ok(meta::get(conn, key)?.is_some_and(|stamp| !stamp.is_empty()))
}

fn pin_lead_marker(conn: &Connection, agent_id: &str) -> Result<(), StoreError> {
    if meta::get(conn, LEAD_AGENT_MARKER)?.as_deref() != Some(agent_id) {
        meta::set(conn, LEAD_AGENT_MARKER, agent_id)?;
    }
    Ok(())
}

fn is_pristine_assistant_prompt(prompt: &str) -> bool {
    let assistant = &seed_text().setup.assistant;
    prompt == assistant.current || assistant.prior.iter().any(|prior| prior == prompt)
}

/// The offer card body: the agent variant names the agent as it is NOW, the generic one when none could be identified.
pub(super) fn offer_body(agent_name: Option<&str>) -> String {
    let who = agent_name.map_or_else(|| "your workspace operator agent".to_owned(), |name| format!("\"{name}\""));
    let prompt = &seed_text().setup.lead.current;
    let steps = format!(
        "1. On the Agents page, rebind {who} to the \"{LEAD_PROFILE}\" profile.\n2. Replace its startup prompt with:\n\n{prompt}\n\n3. Click \"Start Platform\" to go live as the Lead."
    );
    let intro = "Platform can now run as a full, human-equivalent Platform Lead with cross-project capability \u{2014} not just the curated setup surface.";
    let outro = "This card is filed once; dismissing or deleting it won't bring it back.";
    match agent_name {
        Some(name) => format!(
            "{intro} Because your \"{name}\" agent's startup prompt has been customized, it was never auto-upgraded (an automatic rewrite would have overwritten what you wrote).\n\nTo opt in:\n{steps}\n\n{outro}"
        ),
        None => format!(
            "{intro} We couldn't identify your workspace operator agent (it may have been renamed or removed), so nothing was changed automatically.\n\nTo opt in:\n{steps}\n\n{outro}"
        ),
    }
}

/// Files the offer card once ever. The card and its marker are plain writes: the caller's transaction makes them land together.
fn file_offer_once(conn: &Connection, home: &Project, agent: Option<&Agent>) -> Result<bool, StoreError> {
    if is_set(conn, OFFER_MARKER)? {
        return Ok(false);
    }
    let now = iso_now();
    let position = millis_from_iso(&now).and_then(|ms| usize::try_from(ms).ok()).unwrap_or(0);
    let body = offer_body(agent.map(|a| a.name.as_str()));
    tasks::insert(conn, &card(&home.id, OFFER_TITLE, &body, &landing_column(&home.config)?, position, &now))?;
    meta::set(conn, OFFER_MARKER, &now)?;
    Ok(true)
}

/// The outcome, and whether it filed the generic card (the one that is logged once it has committed).
fn upgrade_operator(conn: &Connection, dev: bool) -> Result<(LeadUpgrade, bool), StoreError> {
    let Some(home) = setup_home(conn)? else { return Ok((LeadUpgrade::default(), false)) };
    let agent = match resolve_home_lead_agent(conn, dev)? {
        Some(lead) => Some(lead),
        None => agents::list(conn, &home.id)?.into_iter().find(|a| a.name == OPERATOR_NAME),
    };
    let mut done = LeadUpgrade::default();
    let mut generic = false;
    match &agent {
        None => {
            done.offered = file_offer_once(conn, &home, None)?;
            generic = done.offered;
        }
        Some(agent) if binds_platform_role(conn, agent)? => pin_lead_marker(conn, &agent.id)?,
        Some(agent) => {
            let profile = match &agent.profile_id {
                Some(id) => profiles::get(conn, id)?,
                None => None,
            };
            if profile.is_some_and(|p| p.name == SETUP_PROFILE) && is_pristine_assistant_prompt(&agent.startup_prompt) {
                let Some(lead_profile) = first_profile_id_named(conn, LEAD_PROFILE)? else { return Ok((LeadUpgrade::default(), false)) };
                let patch = AgentPatch {
                    profile_id: Maybe::Value(lead_profile),
                    startup_prompt: Some(seed_text().setup.lead.current.clone()),
                    ..AgentPatch::default()
                };
                agents::update(conn, &agent.id, &patch)?;
                pin_lead_marker(conn, &agent.id)?;
                done.migrated = true;
            } else {
                done.offered = file_offer_once(conn, &home, Some(agent))?;
                pin_lead_marker(conn, &agent.id)?;
            }
        }
    }
    meta::set(conn, MIGRATION_MARKER, &iso_now())?;
    Ok((done, generic))
}

/// Upgrades the setup home's operator once. Does nothing on a dev install or once stamped; with no home it stamps nothing (a later boot retries), and
/// the missing Lead profile bails before any write of its own for the same reason. The whole run is ONE transaction where TS makes separate writes,
/// the resolver's marker back-fill included.
pub(super) fn migrate_setup_home_to_lead(conn: &Connection, dev: bool) -> Result<LeadUpgrade, StoreError> {
    if dev || is_set(conn, MIGRATION_MARKER)? {
        return Ok(LeadUpgrade::default());
    }
    let (done, generic) = in_tx(conn, |tx| upgrade_operator(tx, dev))?;
    if generic {
        tracing::warn!("{NO_AGENT_WARNING}");
    }
    Ok(done)
}

#[cfg(test)]
mod tests;

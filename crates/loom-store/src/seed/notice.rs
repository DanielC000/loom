//! The one notice card about the credential-grant fan-out, filed on the reserved setup home. TS: `setup/seed.ts` (`credentialGrantFanoutNoticeBody`,
//! `fileCredentialGrantFanoutNoticeOnce`), card afe1bc90.
//!
//! The fan-out itself (`migrate/fanout.rs`) stores a summary and never depends on the home, so reach is right whether or not a home exists yet. This
//! files the card from that summary, once ever, under its own marker: a deleted or dismissed card is never re-filed.

use std::collections::HashMap;

use rusqlite::Connection;
use serde::Deserialize;
use serde_json::Value;

use super::setup::{card, landing_column};
use crate::migrate::CREDENTIAL_GRANT_FANOUT_SUMMARY_KEY;
use crate::repo::in_tx;
use crate::reserved_home::setup_home;
use crate::time::{iso_now, millis_from_iso};
use crate::{connections, meta, tasks, StoreError};

/// The one-shot marker: the notice card has been filed (or there was nothing to say).
pub(crate) const NOTICE_MARKER: &str = "setup.credentialGrantFanoutNoticeFiled";
const NOTICE_TITLE: &str = "Credential grants moved onto agents";

const INTRO: [&str; 7] = [
    "Credential grants (connections and capabilities) are now set per AGENT, not per profile. On this upgrade, every grant that a profile carried was copied onto each agent bound to that profile, so every existing agent keeps exactly the reach it had. Nothing was removed from the profile rows themselves; those fields are simply no longer read.",
    "",
    "What changes for you:",
    "- A NEW agent bound to one of these profiles no longer inherits the profile's grants. Grant a connection or capability on the agent itself (agent editor).",
    "- Agent-facing tools can no longer change these agents' roles; you can, in the agent editor.",
    "- The profile editor no longer shows connections or capabilities, and the profile API rejects them with an error naming the agent endpoint.",
    "",
];

const DROPPED_REASON: &str = "it is scoped to a different project than this agent, so it never had reach here.";
const STRIPPED_REASON: &str = "that connection is scoped to a different project than this agent, so it never supplied credentials here (the capability mounts exactly as before, without them).";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Summary {
    pub(super) profiles: Vec<ProfileEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProfileEntry {
    profile_name: String,
    orphaned: bool,
    profile_connections: Vec<String>,
    profile_capabilities: Vec<Grant>,
    agents: Vec<AgentEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    slug: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentEntry {
    agent_name: String,
    moved_connections: Vec<String>,
    moved_capabilities: Vec<Grant>,
    dropped_cross_project: Vec<Dropped>,
    #[serde(default)]
    stripped_capability_bindings: Vec<Stripped>,
    dangling: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Dropped {
    connection_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stripped {
    slug: String,
    connection_id: String,
}

/// `getCredentialGrantFanoutSummary`: the stored summary, or `None` when it is absent, empty, not JSON, not version 1 or has no profile list. A
/// summary of that shape whose entries are malformed is an error, as the reference throws while rendering it.
pub(super) fn read_summary(conn: &Connection) -> Result<Option<Summary>, StoreError> {
    let Some(raw) = meta::get(conn, CREDENTIAL_GRANT_FANOUT_SUMMARY_KEY)?.filter(|text| !text.is_empty()) else { return Ok(None) };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else { return Ok(None) };
    if value.get("v") != Some(&Value::from(1)) || !value.get("profiles").is_some_and(Value::is_array) {
        return Ok(None);
    }
    Ok(Some(serde_json::from_value(value)?))
}

fn grant_names(connections: &[String], capabilities: &[Grant], connection_name: &impl Fn(&str) -> String) -> Vec<String> {
    connections.iter().map(|id| connection_name(id.as_str())).chain(capabilities.iter().map(|g| g.slug.clone())).collect()
}

/// The card body for a stored summary: what moved, was dropped or orphaned per profile, then what changes for the user. `connection_name` maps a
/// connection id to what to show for it.
pub(super) fn notice_body(summary: &Summary, connection_name: impl Fn(&str) -> String) -> String {
    let mut lines: Vec<String> = INTRO.iter().map(|line| (*line).to_owned()).collect();
    for profile in &summary.profiles {
        lines.push(format!("## Profile \"{}\"", profile.profile_name));
        if profile.orphaned {
            let names = grant_names(&profile.profile_connections, &profile.profile_capabilities, &connection_name).join(", ");
            let names = if names.is_empty() { "none".to_owned() } else { names };
            lines.push(format!("- No agent is bound to this profile, so its grants ({names}) reached nobody and were not moved anywhere."));
        }
        for agent in &profile.agents {
            let moved = grant_names(&agent.moved_connections, &agent.moved_capabilities, &connection_name).join(", ");
            let moved = if moved.is_empty() { "nothing".to_owned() } else { moved };
            lines.push(format!("- Agent \"{}\": moved {moved}.", agent.agent_name));
            for dropped in &agent.dropped_cross_project {
                let name = connection_name(&dropped.connection_id);
                lines.push(format!("  - dropped connection {name}: {DROPPED_REASON}"));
            }
            for stripped in &agent.stripped_capability_bindings {
                let (slug, name) = (&stripped.slug, connection_name(&stripped.connection_id));
                lines.push(format!("  - capability \"{slug}\" kept, but its binding to connection {name} was removed: {STRIPPED_REASON}"));
            }
            for id in &agent.dangling {
                lines.push(format!("  - connection id {id} no longer exists; carried over unchanged (it cannot be used)."));
            }
        }
        lines.push(String::new());
    }
    lines.push("This card is filed once; dismissing or deleting it won't bring it back.".to_owned());
    lines.join("\n")
}

/// Files the notice once. No stored summary: nothing is stamped (the fan-out has not run). A summary with no profile: stamped, no card. A summary but
/// no setup home yet: nothing is stamped, so a later boot retries. The card and its marker land in one transaction. True iff a card was filed.
pub(super) fn file_credential_grant_notice_once(conn: &Connection) -> Result<bool, StoreError> {
    if meta::get(conn, NOTICE_MARKER)?.is_some_and(|stamp| !stamp.is_empty()) {
        return Ok(false);
    }
    let Some(summary) = read_summary(conn)? else { return Ok(false) };
    if summary.profiles.is_empty() {
        meta::set(conn, NOTICE_MARKER, &iso_now())?;
        return Ok(false);
    }
    let Some(home) = setup_home(conn)? else { return Ok(false) };
    let now = iso_now();
    let position = millis_from_iso(&now).and_then(|ms| usize::try_from(ms).ok()).unwrap_or(0);
    let names: HashMap<String, String> = connections::list(conn)?.into_iter().map(|c| (c.id, c.name)).collect();
    let body = notice_body(&summary, |id| names.get(id).cloned().unwrap_or_else(|| id.to_owned()));
    let task = card(&home.id, NOTICE_TITLE, &body, &landing_column(&home.config)?, position, &now);
    in_tx(conn, |tx| {
        tasks::insert(tx, &task)?;
        meta::set(tx, NOTICE_MARKER, &now)?;
        Ok(true)
    })
}

#[cfg(test)]
mod tests;

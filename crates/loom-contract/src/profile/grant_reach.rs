//! Who a profile write already reaches. TS: `shared/profileGrants.ts` (`addedProfileGrants`, `profileWideningsOf`, `agentsBoundToProfile`,
//! `profileGrantReachOf`) and `profiles/grantReach.ts` (decisions 3c4e0df6, be447b3f, 8fd36112).
//!
//! A profile is global, so a human grant (or a role change, or a relaxed `restrictedTools`) reaches every agent bound to it, in every project,
//! on that agent's NEXT session, never a live one. The reach is computed here from facts the caller read; the caller files the audit event
//! after the write, and for a delete computes the reach BEFORE the row is gone (decision 8fd36112).

use serde::Serialize;
use serde_json::{Map, Value};

use crate::agent::{AgentListItem, CodexProvider, Profile};
use crate::enums::{Harness, SessionRole};

use super::agent_guard::AGENT_FORBIDDEN_PROFILE_KEYS;
use super::validate::ValidProfile;

/// How many bound agents a reach lists before it truncates. `agentCount` stays exact.
pub const GRANT_REACH_AGENTS_CAP: usize = 50;

/// The slice of a profile the widening computation reads.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GrantFields {
    pub vault_write: bool,
    pub harness: Option<Harness>,
    pub browser_testing: bool,
    pub document_conversion: bool,
    pub allow_delta: Vec<String>,
    pub role: Option<SessionRole>,
    pub restricted_tools: bool,
    pub codex_provider: Option<CodexProvider>,
}

impl From<&Profile> for GrantFields {
    fn from(p: &Profile) -> Self {
        Self {
            vault_write: p.vault_write,
            harness: p.harness.clone(),
            browser_testing: p.browser_testing,
            document_conversion: p.document_conversion,
            allow_delta: p.allow_delta.clone(),
            role: p.role.clone(),
            restricted_tools: p.restricted_tools,
            codex_provider: p.codex_provider.clone(),
        }
    }
}

impl From<&ValidProfile> for GrantFields {
    fn from(p: &ValidProfile) -> Self {
        Self {
            vault_write: p.vault_write,
            harness: p.harness.clone(),
            browser_testing: p.browser_testing,
            document_conversion: p.document_conversion,
            allow_delta: p.allow_delta.clone(),
            role: p.role.clone(),
            restricted_tools: p.restricted_tools,
            codex_provider: p.codex_provider.clone(),
        }
    }
}

impl GrantFields {
    /// What a dangling `agent.profileId` resolves to once its profile is gone: every grant off, no role, no restriction. A deleted profile is
    /// itself a widening for `role` and `restrictedTools`, never for a grant key.
    ///
    /// This is the backstop `resolveProfile({startupPrompt: null}, null)` yields in TS (`shared/config.ts`), stated here once as a hand copy:
    /// there is no Rust `resolveProfile` to derive it from yet, and the test `the_delete_backstop_is_the_ts_observed_one` pins it.
    pub fn delete_backstop() -> Self {
        Self::default()
    }
}

fn is_default_harness(h: Option<&Harness>) -> bool {
    h.is_none_or(|h| *h == Harness::Claude)
}

/// A provider's identity for "is this new": the endpoint and connection, so a re-point is a grant and a re-save is not.
fn provider_key(p: Option<&CodexProvider>) -> String {
    p.map_or_else(String::new, |p| {
        format!("{}\0{}\0{}", p.id, p.base_url.as_deref().unwrap_or(""), p.connection_id.as_deref().unwrap_or(""))
    })
}

fn grant_added(key: &str, before: &GrantFields, after: &GrantFields) -> bool {
    match key {
        "allowDelta" => after.allow_delta.iter().any(|entry| !before.allow_delta.contains(entry)),
        "vaultWrite" => !before.vault_write && after.vault_write,
        "browserTesting" => !before.browser_testing && after.browser_testing,
        "documentConversion" => !before.document_conversion && after.document_conversion,
        "harness" => is_default_harness(before.harness.as_ref()) && !is_default_harness(after.harness.as_ref()),
        _ => after.codex_provider.is_some() && provider_key(before.codex_provider.as_ref()) != provider_key(after.codex_provider.as_ref()),
    }
}

/// Every key this edit widens, in order: each grant key (forbidden-key order), then `role`, then `restrictedTools`. `role`: ANY change is
/// reportable (direction is the reader's judgment); `restrictedTools`: only true to false.
pub fn profile_widenings_of(before: &GrantFields, after: &GrantFields) -> Vec<&'static str> {
    let mut keys: Vec<&'static str> = AGENT_FORBIDDEN_PROFILE_KEYS.into_iter().filter(|k| grant_added(k, before, after)).collect();
    if before.role != after.role {
        keys.push("role");
    }
    if before.restricted_tools && !after.restricted_tools {
        keys.push("restrictedTools");
    }
    keys
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundAgentRef {
    pub id: String,
    pub name: String,
    pub project_id: String,
    pub project_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RoleChange {
    pub from: Option<String>,
    pub to: Option<String>,
}

/// The reach of one widening write, as the response and the audit event both carry it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileGrantReach {
    pub added_keys: Vec<&'static str>,
    pub agent_count: usize,
    pub agents: Vec<BoundAgentRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_change: Option<RoleChange>,
}

/// The reach of the edit from `before` to `after` on profile `profile_id`, or `None` when it widened nothing (a rename, a revert, a re-save).
/// `agents` is every agent in every project; the profile binding is `agent.profileId` alone, and archived projects count (the grant goes live
/// again the moment one is restored).
pub fn profile_grant_reach(
    profile_id: &str,
    before: &GrantFields,
    after: &GrantFields,
    agents: &[AgentListItem],
) -> Option<ProfileGrantReach> {
    let added_keys = profile_widenings_of(before, after);
    if added_keys.is_empty() {
        return None;
    }
    let bound: Vec<BoundAgentRef> = agents
        .iter()
        .filter(|a| a.agent.profile_id.as_deref() == Some(profile_id))
        .map(|a| BoundAgentRef {
            id: a.agent.id.clone(),
            name: a.agent.name.clone(),
            project_id: a.agent.project_id.clone(),
            project_name: a.project_name.clone(),
        })
        .collect();
    let role_change = added_keys.contains(&"role").then(|| RoleChange {
        from: before.role.as_ref().map(|r| r.as_str().to_owned()),
        to: after.role.as_ref().map(|r| r.as_str().to_owned()),
    });
    let truncated = bound.len() > GRANT_REACH_AGENTS_CAP;
    Some(ProfileGrantReach {
        added_keys,
        agent_count: bound.len(),
        agents: bound.into_iter().take(GRANT_REACH_AGENTS_CAP).collect(),
        truncated: truncated.then_some(true),
        role_change,
    })
}

/// The setup surface's view of a reach (decision be447b3f): `agents` narrowed to live projects, `agentCount` left as the true total.
pub fn setup_visible_grant_reach(mut reach: ProfileGrantReach, live_project_ids: &[String]) -> ProfileGrantReach {
    reach.agents.retain(|a| live_project_ids.contains(&a.project_id));
    reach
}

/// Whether deleting `existing` widens anything, so a caller reads the agent list only when there is a reach to compute.
pub fn profile_delete_widens(existing: &Profile) -> bool {
    !profile_widenings_of(&GrantFields::from(existing), &GrantFields::delete_backstop()).is_empty()
}

/// The reach of deleting `existing`: its fields against the backstop. Compute this BEFORE the delete.
pub fn profile_delete_grant_reach(profile_id: &str, existing: &Profile, agents: &[AgentListItem]) -> Option<ProfileGrantReach> {
    profile_grant_reach(profile_id, &GrantFields::from(existing), &GrantFields::delete_backstop(), agents)
}

/// The OLD and NEW bound profile's widening fields, each side a dangling or cleared binding reading as [`GrantFields::delete_backstop`]
/// (decision 8b236b22). The one place a rebind resolves them.
pub fn rebind_widening_fields(old: Option<&Profile>, new: Option<&Profile>) -> (GrantFields, GrantFields) {
    let fields = |p: Option<&Profile>| p.map_or_else(GrantFields::delete_backstop, GrantFields::from);
    (fields(old), fields(new))
}

/// What one agent moving onto a different profile widens: the rebind twin of [`ProfileGrantReach`], which reaches exactly the one agent.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRebindReach {
    pub added_keys: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_change: Option<RoleChange>,
}

/// The reach of a rebind from `before` to `after`, or `None` when it widened nothing.
pub fn agent_rebind_reach(before: &GrantFields, after: &GrantFields) -> Option<AgentRebindReach> {
    let added_keys = profile_widenings_of(before, after);
    if added_keys.is_empty() {
        return None;
    }
    let role_change = added_keys.contains(&"role").then(|| RoleChange {
        from: before.role.as_ref().map(|r| r.as_str().to_owned()),
        to: after.role.as_ref().map(|r| r.as_str().to_owned()),
    });
    Some(AgentRebindReach { added_keys, role_change })
}

/// The `agent_profile_rebind` event detail: the agent, the write path, then the reach flattened.
pub fn agent_rebind_event_detail(agent_id: &str, agent_name: &str, project_id: &str, source: &str, reach: &AgentRebindReach) -> Value {
    let mut detail = Map::new();
    detail.insert("agentId".into(), Value::from(agent_id));
    detail.insert("agentName".into(), Value::from(agent_name));
    detail.insert("projectId".into(), Value::from(project_id));
    detail.insert("source".into(), Value::from(source));
    if let Ok(Value::Object(members)) = serde_json::to_value(reach) {
        detail.extend(members);
    }
    Value::Object(detail)
}

/// The `profile_grant_reach` event detail: the profile, the write path, then the reach flattened.
pub fn grant_reach_event_detail(profile_id: &str, profile_name: &str, source: &str, reach: &ProfileGrantReach) -> Value {
    let mut detail = Map::new();
    detail.insert("profileId".into(), Value::from(profile_id));
    detail.insert("profileName".into(), Value::from(profile_name));
    detail.insert("source".into(), Value::from(source));
    if let Ok(Value::Object(members)) = serde_json::to_value(reach) {
        detail.extend(members);
    }
    Value::Object(detail)
}

#[cfg(test)]
mod tests;

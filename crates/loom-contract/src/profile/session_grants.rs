//! What a SESSION mint may carry onto a role: the session-service half of the profile guards. TS: `profiles/validate.ts` 273 to 331
//! (`sessionSkillsForRole`, `lockedRoleSkillsDroppedReason`, `explicitRoleGrantCarryoverError`). Pure over facts the caller read.

use crate::agent::{CapabilityGrant, Profile};

use super::agent_guard::{carried_grants, forbidden_key_reason, is_locked_profile_role};
use super::codex_compat::is_transcript_root_deny_role;

/// The agent row's own credential grants: the only home of those grants (decision afe1bc90), so a diverging-role mint reads them too.
#[derive(Debug, Clone, Copy, Default)]
pub struct AgentGrants<'a> {
    pub connections: &'a [String],
    pub capabilities: &'a [CapabilityGrant],
}

/// Grants fanned out from a role-less profile; they keep the exemption they had before the migration (decision afe1bc90).
#[derive(Debug, Clone, Copy, Default)]
pub struct FanoutExempt<'a> {
    pub connections: &'a [String],
    pub capabilities: &'a [String],
}

fn credential_reason(kind: &str) -> &'static str {
    match kind {
        "connections" => "it grants access to real external secrets",
        _ => "a grant can launch a host process and bind egress via a P1 connection",
    }
}

fn carried_credentials(connections: usize, capabilities: usize) -> Vec<&'static str> {
    [("connections", connections), ("capabilities", capabilities)].into_iter().filter(|(_, n)| *n > 0).map(|(k, _)| k).collect()
}

fn described(kinds: &[&str]) -> String {
    kinds.iter().map(|k| format!("{k} ({})", credential_reason(k))).collect::<Vec<_>>().join(", ")
}

/// A skills subset withheld from a session, and whether it was.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionSkills {
    pub skills: Option<Vec<String>>,
    pub dropped: bool,
}

/// Decision 509176c8: a locked SESSION role never injects a skills subset that came from a profile whose OWN role differs (an explicit-role
/// divergence); it falls back to the locked-role trust-filtered deliver-all. An empty subset is no subset.
pub fn session_skills_for_role(session_role: Option<&str>, profile_role: Option<&str>, skills: Option<&[String]>) -> SessionSkills {
    let Some(subset) = skills.filter(|s| !s.is_empty()) else { return SessionSkills { skills: None, dropped: false } };
    let kept = || SessionSkills { skills: Some(subset.to_vec()), dropped: false };
    match session_role {
        Some(role) if is_locked_profile_role(role) && profile_role != Some(role) => SessionSkills { skills: None, dropped: true },
        _ => kept(),
    }
}

/// The audit reason for a `session_skills_for_role` drop, shared by every caller that records one.
pub fn locked_role_skills_dropped_reason(session_role: &str, profile_role: Option<&str>) -> String {
    format!(
        "an explicit-role divergence (session role \"{session_role}\" vs the bound profile's own role \"{}\") dropped this session's skills subset — it fell back to the locked-role trust-filtered deliver-all (record 509176c8)",
        profile_role.unwrap_or("null")
    )
}

/// Decision acd3c688: an explicit-role session MINT whose bound profile's own role differs must not carry a human-set grant onto the new role.
/// `harness` is exempt for a role that already gets claude's transcript-root deny; a role-less profile minted as `worker` is judged on the AGENT
/// ROW's own grants only (decisions caca806c, afe1bc90), minus the fan-out exemption.
pub fn explicit_role_grant_carryover_error(
    profile_role: Option<&str>,
    explicit_role: Option<&str>,
    existing: &Profile,
    agent_grants: AgentGrants<'_>,
    fanout_exempt: FanoutExempt<'_>,
) -> Option<String> {
    let explicit = explicit_role?;
    if profile_role == Some(explicit) {
        return None;
    }
    if profile_role.is_none() && explicit == "worker" {
        let connections = agent_grants.connections.iter().filter(|id| !fanout_exempt.connections.contains(id)).count();
        let capabilities = agent_grants.capabilities.iter().filter(|g| !fanout_exempt.capabilities.contains(&g.slug)).count();
        let carried = carried_credentials(connections, capabilities);
        return (!carried.is_empty()).then(|| {
            format!(
                "cannot spawn as role \"worker\": this agent carries its own human-set {} — ask the human to authorize this spawn, or remove the agent-level grant",
                described(&carried)
            )
        });
    }
    let profile_carried: Vec<&str> =
        carried_grants(existing).into_iter().filter(|key| !(*key == "harness" && is_transcript_root_deny_role(explicit))).collect();
    let agent_carried = carried_credentials(agent_grants.connections.len(), agent_grants.capabilities.len());
    if profile_carried.is_empty() && agent_carried.is_empty() {
        return None;
    }
    let mut parts = vec![described(&agent_carried)].into_iter().filter(|d| !d.is_empty()).collect::<Vec<_>>();
    if !profile_carried.is_empty() {
        parts.push(profile_carried.iter().map(|k| format!("{k} ({})", forbidden_key_reason(k))).collect::<Vec<_>>().join(", "));
    }
    Some(format!(
        "cannot spawn as role \"{explicit}\": the bound profile's own role is \"{}\" and it (or this agent) carries human-set {} — ask the human to authorize this spawn, or rebind a profile without them",
        profile_role.unwrap_or("null"),
        parts.join(", ")
    ))
}

#[cfg(test)]
mod tests;

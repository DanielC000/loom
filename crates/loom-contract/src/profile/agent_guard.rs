//! What an agent-facing tool may and may not do to a profile. TS: `profiles/validate.ts` 163 to 561 (`agentProfileKeyError`,
//! `agentAssignableProfileError`, the role-change carry-over refusals, `capabilityGrantBindingError`) and `shared/profileGrants.ts`.
//!
//! The human-only keys confer or select a real capability, so no agent MCP tool may write one (decisions 8c27ae8e, be8be211, 2ef54430).
//! Pure over facts the caller has read; the human REST routes never call these (human intent on a human-only surface is exempt).

use serde_json::Value;

use crate::agent::{AgentListItem, CapabilityGrant, Profile};
use crate::enums::{Harness, SessionRole};

use super::codex_compat::{codex_stdio_capability_reason, codex_stdio_offenders, CodexCompatInput};
use super::validate::PROFILE_ROLES;

/// Profile fields no agent-facing MCP tool may ever write, in the order the refusals report them.
pub const AGENT_FORBIDDEN_PROFILE_KEYS: [&str; 6] =
    ["vaultWrite", "harness", "browserTesting", "documentConversion", "allowDelta", "codexProvider"];

/// Each key's own reason: the generic "grants access to real external secrets" line was only ever true of the retired credential keys.
pub(super) fn forbidden_key_reason(key: &str) -> &'static str {
    match key {
        "vaultWrite" => "it grants write access into a human-reviewed vault corpus",
        "harness" => "it selects which vendor CLI binary a session spawns — the same trust class as gateCommand",
        "browserTesting" => "it launches a per-session browser-automation capability (arbitrary web navigation)",
        "documentConversion" => "it launches a host subprocess (markitdown) capability",
        "allowDelta" => {
            "an unreviewed entry (e.g. \"Bash(*)\") widens a rig's spawn permission allowlist — the same trust class as gateCommand"
        }
        _ => "it points the codex harness at a model endpoint billed to a stored Connection's API key — a spend surface",
    }
}

/// Every profile role except manager and worker: an elevated or untrusted-input-driven rig. Derived from the role set, so a role added
/// there is locked here until someone decides otherwise.
pub fn is_locked_profile_role(role: &str) -> bool {
    PROFILE_ROLES.contains(&role) && role != "manager" && role != "worker"
}

/// Refuses a RAW create/patch payload (never a merged one, so an unrelated patch to a profile that already carries a grant passes) that names a
/// human-only key. `None` when the payload is clean.
pub fn agent_profile_key_error(raw: &Value) -> Option<String> {
    let members = raw.as_object()?;
    AGENT_FORBIDDEN_PROFILE_KEYS.into_iter().find(|key| members.contains_key(*key)).map(|key| {
        format!("{key} may not be set via an agent MCP tool — {} (human-only, via the Profiles UI / REST)", forbidden_key_reason(key))
    })
}

/// Which human-only grants `existing` actually carries, in key order. Non-empty, not value-level: right for refusing a role change.
pub(super) fn carried_grants(existing: &Profile) -> Vec<&'static str> {
    let carried = |key: &str| match key {
        "vaultWrite" => existing.vault_write,
        "harness" => existing.harness.as_ref().is_some_and(|h| *h != Harness::Claude),
        "browserTesting" => existing.browser_testing,
        "documentConversion" => existing.document_conversion,
        "allowDelta" => !existing.allow_delta.is_empty(),
        _ => existing.codex_provider.is_some(),
    };
    AGENT_FORBIDDEN_PROFILE_KEYS.into_iter().filter(|k| carried(k)).collect()
}

/// Decision 05153988: an agent's role CHANGE must not carry a human-set capability onto the new role. Judged on the STORED profile.
pub fn role_change_capability_carryover_error(previous_role: Option<&str>, new_role: Option<&str>, existing: &Profile) -> Option<String> {
    if previous_role == new_role {
        return None;
    }
    let carried = carried_grants(existing);
    if carried.is_empty() {
        return None;
    }
    let described = carried.iter().map(|k| format!("{k} ({})", forbidden_key_reason(k))).collect::<Vec<_>>().join(", ");
    Some(format!("cannot change role: this profile carries human-set {described} — ask the human to change the role in the Profiles UI"))
}

/// Decision 509176c8: an agent may not set a non-empty explicit `skills` subset on a locked-role profile (it bypasses the locked-role skill-trust filter).
/// Checked on the RAW payload; clearing (null or empty) stays allowed.
pub fn agent_locked_role_skills_error(raw: &Value, resolved_role: Option<&str>) -> Option<String> {
    let role = resolved_role.filter(|r| is_locked_profile_role(r))?;
    raw.as_object()?.get("skills")?.as_array().filter(|s| !s.is_empty())?;
    Some(format!("skills may not be set to a non-empty subset via an agent MCP tool on a profile whose role is \"{role}\" (elevated/locked) — an explicit subset bypasses the locked-role skill-trust filter (record 509176c8), so a non-empty subset is human-only here too (via the Profiles UI / REST); clearing it (null/[]) is allowed"))
}

/// Decision 509176c8: a role change that never mentions `skills` must not carry a stored non-empty subset onto a newly locked role.
/// `merged_skills` is the post-patch value, so a same-call clear is allowed.
pub fn role_change_locked_skills_carryover_error(
    previous_role: Option<&str>,
    new_role: Option<&str>,
    merged_skills: Option<&[String]>,
) -> Option<String> {
    if previous_role == new_role {
        return None;
    }
    let role = new_role.filter(|r| is_locked_profile_role(r))?;
    merged_skills.filter(|s| !s.is_empty())?;
    Some(format!("cannot change role to \"{role}\": the resulting profile would carry a non-empty skills subset — that is human-only to set on an elevated/locked role (record 509176c8) — ask the human to change the role in the Profiles UI, or clear skills in the same patch"))
}

/// How a caller may widen who can bind a profile. Neither flag ever lifts the field checks; only `human_authorized` does, and only those.
#[derive(Debug, Clone, Copy, Default)]
pub struct AssignOpts {
    /// Genuine widening: only the Platform Lead administering its own elevated rigs.
    pub allow_elevated_roles: bool,
    /// The role axis was already checked by the caller's own narrower mechanism.
    pub skip_role_check: bool,
    /// One of the two bearer-guarded human-only REST routes that call the create/clone cores directly.
    pub human_authorized: bool,
}

/// Decision 3de74275: whether `profile` may be BOUND to an agent through an agent-facing tool. `browserTesting` is deliberately unchecked here.
pub fn agent_assignable_profile_error(profile: &Profile, opts: AssignOpts) -> Option<String> {
    if !opts.allow_elevated_roles && !opts.skip_role_check {
        if let Some(role) = profile.role.as_ref().map(SessionRole::as_str).filter(|r| is_locked_profile_role(r)) {
            return Some(format!("cannot assign profile: role \"{role}\" is elevated/locked — it may not be bound via this tool (human-only, via the Profiles UI / REST)"));
        }
    }
    if opts.human_authorized {
        return None;
    }
    let human_only = " — human-only, via the Profiles UI / REST";
    if profile.vault_write {
        return Some(format!("cannot assign profile: it carries vaultWrite (write access into a human-reviewed vault corpus){human_only}"));
    }
    if profile.document_conversion {
        return Some(format!("cannot assign profile: it carries documentConversion (launches a host markitdown subprocess){human_only}"));
    }
    if let Some(harness) = profile.harness.as_ref().filter(|h| **h != Harness::Claude) {
        return Some(format!(
            "cannot assign profile: it carries harness \"{}\" (selects a different vendor CLI binary — the same trust class as gateCommand){human_only}",
            harness.as_str()
        ));
    }
    if profile.codex_provider.is_some() {
        return Some(format!(
            "cannot assign profile: it carries a codexProvider (a model endpoint billed to a stored connection's key){human_only}"
        ));
    }
    if !profile.allow_delta.is_empty() {
        return Some(format!(
            "cannot assign profile: it carries a non-empty allowDelta (widens the rig's spawn permission allowlist — the same trust class as gateCommand){human_only}"
        ));
    }
    None
}

/// Decision 809ef37e: an oauth2 or ssh connection's secret can never resolve as a static env var, so binding one to a `requiresConnection`
/// capability grant is refused here rather than spawning a session credential-less. Names the FIRST offending grant. `requires_connection`
/// answers for a capability slug (`None`: unknown slug), `auth_scheme` for a connection id (`None`: no such connection).
pub fn capability_grant_binding_error(
    grants: &[CapabilityGrant],
    requires_connection: impl Fn(&str) -> Option<bool>,
    auth_scheme: impl Fn(&str) -> Option<String>,
) -> Option<String> {
    for grant in grants {
        let Some(connection_id) = grant.connection_id.as_deref().filter(|c| !c.is_empty()) else { continue };
        if requires_connection(&grant.slug) != Some(true) {
            continue;
        }
        let Some(scheme) = auth_scheme(connection_id) else { continue };
        let slug = &grant.slug;
        let message = match scheme.as_str() {
            "api-key" | "bearer" => continue,
            "oauth2" => format!("capability '{slug}' is bound to an oauth2 connection, which can't be statically injected at spawn — oauth2 connections refresh on use via the authenticated_request tool instead. Bind an api-key/bearer connection here, or drop the connectionId and use authenticated_request for oauth2 access."),
            "ssh" => format!("capability '{slug}' is bound to an ssh connection, which can't be statically injected at spawn — ssh connections are dispatched by Loom itself at call time, never a static env var. Bind an api-key/bearer connection here, or drop the connectionId."),
            other => format!("capability '{slug}' is bound to a connection whose auth scheme ('{other}') can't be statically injected at spawn. Bind an api-key/bearer connection here, or drop the connectionId."),
        };
        return Some(message);
    }
    None
}

/// Decision afe1bc90: an agent-level `capabilities` grant is stdio-shaped, codex mounts no stdio server, so a codex-profiled agent must not carry
/// one. `bound_harness` is the harness of the profile the agent will be bound to (`None`: no profile, or a dangling id).
pub fn agent_capabilities_codex_profile_error(capabilities: &[CapabilityGrant], bound_harness: Option<&Harness>) -> Option<String> {
    if bound_harness != Some(&Harness::Codex) || capabilities.is_empty() {
        return None;
    }
    let offending = codex_stdio_offenders(&CodexCompatInput { capabilities: capabilities.len(), ..CodexCompatInput::default() });
    Some(format!(
        "cannot grant capabilities to this agent: its bound profile runs the codex harness — {}",
        codex_stdio_capability_reason(&offending)
    ))
}

/// Flipping a profile onto codex while any agent bound to it carries its own capabilities would silently mount nothing (decision afe1bc90).
pub fn bound_agent_capabilities_codex_flip_error(
    agents: &[AgentListItem],
    profile_id: &str,
    previous_harness: Option<&Harness>,
    new_harness: Option<&Harness>,
) -> Option<String> {
    if new_harness != Some(&Harness::Codex) || previous_harness == Some(&Harness::Codex) {
        return None;
    }
    let carries = agents.iter().any(|a| a.agent.profile_id.as_deref() == Some(profile_id) && !a.agent.capabilities.is_empty());
    carries.then(|| "cannot switch this profile to the codex harness: at least one agent bound to it carries its own capabilities grant, and codex mounts no stdio capability servers — remove the agent-level capabilities first (agent editor)".to_owned())
}

#[cfg(test)]
mod tests;

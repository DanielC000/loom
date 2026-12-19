//! The refusals of a role or tool-restriction change under an agent that carries its own credential grant. TS: `profiles/validate.ts` 340 to 445
//! (`agentGrantWideningAxes`, `agentCredentialGrantRoleChangeOnRebindError`, `boundAgentCredentialGrantRoleChangeError`, decision caca806c).
//!
//! The grant lives on the agent row, so a change to the profile it is bound to puts that grant in a different trust context without either
//! profile's own fields carrying a grant. Both callers pass the resolved before/after fields; an unbound or deleted profile reads as
//! [`GrantFields::delete_backstop`].

use crate::agent::Agent;

use super::grant_reach::GrantFields;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WideningAxis {
    Role,
    RestrictedTools,
}

/// The two axes that moved: the resolved role changed, or `restrictedTools` went from true to false.
pub fn agent_grant_widening_axes(before: &GrantFields, after: &GrantFields) -> Vec<WideningAxis> {
    let mut axes = Vec::new();
    if before.role != after.role {
        axes.push(WideningAxis::Role);
    }
    if before.restricted_tools && !after.restricted_tools {
        axes.push(WideningAxis::RestrictedTools);
    }
    axes
}

fn role_text(fields: &GrantFields) -> &str {
    fields.role.as_ref().map_or("null", |r| r.as_str())
}

fn widened_context_clause(axes: &[WideningAxis], before: &GrantFields, after: &GrantFields) -> String {
    let mut parts = Vec::new();
    if axes.contains(&WideningAxis::Role) {
        parts.push(format!("change its resolved role from \"{}\" to \"{}\"", role_text(before), role_text(after)));
    }
    if axes.contains(&WideningAxis::RestrictedTools) {
        parts.push("remove its tool restriction (restrictedTools)".to_owned());
    }
    parts.join(" and ")
}

/// Which of the agent's own credential grants are non-empty, in the order the refusal names them.
fn carried_grants(agent: &Agent) -> Vec<&'static str> {
    let mut carried = Vec::new();
    if !agent.connections.is_empty() {
        carried.push("connections");
    }
    if !agent.capabilities.is_empty() {
        carried.push("capabilities");
    }
    carried
}

/// An agent-facing rebind refuses when the agent row carries a grant and the rebind changes the resolved role or removes `restrictedTools`.
pub fn agent_credential_grant_role_change_on_rebind_error(agent: &Agent, before: &GrantFields, after: &GrantFields) -> Option<String> {
    let axes = agent_grant_widening_axes(before, after);
    if axes.is_empty() {
        return None;
    }
    let carried = carried_grants(agent);
    if carried.is_empty() {
        return None;
    }
    Some(format!(
        "cannot rebind: this agent carries its own {} grant, and this rebind would {} — ask the human to rebind this agent's profile in the Profiles/Agents UI",
        carried.join(", "),
        widened_context_clause(&axes, before, after)
    ))
}

/// A profile edit refuses a role change or `restrictedTools` removal while ANY agent bound to it carries its own grant.
pub fn bound_agent_credential_grant_role_change_error(bound: &[Agent], before: &GrantFields, after: &GrantFields) -> Option<String> {
    let axes = agent_grant_widening_axes(before, after);
    if axes.is_empty() || bound.iter().all(|a| carried_grants(a).is_empty()) {
        return None;
    }
    let what = if axes.contains(&WideningAxis::Role) { "change role" } else { "remove the tool restriction" };
    Some(format!(
        "cannot {what}: at least one agent bound to this profile carries its own human-set connections/capabilities grant, and this change would {} — ask the human to do it in the Profiles UI",
        widened_context_clause(&axes, before, after)
    ))
}

/// Decision 8b236b22 (profiles/validate.ts:510): a rebind can strip `restrictedTools` without touching either profile's own fields. Refuses only
/// that direction (before restricted, after not); the caller applies it to the Setup and manager `agent_assign_profile` paths only.
pub fn agent_rebind_restricted_tools_widening_error(before: &GrantFields, after: &GrantFields) -> Option<String> {
    (before.restricted_tools && !after.restricted_tools).then(|| {
        "rebinding would remove this agent's tool restriction (restrictedTools); ask the human to do it in the Profiles UI".to_owned()
    })
}

#[cfg(test)]
mod tests;

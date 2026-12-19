use super::*;
use crate::agent::CapabilityGrant;
use crate::enums::SessionRole;
use serde_json::Value;

fn agent(connections: &[&str], capabilities: &[&str]) -> Agent {
    Agent {
        id: "a".into(),
        project_id: "p".into(),
        name: "A".into(),
        startup_prompt: String::new(),
        position: 0,
        profile_id: None,
        endpoint: false,
        io_schema: Value::Null,
        connections: connections.iter().map(|c| (*c).to_owned()).collect(),
        capabilities: capabilities.iter().map(|s| CapabilityGrant { slug: (*s).to_owned(), connection_id: None }).collect(),
    }
}

fn fields(role: Option<&str>, restricted: bool) -> GrantFields {
    GrantFields { role: role.map(SessionRole::from), restricted_tools: restricted, ..GrantFields::default() }
}

#[test]
fn the_axes_are_a_role_change_and_a_restriction_removed() {
    assert_eq!(agent_grant_widening_axes(&fields(None, false), &fields(Some("worker"), false)), [WideningAxis::Role]);
    assert_eq!(agent_grant_widening_axes(&fields(None, true), &fields(None, false)), [WideningAxis::RestrictedTools]);
    assert_eq!(
        agent_grant_widening_axes(&fields(Some("worker"), true), &fields(Some("manager"), false)),
        [WideningAxis::Role, WideningAxis::RestrictedTools]
    );
    assert!(agent_grant_widening_axes(&fields(None, false), &fields(None, true)).is_empty(), "adding a restriction narrows");
    assert!(agent_grant_widening_axes(&fields(Some("worker"), true), &fields(Some("worker"), true)).is_empty());
}

#[test]
fn a_rebind_under_a_carried_grant_is_refused_with_the_reference_text() {
    let refused = agent_credential_grant_role_change_on_rebind_error(
        &agent(&["c1"], &["slug"]),
        &fields(Some("worker"), false),
        &fields(None, false),
    );
    assert_eq!(
        refused.as_deref(),
        Some("cannot rebind: this agent carries its own connections, capabilities grant, and this rebind would change its resolved role from \"worker\" to \"null\" — ask the human to rebind this agent's profile in the Profiles/Agents UI")
    );
    let restricted = agent_credential_grant_role_change_on_rebind_error(&agent(&[], &["slug"]), &fields(None, true), &fields(None, false));
    assert_eq!(
        restricted.as_deref(),
        Some("cannot rebind: this agent carries its own capabilities grant, and this rebind would remove its tool restriction (restrictedTools) — ask the human to rebind this agent's profile in the Profiles/Agents UI")
    );
    let both = agent_credential_grant_role_change_on_rebind_error(
        &agent(&["c"], &[]),
        &fields(Some("worker"), true),
        &fields(Some("manager"), false),
    );
    assert!(both.unwrap_or_default().contains("from \"worker\" to \"manager\" and remove its tool restriction (restrictedTools)"));
}

#[test]
fn a_rebind_is_free_without_a_grant_or_without_a_widening_axis() {
    assert_eq!(
        agent_credential_grant_role_change_on_rebind_error(&agent(&[], &[]), &fields(Some("worker"), true), &fields(None, false)),
        None
    );
    assert_eq!(agent_credential_grant_role_change_on_rebind_error(&agent(&["c"], &[]), &fields(None, false), &fields(None, false)), None);
}

#[test]
fn a_profile_edit_is_refused_while_any_bound_agent_carries_a_grant() {
    let bound = [agent(&[], &[]), agent(&["c"], &[])];
    let role = bound_agent_credential_grant_role_change_error(&bound, &fields(Some("worker"), false), &fields(Some("manager"), false));
    assert_eq!(
        role.as_deref(),
        Some("cannot change role: at least one agent bound to this profile carries its own human-set connections/capabilities grant, and this change would change its resolved role from \"worker\" to \"manager\" — ask the human to do it in the Profiles UI")
    );
    let restriction = bound_agent_credential_grant_role_change_error(&bound, &fields(None, true), &fields(None, false));
    assert_eq!(
        restriction.as_deref(),
        Some("cannot remove the tool restriction: at least one agent bound to this profile carries its own human-set connections/capabilities grant, and this change would remove its tool restriction (restrictedTools) — ask the human to do it in the Profiles UI")
    );
}

#[test]
fn a_profile_edit_is_free_when_no_bound_agent_carries_a_grant_or_nothing_widens() {
    let plain = [agent(&[], &[])];
    assert_eq!(bound_agent_credential_grant_role_change_error(&plain, &fields(None, true), &fields(None, false)), None);
    assert_eq!(bound_agent_credential_grant_role_change_error(&[], &fields(None, true), &fields(None, false)), None);
    let carrying = [agent(&["c"], &[])];
    assert_eq!(bound_agent_credential_grant_role_change_error(&carrying, &fields(None, false), &fields(None, false)), None);
}

#[test]
fn only_the_removal_of_restricted_tools_is_a_widening_rebind() {
    let want = "rebinding would remove this agent's tool restriction (restrictedTools); ask the human to do it in the Profiles UI";
    assert_eq!(agent_rebind_restricted_tools_widening_error(&fields(None, true), &fields(None, false)), Some(want.to_owned()));
    assert_eq!(agent_rebind_restricted_tools_widening_error(&fields(None, true), &fields(None, true)), None, "kept");
    assert_eq!(agent_rebind_restricted_tools_widening_error(&fields(None, false), &fields(None, false)), None, "never restricted");
    assert_eq!(agent_rebind_restricted_tools_widening_error(&fields(None, false), &fields(None, true)), None, "narrowing is free");
    assert_eq!(
        agent_rebind_restricted_tools_widening_error(&fields(Some("worker"), true), &fields(Some("manager"), true)),
        None,
        "a role change alone is not this guard's axis"
    );
}

use super::*;
use crate::enums::Harness;

fn profile() -> Profile {
    Profile {
        id: "p".into(),
        name: "n".into(),
        role: None,
        description: String::new(),
        allow_delta: vec![],
        skills: None,
        model: None,
        icon: None,
        browser_testing: false,
        document_conversion: false,
        vault_write: false,
        restricted_tools: false,
        no_commit: false,
        harness: None,
        codex_provider: None,
    }
}

fn skills(names: &[&str]) -> Vec<String> {
    names.iter().map(|s| (*s).to_owned()).collect()
}

fn exempt<'a>(connections: &'a [String], capabilities: &'a [String]) -> FanoutExempt<'a> {
    FanoutExempt { connections, capabilities }
}

fn grant(slug: &str) -> CapabilityGrant {
    CapabilityGrant { slug: slug.into(), connection_id: None }
}

fn spawn_as(
    profile_role: Option<&str>,
    explicit: Option<&str>,
    existing: &Profile,
    connections: &[String],
    caps: &[CapabilityGrant],
) -> Option<String> {
    explicit_role_grant_carryover_error(
        profile_role,
        explicit,
        existing,
        AgentGrants { connections, capabilities: caps },
        FanoutExempt::default(),
    )
}

#[test]
fn a_locked_session_role_drops_a_subset_from_a_profile_of_another_role() {
    let subset = skills(&["a"]);
    for locked in ["platform", "setup", "assistant", "auditor", "workspace-auditor"] {
        assert_eq!(
            session_skills_for_role(Some(locked), Some("worker"), Some(&subset)),
            SessionSkills { skills: None, dropped: true },
            "{locked}"
        );
        assert_eq!(
            session_skills_for_role(Some(locked), None, Some(&subset)),
            SessionSkills { skills: None, dropped: true },
            "{locked} null profile role"
        );
    }
}

#[test]
fn a_subset_is_kept_when_the_roles_agree_or_the_session_role_is_not_locked() {
    let subset = skills(&["a", "b"]);
    let kept = SessionSkills { skills: Some(subset.clone()), dropped: false };
    assert_eq!(session_skills_for_role(Some("setup"), Some("setup"), Some(&subset)), kept, "same locked role");
    assert_eq!(session_skills_for_role(Some("worker"), Some("setup"), Some(&subset)), kept, "worker is not locked");
    assert_eq!(session_skills_for_role(Some("manager"), None, Some(&subset)), kept, "manager is not locked");
    assert_eq!(session_skills_for_role(None, Some("setup"), Some(&subset)), kept, "no session role");
}

#[test]
fn no_subset_and_an_empty_subset_are_both_nothing_to_drop() {
    let none = SessionSkills { skills: None, dropped: false };
    assert_eq!(session_skills_for_role(Some("setup"), Some("worker"), None), none);
    assert_eq!(session_skills_for_role(Some("setup"), Some("worker"), Some(&[])), none, "empty normalises to none, never a drop");
}

#[test]
fn the_dropped_reason_names_both_roles_and_a_missing_profile_role_as_null() {
    assert_eq!(
        locked_role_skills_dropped_reason("setup", Some("worker")),
        "an explicit-role divergence (session role \"setup\" vs the bound profile's own role \"worker\") dropped this session's skills subset — it fell back to the locked-role trust-filtered deliver-all (record 509176c8)"
    );
    assert!(locked_role_skills_dropped_reason("setup", None).contains("own role \"null\")"));
}

#[test]
fn no_explicit_role_or_no_divergence_carries_nothing() {
    let mut carrying = profile();
    carrying.vault_write = true;
    let connections = skills(&["c"]);
    assert_eq!(spawn_as(Some("worker"), None, &carrying, &connections, &[]), None, "no explicit role");
    assert_eq!(spawn_as(Some("setup"), Some("setup"), &carrying, &connections, &[]), None, "same role");
    assert_eq!(spawn_as(None, None, &carrying, &connections, &[]), None);
}

#[test]
fn a_diverging_role_refuses_a_profile_grant_naming_it_with_its_own_reason() {
    let mut carrying = profile();
    carrying.vault_write = true;
    assert_eq!(
        spawn_as(Some("worker"), Some("manager"), &carrying, &[], &[]),
        Some("cannot spawn as role \"manager\": the bound profile's own role is \"worker\" and it (or this agent) carries human-set vaultWrite (it grants write access into a human-reviewed vault corpus) — ask the human to authorize this spawn, or rebind a profile without them".to_owned())
    );
    assert_eq!(spawn_as(Some("worker"), Some("manager"), &profile(), &[], &[]), None, "a clean profile");
}

#[test]
fn a_diverging_role_refuses_the_agent_rows_own_grants_before_the_profiles() {
    let mut carrying = profile();
    carrying.browser_testing = true;
    let connections = skills(&["c"]);
    let caps = [grant("g")];
    assert_eq!(
        spawn_as(Some("worker"), Some("manager"), &carrying, &connections, &caps),
        Some("cannot spawn as role \"manager\": the bound profile's own role is \"worker\" and it (or this agent) carries human-set connections (it grants access to real external secrets), capabilities (a grant can launch a host process and bind egress via a P1 connection), browserTesting (it launches a per-session browser-automation capability (arbitrary web navigation)) — ask the human to authorize this spawn, or rebind a profile without them".to_owned())
    );
    assert!(
        spawn_as(Some("worker"), Some("manager"), &profile(), &[], &caps).is_some_and(|m| m.contains("carries human-set capabilities (")),
        "capabilities alone"
    );
    assert!(
        spawn_as(None, Some("manager"), &profile(), &connections, &[]).is_some_and(|m| m.contains("own role is \"null\"")),
        "role-less profile, non-worker"
    );
}

#[test]
fn a_harness_grant_is_exempt_for_a_transcript_root_deny_role_but_not_for_others() {
    let mut codex = profile();
    codex.harness = Some(Harness::Codex);
    for role in ["manager", "setup", "assistant", "auditor", "workspace-auditor", "platform"] {
        assert_eq!(spawn_as(Some("worker"), Some(role), &codex, &[], &[]), None, "{role}");
    }
    assert!(
        spawn_as(Some("manager"), Some("worker"), &codex, &[], &[]).is_some_and(|m| m.contains("harness (")),
        "worker is not a deny role"
    );
    codex.vault_write = true;
    assert!(spawn_as(Some("worker"), Some("manager"), &codex, &[], &[]).is_some_and(|m| m.contains("vaultWrite") && !m.contains("harness")));
}

#[test]
fn a_role_less_profile_minted_as_worker_is_judged_on_the_agent_rows_grants_only() {
    let mut carrying = profile();
    carrying.vault_write = true;
    carrying.browser_testing = true;
    assert_eq!(spawn_as(None, Some("worker"), &carrying, &[], &[]), None, "a bound role-less profile's own grants stay exempt (acd3c688)");
    let connections = skills(&["c"]);
    assert_eq!(
        spawn_as(None, Some("worker"), &carrying, &connections, &[grant("g")]),
        Some("cannot spawn as role \"worker\": this agent carries its own human-set connections (it grants access to real external secrets), capabilities (a grant can launch a host process and bind egress via a P1 connection) — ask the human to authorize this spawn, or remove the agent-level grant".to_owned())
    );
    assert!(spawn_as(None, Some("worker"), &profile(), &connections, &[])
        .is_some_and(|m| m.contains("connections (") && !m.contains("capabilities")));
}

#[test]
fn fanned_out_grants_keep_their_exemption_on_the_role_less_worker_leg_only() {
    let connections = skills(&["fan", "own"]);
    let caps = [grant("fan-cap")];
    let exempt_conns = skills(&["fan"]);
    let exempt_caps = skills(&["fan-cap"]);
    let grants = AgentGrants { connections: &connections, capabilities: &caps };
    let leg = |e| explicit_role_grant_carryover_error(None, Some("worker"), &profile(), grants, e);
    assert!(
        leg(exempt(&exempt_conns, &exempt_caps)).is_some_and(|m| m.contains("connections (") && !m.contains("capabilities")),
        "own connection still refused"
    );
    let all = skills(&["fan", "own"]);
    assert_eq!(leg(exempt(&all, &exempt_caps)), None, "everything exempt");
    assert!(leg(FanoutExempt::default()).is_some(), "no exemption");
    let diverging = explicit_role_grant_carryover_error(Some("setup"), Some("manager"), &profile(), grants, exempt(&all, &exempt_caps));
    assert!(diverging.is_some(), "a diverging-role mint never reads the fan-out exemption");
}

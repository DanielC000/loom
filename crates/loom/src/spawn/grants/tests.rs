use loom_contract::agent::CodexProvider;
use loom_contract::enums::{Harness, SessionRole};

use super::*;

fn bound(role: Option<SessionRole>) -> Profile {
    Profile {
        id: "p".to_owned(),
        name: "n".to_owned(),
        role,
        description: String::new(),
        allow_delta: Vec::new(),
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

fn provider() -> CodexProvider {
    CodexProvider { id: "prov".to_owned(), base_url: None, connection_id: None }
}

fn check(profile: Option<&Profile>, explicit: Option<&str>) -> Option<String> {
    explicit_role_grant_carryover(profile, explicit, AgentGrants::default(), FanoutExempt::default())
}

#[test]
fn a_codex_provider_on_the_bound_profile_is_invisible_to_the_check_as_in_the_reference() {
    let mut profile = bound(Some(SessionRole::Worker));
    profile.harness = Some(Harness::Codex);
    profile.codex_provider = Some(provider());
    assert_eq!(
        check(Some(&profile), Some("manager")),
        None,
        "harness is exempt for a transcript-root-deny role and the provider is never passed"
    );
    let whole =
        explicit_role_grant_carryover_error(Some("worker"), Some("manager"), &profile, AgentGrants::default(), FanoutExempt::default());
    assert!(whole.is_some_and(|text| text.contains("codexProvider")), "passing the bound profile whole would refuse on the provider");
}

#[test]
fn a_provider_alone_never_refuses_whatever_the_explicit_role() {
    let mut profile = bound(Some(SessionRole::Worker));
    profile.codex_provider = Some(provider());
    for explicit in ["manager", "auditor", "setup", "worker", "run"] {
        assert_eq!(check(Some(&profile), Some(explicit)), None, "{explicit}");
    }
}

#[test]
fn the_other_human_set_grants_still_refuse_a_diverging_explicit_role_with_the_reference_text() {
    for (name, set) in [
        ("vaultWrite", (|p: &mut Profile| p.vault_write = true) as fn(&mut Profile)),
        ("browserTesting", |p| p.browser_testing = true),
        ("documentConversion", |p| p.document_conversion = true),
        ("allowDelta", |p| p.allow_delta = vec!["Bash(ls:*)".to_owned()]),
    ] {
        let mut profile = bound(Some(SessionRole::Worker));
        set(&mut profile);
        let refusal = check(Some(&profile), Some("manager")).unwrap_or_default();
        assert!(
            refusal.starts_with(
                "cannot spawn as role \"manager\": the bound profile's own role is \"worker\" and it (or this agent) carries human-set "
            ) && refusal.contains(name),
            "{name}: {refusal}"
        );
    }
}

#[test]
fn a_codex_harness_refuses_a_role_that_does_not_get_the_transcript_root_deny() {
    let mut profile = bound(Some(SessionRole::Worker));
    profile.harness = Some(Harness::Codex);
    assert!(check(Some(&profile), Some("run")).is_some_and(|text| text.contains("harness")));
    for exempt in ["manager", "setup", "platform"] {
        assert_eq!(check(Some(&profile), Some(exempt)), None, "{exempt}");
    }
}

#[test]
fn no_divergence_and_no_explicit_role_carry_nothing() {
    let mut profile = bound(Some(SessionRole::Worker));
    profile.vault_write = true;
    assert_eq!(check(Some(&profile), Some("worker")), None, "the same role");
    assert_eq!(check(Some(&profile), None), None, "no explicit role");
}

#[test]
fn a_forced_plain_or_profileless_spawn_reads_a_default_profile_and_only_the_agents_own_grants() {
    assert_eq!(check(None, Some("manager")), None);
    assert_eq!(check(None, Some("worker")), None);
    let connections = vec!["conn".to_owned()];
    let refusal = explicit_role_grant_carryover(
        None,
        Some("worker"),
        AgentGrants { connections: &connections, capabilities: &[] },
        FanoutExempt::default(),
    );
    assert!(
        refusal.is_some_and(|text| text.starts_with("cannot spawn as role \"worker\": this agent carries its own human-set connections"))
    );
}

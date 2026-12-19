use loom_contract::agent::CodexProvider;
use loom_contract::enums::{HarnessScope, PermissionMode};
use loom_contract::number::JsNumber;
use serde_json::Value;

use super::*;

fn agent() -> Agent {
    Agent {
        id: "agent".to_owned(),
        project_id: "project".to_owned(),
        name: "n".to_owned(),
        startup_prompt: "the prompt".to_owned(),
        position: 0,
        profile_id: Some("prof".to_owned()),
        endpoint: false,
        io_schema: Value::Null,
        connections: Vec::new(),
        capabilities: Vec::new(),
    }
}

fn granted_agent() -> Agent {
    Agent { connections: vec!["conn".to_owned()], capabilities: vec![grant("cap")], ..agent() }
}

fn grant(slug: &str) -> CapabilityGrant {
    CapabilityGrant { slug: slug.to_owned(), connection_id: None }
}

fn profile(role: Option<SessionRole>) -> Profile {
    Profile {
        id: "prof".to_owned(),
        name: "rig".to_owned(),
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

fn policy(allow: &[&str], cycles: f64) -> PermissionPolicy {
    PermissionPolicy {
        mode: PermissionMode::AcceptEdits,
        allow: allow.iter().map(|s| (*s).to_owned()).collect(),
        deny: Vec::new(),
        startup_mode_cycles: JsNumber(cycles),
    }
}

struct Case {
    agent: Agent,
    profile: Option<Profile>,
    permission: PermissionPolicy,
    harness: HarnessConfig,
    explicit: Option<SessionRole>,
    force_plain: bool,
    check: GrantCheck,
    fanout: FanoutExemption,
}

fn case(profile: Option<Profile>) -> Case {
    Case {
        agent: agent(),
        profile,
        permission: PermissionPolicy::default(),
        harness: HarnessConfig::default(),
        explicit: None,
        force_plain: false,
        check: GrantCheck::Enforce,
        fanout: FanoutExemption::default(),
    }
}

fn run(case: &Case) -> Result<ResolvedSpawn, ResolveError> {
    let request = SpawnRequest {
        agent: &case.agent,
        profile: case.profile.as_ref(),
        permission: &case.permission,
        explicit_role: case.explicit.as_ref(),
        force_plain: case.force_plain,
        check: case.check,
        fanout: &case.fanout,
    };
    resolve_spawn(request, &case.harness)
}

fn ok(case: &Case) -> ResolvedSpawn {
    match run(case) {
        Ok(spawn) => spawn,
        Err(error) => panic!("the spawn should resolve: {error}"),
    }
}

fn refusal(case: &Case) -> String {
    match run(case) {
        Err(ResolveError::GrantCarryover(text)) => text,
        other => panic!("expected a grant refusal, got {other:?}"),
    }
}

#[test]
fn the_role_is_the_explicit_one_else_the_clamped_profile_role_else_none() {
    let mut worker = case(Some(profile(Some(SessionRole::Worker))));
    assert_eq!(ok(&worker).role, Some(SessionRole::Worker));
    worker.explicit = Some(SessionRole::Manager);
    worker.check = GrantCheck::HumanAuthorized(HumanAuthority::from_human_rest());
    assert_eq!(ok(&worker).role, Some(SessionRole::Manager), "an explicit role wins over the profile's");
    assert_eq!(ok(&case(None)).role, None);
    for elevated in [SessionRole::Platform, SessionRole::Auditor, SessionRole::Setup, SessionRole::WorkspaceAuditor, SessionRole::Run] {
        let spawn = ok(&case(Some(profile(Some(elevated.clone())))));
        assert_eq!(spawn.role, None, "a profile never confers {elevated:?}");
        assert_eq!(spawn.profile_role, Some(elevated), "the raw profile role is still reported");
    }
}

#[test]
fn a_diverging_explicit_role_refuses_a_carried_grant_unless_the_check_is_skipped_by_name() {
    let mut carrying = profile(Some(SessionRole::Worker));
    carrying.vault_write = true;
    let mut spawn = case(Some(carrying));
    spawn.explicit = Some(SessionRole::Manager);
    assert!(refusal(&spawn).starts_with("cannot spawn as role \"manager\": the bound profile's own role is \"worker\""));
    for skip in [GrantCheck::ExistingRow(ExistingRow::Resume), GrantCheck::ExistingRow(ExistingRow::Recycle)] {
        spawn.check = skip;
        assert_eq!(ok(&spawn).role, Some(SessionRole::Manager), "{skip:?} re-derives an existing row and never runs the check");
    }
    spawn.check = GrantCheck::HumanAuthorized(HumanAuthority::from_human_rest());
    assert_eq!(ok(&spawn).role, Some(SessionRole::Manager));
    spawn.check = GrantCheck::HumanAuthorized(HumanAuthority::from_schedule(Some("human")).expect("a human schedule vouches"));
    assert_eq!(ok(&spawn).role, Some(SessionRole::Manager));
    assert_eq!(GrantCheck::default(), GrantCheck::Enforce, "omitting the check enforces it");
}

#[test]
fn an_agent_created_schedule_carries_no_human_authority() {
    assert_eq!(HumanAuthority::from_schedule(Some("agent")), None);
    assert_eq!(HumanAuthority::from_schedule(Some("")), None);
    assert_eq!(HumanAuthority::from_schedule(Some("Human")), None);
    assert_eq!(HumanAuthority::from_schedule(None), None, "a legacy schedule with no createdBy reads as an agent's (acd3c688)");
    assert!(HumanAuthority::from_schedule(Some("human")).is_some());
}

#[test]
fn a_role_less_agent_with_its_own_grants_cannot_be_minted_as_a_worker_even_when_forced_plain() {
    let mut spawn = case(None);
    spawn.agent = granted_agent();
    spawn.explicit = Some(SessionRole::Worker);
    assert!(refusal(&spawn).starts_with("cannot spawn as role \"worker\": this agent carries its own human-set connections"));
    spawn.force_plain = true;
    assert!(
        refusal(&spawn).starts_with("cannot spawn as role \"worker\": this agent carries its own human-set connections"),
        "the check reads the agent row's raw grants, not the ones the plain spawn strips (decision caca806c)"
    );
    spawn.fanout = FanoutExemption { connections: vec!["conn".to_owned()], capabilities: vec!["cap".to_owned()] };
    assert_eq!(ok(&spawn).role, Some(SessionRole::Worker), "a grant the fan-out exempted is not carried");
}

#[test]
fn a_forced_plain_spawn_drops_both_grant_sources_and_a_normal_one_keeps_them() {
    let mut spawn = case(None);
    spawn.agent = granted_agent();
    let kept = ok(&spawn);
    assert_eq!((kept.connections, kept.capabilities), (vec!["conn".to_owned()], vec![grant("cap")]));
    spawn.force_plain = true;
    let plain = ok(&spawn);
    assert!(plain.connections.is_empty() && plain.capabilities.is_empty());
}

#[test]
fn the_profile_allow_is_layered_in_order_and_the_baseline_is_always_present() {
    let mut delta = profile(Some(SessionRole::Manager));
    delta.allow_delta = vec!["Bash(ls:*)".to_owned(), "Edit".to_owned()];
    let mut spawn = case(Some(delta));
    spawn.permission = policy(&["mcp__loom-tasks", "Read"], 2.0);
    assert_eq!(ok(&spawn).permission.allow, ["mcp__loom-tasks", "Read", "Bash(ls:*)", "Edit"]);
    spawn.permission = policy(&["Read"], 2.0);
    assert_eq!(
        ok(&spawn).permission.allow,
        ["Read", "Bash(ls:*)", "Edit", "mcp__loom-tasks"],
        "a custom allow that dropped the baseline gets it back, last"
    );
    let mut plain = case(None);
    plain.permission = policy(&["Read"], 2.0);
    assert_eq!(ok(&plain).permission.allow, ["Read", "mcp__loom-tasks"]);
    plain.permission = PermissionPolicy::default();
    assert_eq!(ok(&plain).permission.allow, PermissionPolicy::default().allow, "the default already holds it and is not duplicated");
}

#[test]
fn only_a_worker_or_assistant_boot_cycle_target_is_pinned_to_auto() {
    let pinned = JsNumber(loom_engine::cycles_to_reach_from_accept_edits(loom_engine::LandedMode::Auto) as f64);
    let mut spawn = case(Some(profile(Some(SessionRole::Worker))));
    spawn.permission = policy(&["mcp__loom-tasks"], 0.0);
    assert_eq!(ok(&spawn).permission.startup_mode_cycles, pinned);
    assert_ne!(pinned, JsNumber(0.0), "the pin must differ from this config's own value for the test to see it");
    spawn.profile = Some(profile(Some(SessionRole::Manager)));
    assert_eq!(ok(&spawn).permission.startup_mode_cycles, JsNumber(0.0), "a manager keeps the project's own value");
    assert_eq!(ok(&case(None)).permission.startup_mode_cycles, PermissionPolicy::default().startup_mode_cycles);
}

#[test]
fn a_skills_subset_is_dropped_when_a_locked_session_role_diverges_from_the_profiles() {
    let mut pinned = profile(Some(SessionRole::Worker));
    pinned.skills = Some(vec!["worker".to_owned()]);
    let mut spawn = case(Some(pinned));
    assert_eq!(ok(&spawn).skills, Some(vec!["worker".to_owned()]));
    spawn.explicit = Some(SessionRole::Setup);
    spawn.check = GrantCheck::ExistingRow(ExistingRow::Resume);
    let dropped = ok(&spawn);
    assert_eq!(dropped.skills, None);
    assert_eq!(
        dropped.skills_dropped,
        Some(SkillsDropped {
            session_role: SessionRole::Setup,
            agent_id: "agent".to_owned(),
            profile_id: Some("prof".to_owned()),
            profile_role: Some(SessionRole::Worker),
        })
    );
    let mut empty = profile(Some(SessionRole::Worker));
    empty.skills = Some(Vec::new());
    let none = ok(&case(Some(empty)));
    assert_eq!((none.skills, none.skills_dropped), (None, None), "an empty subset is no subset and nothing was dropped");
}

#[test]
fn an_empty_model_and_an_empty_prompt_read_as_unset() {
    let mut spawn = case(Some(profile(None)));
    spawn.agent.startup_prompt = String::new();
    let mut with_empty_model = profile(None);
    with_empty_model.model = Some(String::new());
    spawn.profile = Some(with_empty_model);
    let resolved = ok(&spawn);
    assert_eq!((resolved.model, resolved.startup_prompt), (None, None));
    let mut named = profile(None);
    named.model = Some("opus".to_owned());
    spawn.profile = Some(named);
    spawn.agent.startup_prompt = "p".to_owned();
    let resolved = ok(&spawn);
    assert_eq!((resolved.model.as_deref(), resolved.startup_prompt.as_deref()), (Some("opus"), Some("p")));
}

fn codex_default(scope: HarnessScope) -> HarnessConfig {
    HarnessConfig { default: Harness::Codex, scope }
}

#[test]
fn a_profile_pinned_to_codex_is_refused_and_one_pinned_to_claude_is_not_asked_for_a_default() {
    let mut pinned = profile(Some(SessionRole::Worker));
    pinned.harness = Some(Harness::Codex);
    assert!(matches!(run(&case(Some(pinned.clone()))), Err(ResolveError::CodexNotSupported)));
    pinned.harness = Some(Harness::Claude);
    let mut spawn = case(Some(pinned));
    spawn.harness = codex_default(HarnessScope::Workers);
    let resolved = ok(&spawn);
    assert_eq!(resolved.harness, Some(Harness::Claude));
    assert_eq!(resolved.harness_default_skipped, None, "the profile's own harness is never defaulted");
}

#[test]
fn a_default_codex_applies_to_a_worker_and_is_refused_like_any_final_codex() {
    let mut spawn = case(Some(profile(Some(SessionRole::Worker))));
    spawn.harness = codex_default(HarnessScope::Workers);
    assert!(matches!(run(&spawn), Err(ResolveError::CodexNotSupported)));
    spawn.profile = Some(profile(Some(SessionRole::Manager)));
    let manager = ok(&spawn);
    assert_eq!((manager.harness, manager.harness_default_skipped), (None, None), "the workers scope does not reach a manager");
    spawn.profile = Some(profile(None));
    assert_eq!(ok(&spawn).harness, None, "a role-less session has no default");
}

#[test]
fn a_default_codex_stays_on_claude_for_a_profile_codex_cannot_honour_and_says_why() {
    let mut restricted = profile(Some(SessionRole::Worker));
    restricted.restricted_tools = true;
    restricted.browser_testing = true;
    let mut spawn = case(Some(restricted));
    spawn.harness = codex_default(HarnessScope::Workers);
    spawn.permission.deny = vec!["Read(x)".to_owned()];
    let resolved = ok(&spawn);
    assert_eq!(resolved.harness, None);
    let ids: Vec<&str> = resolved.harness_default_skipped.iter().flatten().map(|item| item.id).collect();
    assert_eq!(ids, ["restrictedTools", "browserTesting", "permissionDeny"]);
}

#[test]
fn a_resolved_codex_for_a_transcript_root_role_is_forced_to_claude_and_its_provider_dropped() {
    let mut codex = profile(Some(SessionRole::Worker));
    codex.harness = Some(Harness::Codex);
    codex.codex_provider = Some(CodexProvider { id: "prov".to_owned(), base_url: None, connection_id: Some("c".to_owned()) });
    let mut spawn = case(Some(codex));
    spawn.explicit = Some(SessionRole::Manager);
    spawn.check = GrantCheck::ExistingRow(ExistingRow::Resume);
    let resolved = ok(&spawn);
    assert_eq!(resolved.harness, None);
    let forced = resolved.harness_role_forced.expect("the forcing is recorded");
    assert_eq!((forced.role, forced.agent_id.as_str(), forced.profile_id.as_deref()), (SessionRole::Manager, "agent", Some("prof")));
    assert!(forced.reason.contains("FORCED to claude for role \"manager\""));
    let dropped = resolved.codex_provider_dropped.expect("the provider is dropped with the codex harness");
    assert_eq!((dropped.provider_id.as_str(), dropped.connection_id.as_deref()), ("prov", Some("c")));
    assert!(dropped.reason.ends_with("this session's final harness is claude, not codex"));
}

#[test]
fn the_assistant_role_is_refused_on_a_fresh_mint_whether_explicit_or_from_the_profile() {
    let mut spawn = case(Some(profile(Some(SessionRole::Assistant))));
    assert!(matches!(run(&spawn), Err(ResolveError::AssistantNotPorted)));
    spawn.check = GrantCheck::HumanAuthorized(HumanAuthority::from_human_rest());
    assert!(matches!(run(&spawn), Err(ResolveError::AssistantNotPorted)));
    spawn.profile = None;
    spawn.explicit = Some(SessionRole::Assistant);
    assert!(matches!(run(&spawn), Err(ResolveError::AssistantNotPorted)));
}

#[test]
fn a_resume_or_a_recycle_resolves_an_assistant_row_and_returns_its_permission() {
    for existing in [ExistingRow::Resume, ExistingRow::Recycle] {
        let mut spawn = case(None);
        spawn.explicit = Some(SessionRole::Assistant);
        spawn.check = GrantCheck::ExistingRow(existing);
        spawn.permission = policy(&["Read"], 0.0);
        let resolved = ok(&spawn);
        assert_eq!(resolved.role, Some(SessionRole::Assistant), "{existing:?}");
        assert_eq!(resolved.permission.allow, ["Read", "mcp__loom-tasks"], "{existing:?}: the permission is what the caller reads");
        assert_ne!(resolved.permission.startup_mode_cycles, JsNumber(0.0), "{existing:?}: the assistant pin applies");
    }
}

#[test]
fn a_resume_or_a_recycle_resolves_a_codex_worker_and_a_fresh_mint_is_refused() {
    let mut spawn = case(Some(profile(Some(SessionRole::Worker))));
    spawn.harness = codex_default(HarnessScope::Workers);
    spawn.permission = policy(&["Read"], 0.0);
    for existing in [ExistingRow::Resume, ExistingRow::Recycle] {
        spawn.check = GrantCheck::ExistingRow(existing);
        let resolved = ok(&spawn);
        assert_eq!(
            resolved.harness,
            Some(Harness::Codex),
            "{existing:?}: the resolution is returned and the caller reads the row's own harness"
        );
        assert_eq!(resolved.permission.allow, ["Read", "mcp__loom-tasks"], "{existing:?}");
    }
    let mut pinned = profile(Some(SessionRole::Worker));
    pinned.harness = Some(Harness::Codex);
    spawn.profile = Some(pinned);
    spawn.check = GrantCheck::ExistingRow(ExistingRow::Resume);
    assert_eq!(ok(&spawn).harness, Some(Harness::Codex));
    for fresh in [GrantCheck::Enforce, GrantCheck::HumanAuthorized(HumanAuthority::from_human_rest())] {
        spawn.check = fresh;
        assert!(matches!(run(&spawn), Err(ResolveError::CodexNotSupported)), "{fresh:?}");
    }
}

#[test]
fn a_forced_plain_spawn_ignores_a_profile_it_is_handed_and_judges_the_grants_without_it() {
    let mut rig = profile(Some(SessionRole::Worker));
    rig.allow_delta = vec!["Bash(ls:*)".to_owned()];
    rig.vault_write = true;
    rig.skills = Some(vec!["worker".to_owned()]);
    let mut spawn = case(Some(rig));
    spawn.explicit = Some(SessionRole::Manager);
    assert!(refusal(&spawn).contains("vaultWrite"), "with the profile the diverging role carries its grant");
    spawn.force_plain = true;
    let plain = ok(&spawn);
    assert_eq!(plain.role, Some(SessionRole::Manager), "only the explicit role remains");
    assert_eq!(plain.profile_role, None);
    assert!(!plain.permission.allow.contains(&"Bash(ls:*)".to_owned()), "no allow delta");
    assert!(!plain.vault_write);
    assert_eq!(plain.skills, None);
}

#[test]
fn an_empty_string_profile_harness_is_no_harness_and_the_default_applies() {
    let mut empty = profile(Some(SessionRole::Worker));
    empty.harness = Some(Harness::from(""));
    let mut spawn = case(Some(empty));
    assert_eq!(ok(&spawn).harness, None, "no default, no harness");
    spawn.harness = codex_default(HarnessScope::Workers);
    assert!(
        matches!(run(&spawn), Err(ResolveError::CodexNotSupported)),
        "a codex default applies where the profile's own harness is empty"
    );
}

#[test]
fn the_prepare_parts_carry_the_resolution_and_an_empty_capability_seam() {
    let mut rig = profile(Some(SessionRole::Worker));
    rig.restricted_tools = true;
    rig.browser_testing = true;
    rig.skills = Some(vec!["worker".to_owned()]);
    rig.model = Some("opus".to_owned());
    let mut spawn = case(Some(rig));
    spawn.agent.capabilities = vec![grant("extra")];
    let parts = ok(&spawn).prepare_parts(&CapabilityFacts::default());
    assert_eq!(parts.role, Some(SessionRole::Worker));
    assert_eq!(parts.skills, Some(vec!["worker".to_owned()]));
    assert_eq!(parts.model.as_deref(), Some("opus"));
    assert_eq!(parts.granted_capabilities, ["browser-testing", "extra"], "the legacy slot first, then the agent's own");
    assert!(parts.disallow.restricted_tools);
    assert_eq!(parts.permission.mode, PermissionMode::AcceptEdits);
    assert_eq!(parts.startup_mode_cycles, Some(2.0));
    assert_eq!(
        (parts.extra_allow, parts.disallow.codescape_mounted, parts.disallow.playwright_mounted, parts.disallow.image_gen_mount_keys),
        (Vec::new(), false, false, Vec::new()),
        "the capability registry has no Rust owner yet, so its facts are empty"
    );
    assert_eq!(
        CapabilityFacts::default(),
        CapabilityFacts { extra_allow: Vec::new(), codescape_mounted: false, playwright_mounted: false, image_gen_mount_keys: Vec::new() }
    );
}

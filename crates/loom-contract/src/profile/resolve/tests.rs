use serde_json::Value;

use super::*;

fn agent() -> Agent {
    Agent {
        id: "a".to_owned(),
        project_id: "p".to_owned(),
        name: "n".to_owned(),
        startup_prompt: "the agent's prompt".to_owned(),
        position: 0,
        profile_id: Some("prof".to_owned()),
        endpoint: false,
        io_schema: Value::Null,
        connections: vec!["c1".to_owned()],
        capabilities: vec![grant("cap")],
    }
}

fn grant(slug: &str) -> CapabilityGrant {
    CapabilityGrant { slug: slug.to_owned(), connection_id: None }
}

fn profile() -> Profile {
    Profile {
        id: "prof".to_owned(),
        name: "rig".to_owned(),
        role: Some(SessionRole::Worker),
        description: "blurb".to_owned(),
        allow_delta: vec!["Bash(ls:*)".to_owned()],
        skills: Some(vec!["worker".to_owned()]),
        model: Some("opus".to_owned()),
        icon: Some("i".to_owned()),
        browser_testing: true,
        document_conversion: true,
        vault_write: true,
        restricted_tools: true,
        no_commit: true,
        harness: Some(Harness::Codex),
        codex_provider: Some(CodexProvider { id: "prov".to_owned(), base_url: None, connection_id: None }),
    }
}

/// resolveProfile's no-profile backstop (config.ts:2153): nothing conferred, the agent's own prompt and grants.
#[test]
fn no_profile_resolves_to_the_backstop_with_the_agents_own_grants() {
    let resolved = resolve_profile(&agent(), None);
    assert_eq!(
        resolved,
        ResolvedProfile {
            role: None,
            startup_prompt: "the agent's prompt".to_owned(),
            allow: Vec::new(),
            skills: None,
            model: None,
            browser_testing: false,
            document_conversion: false,
            restricted_tools: false,
            no_commit: false,
            connections: vec!["c1".to_owned()],
            vault_write: false,
            capabilities: vec![grant("cap")],
            harness: None,
            codex_provider: None,
        }
    );
}

#[test]
fn a_profile_confers_its_rig_and_never_a_prompt_or_a_grant() {
    let resolved = resolve_profile(&agent(), Some(&profile()));
    assert_eq!(resolved.role, Some(SessionRole::Worker));
    assert_eq!(resolved.allow, ["Bash(ls:*)"]);
    assert_eq!(resolved.skills, Some(vec!["worker".to_owned()]));
    assert_eq!(resolved.model.as_deref(), Some("opus"));
    assert!(
        resolved.browser_testing && resolved.document_conversion && resolved.vault_write && resolved.restricted_tools && resolved.no_commit
    );
    assert_eq!(resolved.harness, Some(Harness::Codex));
    assert!(resolved.codex_provider.is_some());
    assert_eq!(resolved.startup_prompt, "the agent's prompt", "the prompt is always the agent's");
    assert_eq!(resolved.connections, ["c1"], "connections are the agent's alone");
    assert_eq!(resolved.capabilities, [grant("cap")], "capabilities are the agent's alone");
}

/// resolveProfileCapabilities (config.ts:2100): the legacy slots first, in a fixed order, then the array verbatim.
#[test]
fn the_capability_bridge_puts_the_legacy_slots_first_and_keeps_the_array_verbatim() {
    let array = [grant("a"), CapabilityGrant { slug: "b".to_owned(), connection_id: Some("conn".to_owned()) }];
    let slugs = |browser, document| -> Vec<String> {
        resolve_profile_capabilities(browser, document, &array).into_iter().map(|g| g.slug).collect()
    };
    assert_eq!(slugs(false, false), ["a", "b"]);
    assert_eq!(slugs(true, false), ["browser-testing", "a", "b"]);
    assert_eq!(slugs(false, true), ["document-conversion", "a", "b"]);
    assert_eq!(slugs(true, true), ["browser-testing", "document-conversion", "a", "b"]);
    assert_eq!(resolve_profile_capabilities(false, false, &array)[1].connection_id.as_deref(), Some("conn"));
    assert!(resolve_profile_capabilities(false, false, &[]).is_empty());
}

/// PROFILE_SPAWNABLE_ROLES (types.ts:590).
#[test]
fn only_manager_worker_and_assistant_survive_the_profile_role_clamp() {
    for role in [SessionRole::Manager, SessionRole::Worker, SessionRole::Assistant] {
        assert_eq!(profile_spawn_role(Some(&role)), Some(role));
    }
    for role in [SessionRole::Platform, SessionRole::Auditor, SessionRole::Setup, SessionRole::WorkspaceAuditor, SessionRole::Run] {
        assert_eq!(profile_spawn_role(Some(&role)), None, "{role:?}");
    }
    assert_eq!(profile_spawn_role(Some(&SessionRole::Other("operator".to_owned()))), None);
    assert_eq!(profile_spawn_role(None), None);
}

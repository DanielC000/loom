use serde_json::json;

use super::*;
use crate::agent::{Agent, CodexProvider};
use crate::enums::SessionRole;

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

fn provider() -> CodexProvider {
    CodexProvider { id: "ollama".into(), base_url: None, connection_id: None }
}

#[test]
fn each_forbidden_key_is_refused_with_its_own_reason_and_the_first_in_key_order_wins() {
    let want = [
        ("vaultWrite", "it grants write access into a human-reviewed vault corpus"),
        ("harness", "it selects which vendor CLI binary a session spawns — the same trust class as gateCommand"),
        ("browserTesting", "it launches a per-session browser-automation capability (arbitrary web navigation)"),
        ("documentConversion", "it launches a host subprocess (markitdown) capability"),
        (
            "allowDelta",
            "an unreviewed entry (e.g. \"Bash(*)\") widens a rig's spawn permission allowlist — the same trust class as gateCommand",
        ),
        ("codexProvider", "it points the codex harness at a model endpoint billed to a stored Connection's API key — a spend surface"),
    ];
    for (key, reason) in want {
        let raw = json!({ "name": "n", key: null });
        assert_eq!(
            agent_profile_key_error(&raw),
            Some(format!("{key} may not be set via an agent MCP tool — {reason} (human-only, via the Profiles UI / REST)")),
            "{key}"
        );
    }
    let both = json!({"allowDelta": [], "harness": "codex"});
    assert!(agent_profile_key_error(&both).unwrap().starts_with("harness may not be set"), "harness precedes allowDelta in key order");
}

#[test]
fn a_clean_payload_and_a_non_object_pass_and_the_two_agent_writable_keys_stay_writable() {
    assert_eq!(agent_profile_key_error(&json!({"name": "n", "restrictedTools": true, "noCommit": true, "role": "worker"})), None);
    assert_eq!(agent_profile_key_error(&json!(["vaultWrite"])), None);
    assert_eq!(agent_profile_key_error(&Value::Null), None);
}

#[test]
fn the_locked_roles_are_every_profile_role_but_manager_and_worker() {
    for role in ["platform", "setup", "assistant", "auditor", "workspace-auditor"] {
        assert!(is_locked_profile_role(role), "{role}");
    }
    for role in ["manager", "worker", "run", "operator", ""] {
        assert!(!is_locked_profile_role(role), "{role}");
    }
}

#[test]
fn assigning_refuses_a_locked_role_then_each_human_only_field_in_order() {
    let none = AssignOpts::default();
    let locked = Profile { role: Some(SessionRole::Setup), vault_write: true, ..profile() };
    assert_eq!(
        agent_assignable_profile_error(&locked, none).as_deref(),
        Some("cannot assign profile: role \"setup\" is elevated/locked — it may not be bound via this tool (human-only, via the Profiles UI / REST)")
    );
    let tail = " — human-only, via the Profiles UI / REST";
    let cases = [
        (
            Profile { vault_write: true, document_conversion: true, ..profile() },
            "it carries vaultWrite (write access into a human-reviewed vault corpus)",
        ),
        (
            Profile { document_conversion: true, harness: Some(Harness::Codex), ..profile() },
            "it carries documentConversion (launches a host markitdown subprocess)",
        ),
        (
            Profile { harness: Some(Harness::Codex), codex_provider: Some(provider()), ..profile() },
            "it carries harness \"codex\" (selects a different vendor CLI binary — the same trust class as gateCommand)",
        ),
        (
            Profile { codex_provider: Some(provider()), allow_delta: vec!["Bash(*)".into()], ..profile() },
            "it carries a codexProvider (a model endpoint billed to a stored connection's key)",
        ),
        (
            Profile { allow_delta: vec!["Bash(*)".into()], ..profile() },
            "it carries a non-empty allowDelta (widens the rig's spawn permission allowlist — the same trust class as gateCommand)",
        ),
    ];
    for (p, reason) in cases {
        assert_eq!(agent_assignable_profile_error(&p, none), Some(format!("cannot assign profile: {reason}{tail}")), "{reason}");
    }
    let plain = Profile {
        harness: Some(Harness::Claude),
        browser_testing: true,
        restricted_tools: true,
        role: Some(SessionRole::Worker),
        ..profile()
    };
    assert_eq!(agent_assignable_profile_error(&plain, none), None, "claude, browserTesting and restrictedTools never block an assignment");
}

#[test]
fn the_assign_options_lift_only_the_axis_they_name() {
    let locked_and_granted = Profile { role: Some(SessionRole::Platform), vault_write: true, ..profile() };
    let elevated = AssignOpts { allow_elevated_roles: true, ..AssignOpts::default() };
    assert!(
        agent_assignable_profile_error(&locked_and_granted, elevated).unwrap().contains("vaultWrite"),
        "elevation never lifts the field checks"
    );
    let skip = AssignOpts { skip_role_check: true, ..AssignOpts::default() };
    assert!(agent_assignable_profile_error(&locked_and_granted, skip).unwrap().contains("vaultWrite"));
    let human = AssignOpts { human_authorized: true, ..AssignOpts::default() };
    assert!(
        agent_assignable_profile_error(&locked_and_granted, human).unwrap().contains("role \"platform\""),
        "human authorization never lifts the role check"
    );
    let human_plain = Profile { vault_write: true, allow_delta: vec!["x".into()], ..profile() };
    assert_eq!(agent_assignable_profile_error(&human_plain, human), None);
}

#[test]
fn a_role_change_refuses_when_the_stored_profile_carries_any_human_set_grant() {
    let carrying = Profile { vault_write: true, browser_testing: true, harness: Some(Harness::Codex), ..profile() };
    assert_eq!(
        role_change_capability_carryover_error(Some("worker"), Some("manager"), &carrying),
        Some("cannot change role: this profile carries human-set vaultWrite (it grants write access into a human-reviewed vault corpus), harness (it selects which vendor CLI binary a session spawns — the same trust class as gateCommand), browserTesting (it launches a per-session browser-automation capability (arbitrary web navigation)) — ask the human to change the role in the Profiles UI".to_owned())
    );
    assert_eq!(role_change_capability_carryover_error(Some("worker"), Some("worker"), &carrying), None, "not a role change");
    assert_eq!(role_change_capability_carryover_error(None, None, &carrying), None);
    assert_eq!(role_change_capability_carryover_error(None, Some("worker"), &profile()), None, "nothing carried");
    let claude = Profile { harness: Some(Harness::Claude), ..profile() };
    assert_eq!(role_change_capability_carryover_error(None, Some("worker"), &claude), None, "claude is the default, not a grant");
}

#[test]
fn a_non_empty_skills_subset_on_a_locked_role_is_refused_but_clearing_it_is_not() {
    let want = |role: &str| {
        format!("skills may not be set to a non-empty subset via an agent MCP tool on a profile whose role is \"{role}\" (elevated/locked) — an explicit subset bypasses the locked-role skill-trust filter (record 509176c8), so a non-empty subset is human-only here too (via the Profiles UI / REST); clearing it (null/[]) is allowed")
    };
    assert_eq!(agent_locked_role_skills_error(&json!({"skills": ["a"]}), Some("setup")), Some(want("setup")));
    for allowed in [json!({"skills": []}), json!({"skills": null}), json!({}), json!([1])] {
        assert_eq!(agent_locked_role_skills_error(&allowed, Some("setup")), None, "{allowed}");
    }
    assert_eq!(agent_locked_role_skills_error(&json!({"skills": ["a"]}), Some("worker")), None);
    assert_eq!(agent_locked_role_skills_error(&json!({"skills": ["a"]}), None), None);
}

#[test]
fn a_role_change_into_a_locked_role_must_not_carry_a_stored_skills_subset() {
    let skills = vec!["a".to_owned()];
    let want = "cannot change role to \"setup\": the resulting profile would carry a non-empty skills subset — that is human-only to set on an elevated/locked role (record 509176c8) — ask the human to change the role in the Profiles UI, or clear skills in the same patch";
    let (some, empty) = (skills.as_slice(), Vec::<String>::new());
    assert_eq!(role_change_locked_skills_carryover_error(Some("worker"), Some("setup"), Some(some)).as_deref(), Some(want));
    assert_eq!(
        role_change_locked_skills_carryover_error(Some("worker"), Some("setup"), Some(empty.as_slice())),
        None,
        "cleared in the same patch"
    );
    assert_eq!(role_change_locked_skills_carryover_error(Some("worker"), Some("setup"), None), None);
    assert_eq!(role_change_locked_skills_carryover_error(Some("setup"), Some("setup"), Some(some)), None, "not a role change");
    assert_eq!(
        role_change_locked_skills_carryover_error(Some("setup"), Some("worker"), Some(some)),
        None,
        "only a flip INTO a locked role"
    );
}

#[test]
fn a_grant_bound_to_an_oauth2_or_ssh_connection_is_refused_and_an_api_key_passes() {
    let grant = |slug: &str, conn: Option<&str>| CapabilityGrant { slug: slug.into(), connection_id: conn.map(str::to_owned) };
    let requires = |slug: &str| match slug {
        "gh" | "box" | "odd" => Some(true),
        "plain" => Some(false),
        _ => None,
    };
    let scheme = |id: &str| match id {
        "o" => Some("oauth2".to_owned()),
        "s" => Some("ssh".to_owned()),
        "k" => Some("api-key".to_owned()),
        "b" => Some("bearer".to_owned()),
        "x" => Some("kerberos".to_owned()),
        _ => None,
    };
    let err = |grants: &[CapabilityGrant]| capability_grant_binding_error(grants, requires, scheme);
    assert_eq!(err(&[grant("gh", Some("o"))]).as_deref(), Some("capability 'gh' is bound to an oauth2 connection, which can't be statically injected at spawn — oauth2 connections refresh on use via the authenticated_request tool instead. Bind an api-key/bearer connection here, or drop the connectionId and use authenticated_request for oauth2 access."));
    assert_eq!(err(&[grant("box", Some("s"))]).as_deref(), Some("capability 'box' is bound to an ssh connection, which can't be statically injected at spawn — ssh connections are dispatched by Loom itself at call time, never a static env var. Bind an api-key/bearer connection here, or drop the connectionId."));
    assert_eq!(err(&[grant("odd", Some("x"))]).as_deref(), Some("capability 'odd' is bound to a connection whose auth scheme ('kerberos') can't be statically injected at spawn. Bind an api-key/bearer connection here, or drop the connectionId."));
    for fine in [
        grant("gh", Some("k")),
        grant("gh", Some("b")),
        grant("gh", None),
        grant("gh", Some("")),
        grant("plain", Some("o")),
        grant("unknown", Some("o")),
        grant("gh", Some("gone")),
    ] {
        assert_eq!(err(std::slice::from_ref(&fine)), None, "{fine:?}");
    }
    assert!(
        err(&[grant("gh", Some("k")), grant("box", Some("s")), grant("gh", Some("o"))]).unwrap().contains("'box'"),
        "the first offender wins"
    );
}

fn agent_on(profile_id: &str, caps: usize) -> AgentListItem {
    let agent = Agent {
        id: "a".into(),
        project_id: "proj".into(),
        name: "a".into(),
        startup_prompt: String::new(),
        position: 0,
        profile_id: Some(profile_id.into()),
        endpoint: false,
        io_schema: Value::Null,
        connections: vec![],
        capabilities: (0..caps).map(|i| CapabilityGrant { slug: format!("s{i}"), connection_id: None }).collect(),
    };
    AgentListItem { agent, project_name: "P".into() }
}

#[test]
fn flipping_onto_codex_is_refused_only_while_a_bound_agent_carries_capabilities() {
    let want = "cannot switch this profile to the codex harness: at least one agent bound to it carries its own capabilities grant, and codex mounts no stdio capability servers — remove the agent-level capabilities first (agent editor)";
    let agents = [agent_on("p", 0), agent_on("p", 2), agent_on("other", 3)];
    let flip = |agents: &[AgentListItem], prev: Option<&Harness>, new: Option<&Harness>| {
        bound_agent_capabilities_codex_flip_error(agents, "p", prev, new)
    };
    assert_eq!(flip(&agents, None, Some(&Harness::Codex)).as_deref(), Some(want));
    assert_eq!(flip(&agents, Some(&Harness::Claude), Some(&Harness::Codex)).as_deref(), Some(want));
    assert_eq!(flip(&agents, Some(&Harness::Codex), Some(&Harness::Codex)), None, "already codex");
    assert_eq!(flip(&agents, None, Some(&Harness::Claude)), None);
    assert_eq!(flip(&agents, None, None), None);
    assert_eq!(
        flip(&[agent_on("p", 0), agent_on("other", 3)], None, Some(&Harness::Codex)),
        None,
        "the carrier is bound to another profile"
    );
}

#[test]
fn capabilities_on_a_codex_bound_agent_are_refused_and_nothing_else_is() {
    let grants = [CapabilityGrant { slug: "gh".into(), connection_id: None }];
    let error = agent_capabilities_codex_profile_error(&grants, Some(&Harness::Codex)).unwrap();
    assert!(
        error.starts_with(
            "cannot grant capabilities to this agent: its bound profile runs the codex harness — capabilities is not supported"
        ),
        "{error}"
    );
    assert_eq!(agent_capabilities_codex_profile_error(&grants, Some(&Harness::Claude)), None);
    assert_eq!(agent_capabilities_codex_profile_error(&grants, None), None);
    assert_eq!(agent_capabilities_codex_profile_error(&[], Some(&Harness::Codex)), None);
}

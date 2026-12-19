use super::*;
use crate::agent::Agent;

fn bare() -> GrantFields {
    GrantFields::default()
}

fn provider(url: &str, conn: &str) -> CodexProvider {
    CodexProvider { id: "acme".into(), base_url: Some(url.into()), connection_id: Some(conn.into()) }
}

fn agent(id: &str, project: &str, profile: Option<&str>) -> AgentListItem {
    let agent = Agent {
        id: id.into(),
        project_id: project.into(),
        name: format!("agent-{id}"),
        startup_prompt: String::new(),
        position: 0,
        profile_id: profile.map(str::to_owned),
        endpoint: false,
        io_schema: Value::Null,
        connections: vec![],
        capabilities: vec![],
    };
    AgentListItem { agent, project_name: format!("Project {project}") }
}

#[test]
fn each_grant_key_is_reported_when_it_is_newly_granted() {
    let cases: [(&str, GrantFields); 6] = [
        ("vaultWrite", GrantFields { vault_write: true, ..bare() }),
        ("harness", GrantFields { harness: Some(Harness::Codex), ..bare() }),
        ("browserTesting", GrantFields { browser_testing: true, ..bare() }),
        ("documentConversion", GrantFields { document_conversion: true, ..bare() }),
        ("allowDelta", GrantFields { allow_delta: vec!["Bash(*)".into()], ..bare() }),
        ("codexProvider", GrantFields { codex_provider: Some(provider("https://h.test", "c")), ..bare() }),
    ];
    for (key, after) in cases {
        assert_eq!(profile_widenings_of(&bare(), &after), [key], "{key}");
        assert_eq!(profile_widenings_of(&after, &after), Vec::<&str>::new(), "a re-save of {key} grants nothing new");
        assert_eq!(profile_widenings_of(&after, &bare()), Vec::<&str>::new(), "removing {key} is a narrowing");
    }
}

#[test]
fn the_keys_come_in_forbidden_key_order_then_role_then_restricted_tools() {
    let before = GrantFields { restricted_tools: true, role: Some(SessionRole::Worker), ..bare() };
    let after = GrantFields {
        vault_write: true,
        harness: Some(Harness::Codex),
        browser_testing: true,
        document_conversion: true,
        allow_delta: vec!["x".into()],
        codex_provider: Some(provider("https://h.test", "c")),
        role: Some(SessionRole::Manager),
        restricted_tools: false,
    };
    assert_eq!(
        profile_widenings_of(&before, &after),
        ["vaultWrite", "harness", "browserTesting", "documentConversion", "allowDelta", "codexProvider", "role", "restrictedTools"]
    );
}

#[test]
fn the_default_harness_is_not_a_grant_and_a_move_back_to_it_is_not_either() {
    let claude = GrantFields { harness: Some(Harness::Claude), ..bare() };
    let codex = GrantFields { harness: Some(Harness::Codex), ..bare() };
    assert!(profile_widenings_of(&bare(), &claude).is_empty());
    assert_eq!(profile_widenings_of(&claude, &codex), ["harness"]);
    assert!(profile_widenings_of(&codex, &claude).is_empty());
    assert!(
        profile_widenings_of(&codex, &GrantFields { harness: Some(Harness::Codex), vault_write: false, ..bare() }).is_empty(),
        "an unrelated save on a codex rig"
    );
}

#[test]
fn a_second_allow_entry_or_a_repointed_provider_is_a_new_grant_but_a_dropped_one_is_not() {
    let one = GrantFields { allow_delta: vec!["a".into()], ..bare() };
    let two = GrantFields { allow_delta: vec!["a".into(), "b".into()], ..bare() };
    assert_eq!(profile_widenings_of(&one, &two), ["allowDelta"]);
    assert!(profile_widenings_of(&two, &one).is_empty());
    let (p1, p2) = (provider("https://h.test", "c1"), provider("https://h.test", "c2"));
    let a = GrantFields { codex_provider: Some(p1.clone()), ..bare() };
    let b = GrantFields { codex_provider: Some(p2), ..bare() };
    assert_eq!(profile_widenings_of(&a, &b), ["codexProvider"], "a different connection bills a different key");
    let moved = GrantFields { codex_provider: Some(provider("https://other.test", "c1")), ..bare() };
    assert_eq!(profile_widenings_of(&a, &moved), ["codexProvider"]);
    assert!(profile_widenings_of(&a, &GrantFields { codex_provider: Some(p1), ..bare() }).is_empty());
}

#[test]
fn a_role_change_in_either_direction_is_reported_and_restricted_tools_only_when_relaxed() {
    let worker = GrantFields { role: Some(SessionRole::Worker), ..bare() };
    let manager = GrantFields { role: Some(SessionRole::Manager), ..bare() };
    assert_eq!(profile_widenings_of(&worker, &manager), ["role"]);
    assert_eq!(profile_widenings_of(&manager, &worker), ["role"]);
    assert_eq!(profile_widenings_of(&worker, &bare()), ["role"]);
    let restricted = GrantFields { restricted_tools: true, ..bare() };
    assert_eq!(profile_widenings_of(&restricted, &bare()), ["restrictedTools"]);
    assert!(profile_widenings_of(&bare(), &restricted).is_empty());
}

#[test]
fn nothing_widened_means_no_reach_at_all_even_with_agents_bound() {
    let agents = [agent("a", "p1", Some("prof"))];
    assert_eq!(profile_grant_reach("prof", &bare(), &bare(), &agents), None);
}

#[test]
fn the_reach_lists_every_bound_agent_across_projects_and_no_unbound_one() {
    let agents = [agent("a", "p1", Some("prof")), agent("b", "p2", Some("other")), agent("c", "p2", Some("prof")), agent("d", "p1", None)];
    let after = GrantFields { vault_write: true, ..bare() };
    let reach = profile_grant_reach("prof", &bare(), &after, &agents).unwrap();
    assert_eq!(reach.added_keys, ["vaultWrite"]);
    assert_eq!(reach.agent_count, 2);
    let ids: Vec<_> = reach.agents.iter().map(|a| (a.id.as_str(), a.project_id.as_str(), a.project_name.as_str())).collect();
    assert_eq!(ids, [("a", "p1", "Project p1"), ("c", "p2", "Project p2")]);
    assert_eq!((reach.truncated, reach.role_change), (None, None));
}

#[test]
fn a_widening_that_reaches_nobody_still_has_a_reach() {
    let reach = profile_grant_reach("prof", &bare(), &GrantFields { vault_write: true, ..bare() }, &[]).unwrap();
    assert_eq!((reach.agent_count, reach.agents.len()), (0, 0));
}

#[test]
fn the_agent_list_is_capped_at_fifty_but_the_count_stays_exact() {
    let agents: Vec<_> = (0..=GRANT_REACH_AGENTS_CAP).map(|i| agent(&i.to_string(), "p", Some("prof"))).collect();
    let after = GrantFields { vault_write: true, ..bare() };
    let reach = profile_grant_reach("prof", &bare(), &after, &agents).unwrap();
    assert_eq!((reach.agent_count, reach.agents.len(), reach.truncated), (51, 50, Some(true)));
    let exact = profile_grant_reach("prof", &bare(), &after, &agents[..50]).unwrap();
    assert_eq!((exact.agent_count, exact.agents.len(), exact.truncated), (50, 50, None), "exactly at the cap is not truncated");
}

#[test]
fn a_role_change_carries_its_from_and_to() {
    let before = GrantFields { role: Some(SessionRole::Worker), ..bare() };
    let to_none = profile_grant_reach("p", &before, &bare(), &[]).unwrap();
    assert_eq!(to_none.role_change, Some(RoleChange { from: Some("worker".into()), to: None }));
    let from_none = profile_grant_reach("p", &bare(), &before, &[]).unwrap();
    assert_eq!(from_none.role_change, Some(RoleChange { from: None, to: Some("worker".into()) }));
}

fn profile(role: Option<SessionRole>, restricted: bool) -> Profile {
    Profile {
        id: "prof".into(),
        name: "Rig".into(),
        role,
        description: String::new(),
        allow_delta: vec![],
        skills: None,
        model: None,
        icon: None,
        browser_testing: false,
        document_conversion: false,
        vault_write: false,
        restricted_tools: restricted,
        no_commit: false,
        harness: None,
        codex_provider: None,
    }
}

#[test]
fn deleting_a_restricted_or_roled_profile_widens_but_deleting_a_grant_does_not() {
    let agents = [agent("a", "p", Some("prof"))];
    let restricted = profile(None, true);
    assert_eq!(profile_delete_grant_reach("prof", &restricted, &agents).unwrap().added_keys, ["restrictedTools"]);
    let roled = profile(Some(SessionRole::Manager), false);
    let reach = profile_delete_grant_reach("prof", &roled, &agents).unwrap();
    assert_eq!((reach.added_keys.clone(), reach.agent_count), (vec!["role"], 1));
    assert_eq!(reach.role_change, Some(RoleChange { from: Some("manager".into()), to: None }));
    let granted = Profile {
        vault_write: true,
        browser_testing: true,
        allow_delta: vec!["x".into()],
        harness: Some(Harness::Codex),
        ..profile(None, false)
    };
    assert_eq!(profile_delete_grant_reach("prof", &granted, &agents), None);
    assert_eq!(profile_delete_grant_reach("prof", &profile(None, false), &agents), None);
}

#[test]
fn the_delete_backstop_is_the_ts_observed_one() {
    let observed = GrantFields {
        vault_write: false,
        harness: None,
        browser_testing: false,
        document_conversion: false,
        allow_delta: vec![],
        role: None,
        restricted_tools: false,
        codex_provider: None,
    };
    assert_eq!(GrantFields::delete_backstop(), observed);
}

#[test]
fn the_event_detail_is_profile_source_then_the_reach_in_ts_key_order() {
    let after = GrantFields { role: Some(SessionRole::Manager), vault_write: true, ..bare() };
    let reach = profile_grant_reach("prof", &bare(), &after, &[agent("a", "p", Some("prof"))]).unwrap();
    let detail = grant_reach_event_detail("prof", "Rig", "rest", &reach);
    assert_eq!(
        serde_json::to_string(&detail).unwrap(),
        r#"{"profileId":"prof","profileName":"Rig","source":"rest","addedKeys":["vaultWrite","role"],"agentCount":1,"agents":[{"id":"a","name":"agent-a","projectId":"p","projectName":"Project p"}],"roleChange":{"from":null,"to":"manager"}}"#
    );
}

#[test]
fn a_truncated_reach_serializes_truncated_between_the_agents_and_the_role_change() {
    let agents: Vec<_> = (0..51).map(|i| agent(&i.to_string(), "p", Some("prof"))).collect();
    let reach = profile_grant_reach("prof", &bare(), &GrantFields { vault_write: true, ..bare() }, &agents).unwrap();
    let json = serde_json::to_value(&reach).unwrap();
    let keys: Vec<_> = json.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["addedKeys", "agentCount", "agents", "truncated"]);
    assert_eq!(json["truncated"], true);
}

#[test]
fn a_valid_profile_and_a_stored_one_read_the_same_fields() {
    let stored = Profile {
        vault_write: true,
        allow_delta: vec!["x".into()],
        harness: Some(Harness::Codex),
        ..profile(Some(SessionRole::Worker), true)
    };
    let valid = crate::profile::validate::validate_profile(
        &serde_json::json!({"name": "Rig", "role": "worker", "vaultWrite": true, "allowDelta": ["x"], "harness": "codex", "restrictedTools": false}),
        &Default::default(),
    )
    .unwrap();
    let (a, b) = (GrantFields::from(&stored), GrantFields::from(&valid));
    assert_eq!(profile_widenings_of(&a, &b), ["restrictedTools"], "everything else read identically");
}

#[test]
fn a_rebind_resolves_each_side_and_a_cleared_or_dangling_binding_reads_as_the_backstop() {
    let restricted = profile(Some(SessionRole::Worker), true);
    let (before, after) = rebind_widening_fields(Some(&restricted), None);
    assert_eq!((before, after), (GrantFields::from(&restricted), GrantFields::delete_backstop()));
    let (before, after) = rebind_widening_fields(None, Some(&restricted));
    assert_eq!((before, after), (GrantFields::delete_backstop(), GrantFields::from(&restricted)));
}

#[test]
fn the_setup_view_narrows_the_listed_agents_to_live_projects_and_keeps_the_true_count() {
    let agents = [agent("1", "live", Some("p")), agent("2", "archived", Some("p")), agent("3", "live", Some("p"))];
    let reach = profile_grant_reach("p", &bare(), &GrantFields { vault_write: true, ..bare() }, &agents).unwrap();
    let seen = setup_visible_grant_reach(reach, &["live".to_owned()]);
    assert_eq!(seen.agent_count, 3, "the count stays the true total");
    assert_eq!(seen.agents.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), ["1", "3"]);
}

#[test]
fn a_rebind_that_widens_nothing_has_no_reach() {
    assert_eq!(agent_rebind_reach(&bare(), &bare()), None);
    let granted = GrantFields { vault_write: true, ..bare() };
    assert_eq!(agent_rebind_reach(&granted, &bare()), None, "dropping a grant widens nothing");
}

#[test]
fn a_rebind_reach_names_the_added_keys_and_a_role_change_carries_from_and_to() {
    let from = GrantFields { role: Some(SessionRole::Worker), restricted_tools: true, ..bare() };
    let to = GrantFields { vault_write: true, role: Some(SessionRole::Manager), ..bare() };
    let reach = agent_rebind_reach(&from, &to).unwrap();
    assert_eq!(reach.added_keys, ["vaultWrite", "role", "restrictedTools"]);
    assert_eq!(reach.role_change, Some(RoleChange { from: Some("worker".into()), to: Some("manager".into()) }));
    let plain = agent_rebind_reach(&bare(), &GrantFields { browser_testing: true, ..bare() }).unwrap();
    assert_eq!(serde_json::to_value(&plain).unwrap(), serde_json::json!({"addedKeys": ["browserTesting"]}));
}

#[test]
fn the_rebind_event_detail_is_agent_project_source_then_the_reach_in_ts_key_order() {
    let reach = agent_rebind_reach(&bare(), &GrantFields { role: Some(SessionRole::Manager), ..bare() }).unwrap();
    let detail = agent_rebind_event_detail("a1", "Scout", "p1", "rest", &reach);
    assert_eq!(
        serde_json::to_string(&detail).unwrap(),
        r#"{"agentId":"a1","agentName":"Scout","projectId":"p1","source":"rest","addedKeys":["role"],"roleChange":{"from":null,"to":"manager"}}"#
    );
}

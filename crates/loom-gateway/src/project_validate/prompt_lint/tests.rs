use serde_json::json;

use super::*;

fn project(name: &str, repo: &str, vault: &str) -> Project {
    Project {
        id: "p".into(),
        name: name.into(),
        repo_path: repo.into(),
        vault_path: vault.into(),
        config: json!({}),
        created_at: String::new(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: false,
    }
}

fn agent(id: &str, prompt: &str) -> Agent {
    Agent {
        id: id.into(),
        project_id: "p".into(),
        name: format!("agent {id}"),
        startup_prompt: prompt.into(),
        position: 0,
        profile_id: None,
        endpoint: false,
        io_schema: json!(null),
        connections: vec![],
        capabilities: vec![],
    }
}

fn fields(prompt: &str, old: &Project, change: &ProjectChange<'_>) -> Vec<&'static str> {
    lint_stale_prompts(old, change, &[agent("a", prompt)]).into_iter().flat_map(|w| w.stale_fields).collect()
}

fn rename(to: &str) -> ProjectChange<'_> {
    ProjectChange { name: Some(to), ..ProjectChange::default() }
}

#[test]
fn a_name_counts_as_a_whole_path_segment_or_a_pickup_argument_never_a_bare_substring() {
    let old = project("Invest", "/r", "/v");
    for stale in [
        "see Projects/Invest/Log.md",
        "Invest/Log",
        "cd GitHub/Invest",
        "Invest",
        "line one\nInvest\nline three",
        "Projects\\Invest\\x",
        "run /pickup Invest now",
        "/pickup   Invest",
        "/pickup\tInvest",
    ] {
        assert_eq!(fields(stale, &old, &rename("Seismo")), vec!["name"], "{stale:?}");
    }
    for fine in [
        "Investments/Log",
        "MyInvest/x",
        "we call it Invest sometimes",
        "Invest2/x",
        "/pickup Investments",
        "/pickupInvest",
        "/pickup InvestX",
        "Invest.md/x",
    ] {
        assert!(fields(fine, &old, &rename("Seismo")).is_empty(), "{fine:?}");
    }
}

#[test]
fn the_name_match_is_case_sensitive_and_a_regex_character_in_it_is_literal() {
    let old = project("a.b+c", "/r", "/v");
    assert_eq!(fields("Projects/a.b+c/x", &old, &rename("z")), vec!["name"]);
    assert!(fields("Projects/aXb+c/x", &old, &rename("z")).is_empty());
    assert!(fields("projects/INVEST/x", &project("Invest", "/r", "/v"), &rename("z")).is_empty());
}

#[test]
fn a_name_segment_overlapping_an_earlier_non_segment_match_is_still_found() {
    let old = project("a/a", "/r", "/v");
    assert_eq!(fields("xa/a/a", &old, &rename("z")), vec!["name"], "the match at 1 fails, the overlapping one at 3 is a segment");
    assert!(fields("xa/a/ab", &old, &rename("z")).is_empty());
}

#[test]
fn a_pickup_name_ending_in_a_non_word_character_needs_a_word_character_after_it() {
    let old = project("Proj (v2)", "/r", "/v");
    assert!(fields("/pickup Proj (v2) now", &old, &rename("z")).is_empty(), "`\\b` after a non-word end needs a word next");
    assert_eq!(fields("/pickup Proj (v2)x", &old, &rename("z")), vec!["name"]);
}

#[test]
fn a_path_matches_as_a_substring_with_either_slash_style() {
    let old = project("n", "C:\\code\\old", "/v/old");
    let change = ProjectChange { repo_path: Some("/new"), vault_path: Some("/v/new"), ..ProjectChange::default() };
    assert_eq!(fields("repo is C:/code/old here", &old, &change), vec!["repoPath"]);
    assert_eq!(fields("vault at \\v\\old\\notes", &old, &change), vec!["vaultPath"]);
    assert_eq!(fields("both C:/code/old and /v/old", &old, &change), vec!["repoPath", "vaultPath"]);
    assert!(fields("nothing", &old, &change).is_empty());
}

#[test]
fn only_a_field_that_really_changed_from_a_non_empty_value_is_linted() {
    let old = project("Invest", "/r", "");
    let same = ProjectChange { name: Some("Invest"), repo_path: Some("/r"), vault_path: Some("/x") };
    assert!(fields("Invest/x /r", &old, &same).is_empty(), "same name and repoPath, and an old vault that was empty");
    assert!(lint_stale_prompts(&old, &ProjectChange::default(), &[agent("a", "Invest/x /r")]).is_empty());
    let unbind = project("n", "/r", "/v/old");
    let change = ProjectChange { vault_path: Some(""), ..ProjectChange::default() };
    assert_eq!(fields("/v/old", &unbind, &change), vec!["vaultPath"], "an unbind moves away from the old vault");
}

#[test]
fn every_agent_with_a_stale_prompt_is_named_in_order_and_an_empty_prompt_is_skipped() {
    let old = project("Invest", "/r/old", "/v");
    let change = ProjectChange { name: Some("Seismo"), repo_path: Some("/r/new"), vault_path: None };
    let agents = [agent("a1", "Invest/x and /r/old"), agent("a2", ""), agent("a3", "clean"), agent("a4", "/pickup Invest")];
    let got = lint_stale_prompts(&old, &change, &agents);
    assert_eq!(
        got.iter().map(StalePromptWarning::to_json).collect::<Vec<_>>(),
        vec![
            json!({"agentId": "a1", "agentName": "agent a1", "staleFields": ["name", "repoPath"]}),
            json!({"agentId": "a4", "agentName": "agent a4", "staleFields": ["name"]}),
        ]
    );
}

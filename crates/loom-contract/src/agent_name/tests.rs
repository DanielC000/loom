use super::*;

fn sibling(id: &str, name: &str) -> Sibling {
    Sibling { id: id.into(), name: name.into() }
}

fn scope(siblings: &[(&str, &str)], reserved: &[&str]) -> NewNameScope {
    NewNameScope {
        siblings: siblings.iter().map(|(i, n)| sibling(i, n)).collect(),
        reserved_names: reserved.iter().map(|r| (*r).to_owned()).collect(),
    }
}

fn rename(agent_id: &str, current: &str, siblings: &[(&str, &str)], reserved: &[&str]) -> RenameScope {
    RenameScope { agent_id: agent_id.into(), current_name: current.into(), scope: scope(siblings, reserved) }
}

#[test]
fn a_slug_is_lowercase_runs_of_a_to_z_and_digits_joined_by_one_dash() {
    assert_eq!(slugify_agent_name("Foo  Bar!!"), "foo-bar");
    assert_eq!(slugify_agent_name("--Foo__Bar--"), "foo-bar");
    assert_eq!(slugify_agent_name("Ünï Code 2"), "n-code-2");
    assert_eq!(slugify_agent_name("***"), "");
    assert_eq!(slugify_agent_name(""), "");
}

#[test]
fn a_new_name_is_trimmed_and_must_not_be_empty() {
    let empty = scope(&[], &[]);
    assert_eq!(resolve_agent_name("  Scout \u{feff}", &empty), Ok("Scout".into()));
    assert_eq!(resolve_agent_name("  \t ", &empty), Err("name must not be empty".into()));
}

#[test]
fn a_new_name_may_not_be_reserved_in_any_case() {
    let s = scope(&[], &["Platform"]);
    assert_eq!(resolve_agent_name("platform", &s), Err("\"platform\" is reserved for a built-in agent of this project".into()));
}

#[test]
fn a_new_name_may_not_repeat_a_name_in_any_case() {
    let s = scope(&[("1", "Scout")], &[]);
    assert_eq!(resolve_agent_name("SCOUT", &s), Err("another agent in this project is already named \"Scout\"".into()));
}

#[test]
fn a_new_name_may_not_share_a_slug_with_a_sibling() {
    let s = scope(&[("1", "foo-bar")], &[]);
    assert_eq!(
        resolve_agent_name("Foo Bar", &s),
        Err("\"Foo Bar\" is too close to the agent \"foo-bar\": a worker spawned by name would read both as \"foo-bar\"".into())
    );
}

#[test]
fn a_name_with_an_empty_slug_is_not_compared_by_slug() {
    let s = scope(&[("1", "!!!")], &[]);
    assert_eq!(resolve_agent_name("???", &s), Ok("???".into()));
}

#[test]
fn the_reserved_check_comes_before_the_twin_checks() {
    let s = scope(&[("1", "Platform")], &["Platform"]);
    assert_eq!(resolve_agent_name("Platform", &s), Err("\"Platform\" is reserved for a built-in agent of this project".into()));
}

#[test]
fn re_saving_the_current_name_passes_even_when_it_is_reserved() {
    let r = rename("a", "Platform", &[("a", "Platform")], &["Platform"]);
    assert_eq!(resolve_agent_rename(" Platform ", &r), Ok("Platform".into()));
}

#[test]
fn a_case_only_rename_of_an_ordinary_agent_passes() {
    let r = rename("a", "scout", &[("a", "scout"), ("b", "other")], &[]);
    assert_eq!(resolve_agent_rename("Scout", &r), Ok("Scout".into()));
}

#[test]
fn a_rename_may_not_take_a_siblings_name_or_slug() {
    let r = rename("a", "one", &[("a", "one"), ("b", "Two Words")], &[]);
    assert_eq!(resolve_agent_rename("two words", &r), Err("another agent in this project is already named \"Two Words\"".into()));
    assert!(resolve_agent_rename("two-words", &r).unwrap_err().contains("too close to the agent \"Two Words\""));
}

#[test]
fn a_built_in_agent_cannot_be_renamed() {
    let r = rename("a", "Platform", &[("a", "Platform")], &["Platform"]);
    let error = resolve_agent_rename("Lead", &r).unwrap_err();
    assert_eq!(
        error,
        "\"Platform\" is a built-in agent that Loom finds by this exact name when it starts, so it can't be renamed (a renamed copy would be seeded again beside it)"
    );
}

#[test]
fn an_empty_rename_is_refused_before_anything_else() {
    let r = rename("a", "Platform", &[("a", "Platform")], &["Platform"]);
    assert_eq!(resolve_agent_rename("   ", &r), Err("name must not be empty".into()));
}

#[test]
fn a_unique_name_is_always_numbered_and_skips_taken_names_and_slug_twins() {
    let taken = scope(&[("a", "Scout 2"), ("b", "scout-3")], &[]);
    assert_eq!(unique_agent_name("Scout", &scope(&[], &[]), 2), Ok("Scout 2".into()));
    assert_eq!(unique_agent_name("  Scout ", &taken, 2), Ok("Scout 4".into()));
    assert_eq!(unique_agent_name("Scout", &taken, 5), Ok("Scout 5".into()));
}

#[test]
fn a_unique_name_refuses_an_empty_base_and_gives_up_after_the_suffix_limit() {
    assert_eq!(unique_agent_name("  ", &scope(&[], &[]), 2), Err("name must not be empty".into()));
    let reserved: Vec<String> = (2..2 + AGENT_NAME_SUFFIX_LIMIT).map(|n| format!("Scout {n}")).collect();
    let all_taken = NewNameScope { siblings: Vec::new(), reserved_names: reserved };
    assert_eq!(unique_agent_name("Scout", &all_taken, 2), Err("no free name found for \"Scout\" after 100 numbered attempts".into()));
    let one_left = NewNameScope { siblings: Vec::new(), reserved_names: all_taken.reserved_names[..99].to_vec() };
    assert_eq!(unique_agent_name("Scout", &one_left, 2), Ok("Scout 101".into()));
}

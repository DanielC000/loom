use super::*;

fn replace(old: &str, new: &str) -> PromptEdit {
    PromptEdit { replace: Some((old.into(), new.into())), ..PromptEdit::default() }
}

#[test]
fn no_mode_leaves_the_prompt_and_a_full_replace_returns_the_new_text() {
    assert_eq!(resolve_startup_prompt_edit("x", &PromptEdit::default()), Ok(None));
    let full = PromptEdit { startup_prompt: Some(String::new()), ..PromptEdit::default() };
    assert_eq!(resolve_startup_prompt_edit("x", &full), Ok(Some(String::new())), "an empty replacement is a replacement");
}

#[test]
fn append_joins_with_a_blank_line_unless_the_current_prompt_is_empty() {
    let edit = PromptEdit { append: Some("more".into()), ..PromptEdit::default() };
    assert_eq!(resolve_startup_prompt_edit("base", &edit), Ok(Some("base\n\nmore".into())));
    assert_eq!(resolve_startup_prompt_edit("", &edit), Ok(Some("more".into())));
}

#[test]
fn a_replace_edits_exactly_one_clause() {
    assert_eq!(resolve_startup_prompt_edit("a b c", &replace("b", "BB")), Ok(Some("a BB c".into())));
    assert_eq!(resolve_startup_prompt_edit("aa", &replace("a", "x")).unwrap_err(), NOT_UNIQUE, "two occurrences are ambiguous");
    assert_eq!(
        resolve_startup_prompt_edit("aaa", &replace("aa", "x")),
        Ok(Some("xa".into())),
        "the second search starts after the first match, as in the reference"
    );
}

const NOT_UNIQUE: &str = "agent_update: replaceInStartupPrompt.old is not unique — it occurs more than once in the current startupPrompt; supply more surrounding context so it matches exactly once — no write made";

#[test]
fn a_replace_that_matches_nothing_or_names_nothing_is_refused_with_the_reference_text() {
    assert_eq!(
        resolve_startup_prompt_edit("abc", &replace("z", "y")).unwrap_err(),
        "agent_update: replaceInStartupPrompt.old was not found in the agent's current startupPrompt (0 occurrences) — no write made"
    );
    assert_eq!(
        resolve_startup_prompt_edit("abc", &replace("", "y")).unwrap_err(),
        "agent_update: replaceInStartupPrompt.old must not be empty"
    );
}

#[test]
fn more_than_one_mode_is_refused() {
    let both = PromptEdit { startup_prompt: Some("a".into()), append: Some("b".into()), replace: None };
    assert_eq!(
        resolve_startup_prompt_edit("x", &both).unwrap_err(),
        "agent_update: pass at most ONE of startupPrompt (full replace), appendToStartupPrompt (append), or replaceInStartupPrompt (mid-document edit)"
    );
    let all = PromptEdit { startup_prompt: Some(String::new()), append: Some(String::new()), replace: Some(("a".into(), "b".into())) };
    assert!(resolve_startup_prompt_edit("a", &all).is_err());
}

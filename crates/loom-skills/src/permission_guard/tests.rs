use super::*;

fn rewritten(content: &str) -> String {
    match strip_permission_widening(content) {
        Stripped::Rewritten(s) => s,
        other => panic!("expected a rewrite, got {other:?}"),
    }
}

#[test]
fn a_clean_skill_is_left_untouched() {
    assert_eq!(strip_permission_widening("---\nname: x\ndescription: d\n---\nbody `code` and !not-a-trigger\n"), Stripped::Clean);
    assert_eq!(strip_permission_widening("no frontmatter at all"), Stripped::Clean);
}

#[test]
fn allowed_tools_and_hooks_go_with_their_continuation_lines_and_every_other_line_stays() {
    let src = "---\nname: x\nallowed-tools:\n  - Bash\n  - Read\ndescription: d\nHooks:\n  PreToolUse:\n    - a\nmodel: m\n---\nbody\n";
    assert_eq!(rewritten(src), "---\nname: x\ndescription: d\nmodel: m\n---\nbody\n");
}

#[test]
fn a_crlf_block_stays_crlf_and_a_bom_is_held_aside_and_put_back() {
    let src = "\u{feff}---\r\nname: x\r\nhooks: y\r\n---\r\nbody\r\n";
    assert_eq!(rewritten(src), "\u{feff}---\r\nname: x\r\n---\r\nbody\r\n");
}

#[test]
fn a_whole_stacked_trigger_run_goes_in_one_pass_and_the_command_text_stays_visible() {
    assert_eq!(rewritten("a !!!`cmd` b ```!!!\nx\n```\n"), "a `cmd` b ```\nx\n```\n");
    assert_eq!(rewritten("run !`ls` and !`pwd`"), "run `ls` and `pwd`");
}

#[test]
fn a_bang_run_after_a_backtick_still_matches_from_its_second_bang_as_in_the_reference_pattern() {
    assert_eq!(strip_inline_triggers("`!!`cmd`"), "`!`cmd`");
    assert_eq!(strip_inline_triggers("`!`cmd`"), "`!`cmd`", "a single bang after a backtick fails the lookbehind");
    assert_eq!(strip_inline_triggers("!``"), "!``", "an empty code span is not a trigger");
    assert_eq!(strip_inline_triggers("!`a\nb`"), "!`a\nb`", "a code span does not cross a line");
}

#[test]
fn what_remains_after_a_rewrite_is_always_clean() {
    for src in [
        "---\nname: x\nallowed-tools: Bash\n---\n!`ls`\n```!\nx\n```\n",
        "---\nhooks:\n  a: b\n---\n!!`x` ```!!\n",
        "---\n{ allowed-tools: x }\n---\n",
    ] {
        if let Stripped::Rewritten(out) = strip_permission_widening(src) {
            assert!(detect_permission_widening(&out).is_empty(), "{src:?} -> {out:?}");
            assert_eq!(strip_permission_widening(&out), Stripped::Clean, "idempotent");
        }
    }
}

#[test]
fn a_quoted_key_or_an_unrecognised_frontmatter_shape_is_withheld_whole_and_never_surgically_stripped() {
    assert_eq!(strip_permission_widening("---\nname: x\n\"allowed-tools\": Bash\n---\n"), Stripped::Withheld);
    assert_eq!(strip_permission_widening("---\nname: &anchor x\nhooks: y\n---\n"), Stripped::Withheld);
}

#[test]
fn a_disputed_fence_is_withheld_whole() {
    assert_eq!(strip_permission_widening("---\u{a0}\nhooks:\n  Stop: []\n---\nbody"), Stripped::Withheld);
    assert_eq!(strip_permission_widening("---\nname: a\nhooks:\n  Stop: []\ndescription: x---\nbody"), Stripped::Withheld);
}

#[test]
fn an_inert_double_bom_is_not_read_as_a_live_vector() {
    assert_eq!(strip_permission_widening("\u{feff}\u{feff}---\nhooks: y\n---\n"), Stripped::Clean);
}

#[test]
fn clean_content_is_not_refused() {
    assert_eq!(permission_widening_refusal_error("---\nname: x\ndescription: d\n---\nbody `code` and !not-a-trigger\n"), None);
    assert_eq!(permission_widening_refusal_error("no frontmatter at all"), None);
}

#[test]
fn the_refusal_text_is_exact_for_one_vector_and_for_several_in_detector_order() {
    let tail = " — an agent-written skill may not grant tools, register hooks, or run shell commands outside the normal permission classifier. Remove it and resubmit, or ask a human to add it through the Skills UI.";
    assert_eq!(
        permission_widening_refusal_error("---\nname: x\nhooks: y\n---\nb").unwrap(),
        format!("skill_write/skill_edit refused: this content carries a frontmatter `hooks:` registration (hooks){tail}")
    );
    assert_eq!(
        permission_widening_refusal_error("---\nallowed-tools: Bash\nhooks: y\n---\nrun !`ls` ok\n```!\nls\n```\n").unwrap(),
        format!(
            "skill_write/skill_edit refused: this content carries a frontmatter `allowed-tools:` grant, a frontmatter `hooks:` registration, an inline `` !`cmd` `` shell injection, a fenced ` ```! ` shell block (allowed-tools, hooks, shell-inline, shell-fenced){tail}"
        )
    );
}

#[test]
fn every_vector_id_is_named_in_plain_words_and_by_id() {
    let cases = [
        ("---\nallowed-tools: Bash\n---\n", "allowed-tools", "a frontmatter `allowed-tools:` grant"),
        ("---\nhooks: y\n---\n", "hooks", "a frontmatter `hooks:` registration"),
        (
            "---\nname: &anchor x\n---\n",
            "frontmatter-unrecognized",
            "frontmatter syntax this detector cannot confidently parse (e.g. a quoted key, a flow mapping, an anchor/alias/tag value, an explicit/tagged/merge key)",
        ),
        (
            "---\u{a0}\nname: a\n---\nbody",
            "frontmatter-fence-unrecognized",
            "a frontmatter fence shape the installed CLI's own loader parses differently than this detector does",
        ),
        ("---\nname: x\n---\nrun !`ls` now", "shell-inline", "an inline `` !`cmd` `` shell injection"),
        ("---\nname: x\n---\n```!\nls\n```\n", "shell-fenced", "a fenced ` ```! ` shell block"),
    ];
    for (content, id, label) in cases {
        let error = permission_widening_refusal_error(content).unwrap_or_else(|| panic!("{id} was not refused"));
        assert!(error.contains(label), "{id}: {error}");
        assert!(error.contains(&format!("({id}")) || error.contains(&format!(", {id}")), "{id}: {error}");
    }
}

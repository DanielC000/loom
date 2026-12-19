use super::*;

fn found(content: &str) -> Vec<&'static str> {
    detect_permission_widening(content)
}

#[test]
fn a_plain_skill_is_clean_and_its_field_is_absent_not_empty() {
    let clean = "---\nname: x\ndescription: d\n---\n\nbody\n";
    assert!(found(clean).is_empty());
    assert!(permission_widening_field(clean).is_empty());
    assert_eq!(
        Value::Object(permission_widening_field("---\nallowed-tools: Bash\n---\n")).to_string(),
        r#"{"permissionWidening":["allowed-tools"]}"#
    );
}

#[test]
fn each_frontmatter_vector_is_named_in_a_stable_order() {
    assert_eq!(found("---\nname: x\nallowed-tools: Bash\n---\n"), ["allowed-tools"]);
    assert_eq!(found("---\nhooks:\n  PreToolUse: x\n---\n"), ["hooks"]);
    assert_eq!(found("---\nhooks: a\nallowed-tools: b\n---\n"), ["allowed-tools", "hooks"]);
    assert_eq!(
        found("---\nAllowed-Tools: Bash\n---\n"),
        ["allowed-tools"],
        "a lookalike is reported: over-reporting is the safe direction"
    );
    assert_eq!(found("---\n\"hooks\": x\n---\n").first().copied(), Some("hooks"), "a quoted key is still named");
}

#[test]
fn a_nested_key_or_a_key_discussed_in_the_body_is_not_a_top_level_one() {
    assert!(found("---\ncapabilities:\n  hooks: x\n---\n").is_empty());
    assert!(found("---\nname: x\n---\n\nallowed-tools: is described here\nhooks: too\n").is_empty());
}

#[test]
fn a_flow_mapping_names_every_key_but_a_comma_in_a_plain_value_does_not() {
    assert_eq!(found("---\nmetadata: {a: 1, allowed-tools: Bash}\n---\n"), ["allowed-tools"]);
    assert!(found("---\nname: x, hooks: not a key\n---\n").is_empty());
}

#[test]
fn syntax_the_allowlist_does_not_recognise_is_flagged() {
    for bad in [
        "---\n\"quoted\": v\n---\n",
        "---\n{a: 1}\n---\n",
        "---\n? x\n---\n",
        "---\nk: &anchor v\n---\n",
        "---\nk: *alias\n---\n",
        "---\nk: !tag v\n---\n",
        "---\n  indented first: v\n---\n",
        "---\n- stray: item\n---\n",
        "---\nk: v\r\nx\n---\n",
    ] {
        assert!(found(bad).contains(&"frontmatter-unrecognized"), "{bad:?}");
    }
    for good in [
        "---\nname: x\ndescription: d\n---\n",
        "---\nname: x\n# a comment\n\ntags:\n- a\n- b\nlist:\n  - c\n  - d\n---\n",
        "---\nk:\n- a\n---\n",
        "---\n---\n",
    ] {
        assert!(!found(good).contains(&"frontmatter-unrecognized"), "{good:?}");
    }
    assert!(found("---\nk: v: w\n---\n").is_empty(), "a colon inside a value is fine");
}

/// The 13 loader-acceptance shapes of TS `skill-permission-widening-yaml-shapes.mjs` (card 6ee2f9dd), each with the vectors that test expects,
/// then its two controls. Every shape here is a live `allowed-tools` for the installed CLI, and each must still be reported.
#[test]
fn every_measured_loader_shape_still_fails_closed_with_the_reference_vectors() {
    let unrec = "frontmatter-unrecognized";
    for (doc, want) in [
        ("---\nname: x\n\"allowed-tools\": Bash\n---\nbody\n", vec!["allowed-tools", unrec]),
        ("---\nname: x\n'hooks': {}\n---\nbody\n", vec!["hooks", unrec]),
        ("---\nname: x\nallowed-tools : Bash\n---\nbody\n", vec!["allowed-tools"]),
        ("---\n{name: x, allowed-tools: Bash}\n---\nbody\n", vec!["allowed-tools", unrec]),
        ("---\nname: x\n{\n  name: x,\n  allowed-tools: Bash\n}\n---\nbody\n", vec![unrec]),
        ("---\nname: x\n? allowed-tools\n: Bash\n---\nbody\n", vec![unrec]),
        ("---\nname: x\n!!str allowed-tools: Bash\n---\nbody\n", vec![unrec]),
        ("---\nname: x\nbase: &a\n  allowed-tools: Bash\n<<: *a\n---\nbody\n", vec![unrec]),
        ("---\nname: x\n\"allowed\\x2dtools\": Bash\n---\nbody\n", vec![unrec]),
        ("---\nname: x\nallowed-tools: &a Bash\n---\nbody\n", vec!["allowed-tools", unrec]),
        ("---\nname: x\nanchor: &a Bash\nallowed-tools: *a\n---\nbody\n", vec!["allowed-tools", unrec]),
        ("---\nname: x\nallowed-tools: !!str Bash\n---\nbody\n", vec!["allowed-tools", unrec]),
        ("---\nname: x\nother: {name: y, allowed-tools: Bash}\n---\nbody\n", vec!["allowed-tools"]),
        ("---\nname: x\nallowed-tools: Read\n---\nbody\n", vec!["allowed-tools"]),
        ("---\nname: x\ntags:\n  - a\n  - b\n---\n\nbody mentions allowed-tools and hooks in prose, not frontmatter.\n", vec![]),
    ] {
        assert_eq!(found(doc), want, "{doc:?}");
    }
}

#[test]
fn the_body_forms_are_found_anywhere_and_the_lookbehind_spares_prose_about_backticks() {
    assert_eq!(found("run !`ls -la` now"), ["shell-inline"]);
    assert_eq!(found("text\n```!\nls\n```\n"), ["shell-fenced"]);
    assert_eq!(found("   > ```! x"), ["shell-fenced"], "an indented or quoted fence is live in the CLI");
    assert!(found("the `!` character, like `ls`").is_empty());
    assert_eq!(found("!` `"), ["shell-inline"], "a lone space is still a run");
    assert!(found("!`\n`").is_empty(), "the span may not cross a line");
    assert!(found("!``").is_empty());
}

#[test]
fn one_leading_bom_is_honoured_and_a_second_is_not() {
    assert_eq!(found("\u{feff}---\nallowed-tools: Bash\n---\n"), ["allowed-tools"]);
    assert!(!found("\u{feff}\u{feff}---\nallowed-tools: Bash\n---\n").contains(&"allowed-tools"));
    assert_eq!(split_leading_bom("\u{feff}x"), ("x", true));
    assert_eq!(split_leading_bom("x"), ("x", false));
}

#[test]
fn the_fence_the_real_loader_reads_differently_is_flagged() {
    assert!(
        !frontmatter_fence_unrecognized("---\n\n\nname: x\n---\n"),
        "blank lines after the open are swallowed by the real loader only, and stripped from both"
    );
    assert!(!frontmatter_fence_unrecognized("---\nname: x\n---\nbody\n"), "an ordinary skill is read the same by both");
    assert!(!frontmatter_fence_unrecognized("no frontmatter"), "nothing to disagree about");
    assert!(
        frontmatter_fence_unrecognized("---\nname: a---b\nother: c\n---\nbody"),
        "a value holding --- truncates the real loader's read"
    );
}

/// The five evasion fences of decision 99f2ae1a, each live to the installed loader's own fence and clean to the line-oriented one. Written as
/// escapes, never as pasted bytes: an editor that normalises a look-alike space would turn two of them into the same fixture.
#[test]
fn each_of_the_five_fence_evasions_of_99f2ae1a_is_flagged_and_the_plain_form_is_not() {
    let fence = "frontmatter-fence-unrecognized";
    for evasion in [
        "---\nname: a\nhooks:\n  Stop: []\ndescription: x---\nbody",
        "---\u{a0}\nhooks:\n  Stop: []\n---\nbody",
        "---\r\r\nhooks:\n  Stop: []\n---\nbody",
        "---\u{feff}\nhooks:\n  Stop: []\n---\nbody",
        "---\u{b}\nhooks:\n  Stop: []\n---\nbody",
    ] {
        assert!(found(evasion).contains(&fence), "{evasion:?}");
    }
    assert_eq!(found("---\nhooks:\n  Stop: []\n---\nbody"), ["hooks"], "the control is a plain hooks block, caught by its key alone");
    assert!(!frontmatter_fence_unrecognized("---\r\n\r\nname: x\r\n---\r\n"), "a blank line after a CRLF open is not a disagreement");
}

/// `skill-permission-widening-guard`: every bundled `SKILL.md` and every file under a skill's `references/` is clean. `scripts/**` and any
/// other top-level file are not loaded as frontmatter or body by the skill renderer, so they are out of scope, as in the reference.
#[test]
fn no_bundled_skill_md_or_reference_file_of_this_repo_widens_permissions() {
    let skills = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/daemon/assets/skills");
    let in_scope = |rel: &str| rel.split('/').count() == 2 && rel.ends_with("/SKILL.md") || rel.split('/').nth(1) == Some("references");
    let files: Vec<String> = crate::fs_guard::walk_files(&skills).into_iter().filter(|rel| in_scope(rel)).collect();
    assert!(files.iter().filter(|f| f.ends_with("/SKILL.md")).count() >= 10, "found too few bundled skills under {}", skills.display());
    assert!(files.iter().any(|f| f.contains("/references/")), "found no reference file");
    let hazards: Vec<String> = files
        .iter()
        .filter_map(|rel| {
            let found = found(&crate::fs_guard::read_text(&skills.join(rel))?);
            (!found.is_empty()).then(|| format!("{rel}: {}", found.join(", ")))
        })
        .collect();
    assert!(hazards.is_empty(), "bundled skill text widens permissions:\n{}", hazards.join("\n"));
}

#[test]
fn an_empty_block_is_a_block_with_no_keys_and_a_later_close_wins_over_an_immediate_one() {
    assert!(found("---\n---\nbody\n").is_empty());
    assert_eq!(
        found("---\n---\nallowed-tools: x\n---\n").first().copied(),
        Some("allowed-tools"),
        "the group is tried first, so the block runs to the second fence"
    );
}

#[test]
fn a_read_is_incomplete_only_when_a_block_opened_and_never_closed() {
    for cut in ["---\nname: x\nallowed-tools: B", "---\r\nname: x\r\n", "---\n", "---   \n\n\n"] {
        assert!(frontmatter_read_incomplete(cut), "{cut:?}");
    }
    for whole in ["---\nname: x\n---\n", "---\n---\n", "no frontmatter at all", "", "---\nname: x\n---\nbody that goes on and on ---"] {
        assert!(!frontmatter_read_incomplete(whole), "{whole:?}");
    }
}

#[test]
fn the_open_fence_line_itself_cut_by_the_cap_is_incomplete_even_with_no_newline_yet() {
    assert!(frontmatter_read_incomplete("---"), "bare fence");
    assert!(frontmatter_read_incomplete("---  \t "), "fence plus whitespace");
    assert!(frontmatter_read_incomplete("---\u{a0}\u{fffd}"), "a multi-byte space cut in half renders as one U+FFFD");
    assert!(!frontmatter_read_incomplete("--"), "not a fence");
    assert!(!frontmatter_read_incomplete("---x"), "text after the fence is not a cut fence line");
}

#[test]
fn either_readings_close_counts_and_a_bom_is_split_off_first() {
    assert!(!frontmatter_read_incomplete("---\nname: x\n---"), "Loom's own reading closes it");
    assert!(!frontmatter_read_incomplete("\u{feff}---\nname: x\n---\n"), "one leading BOM");
    assert!(frontmatter_read_incomplete("\u{feff}---\nname: x\n"), "BOM does not hide an unclosed block");
    assert!(
        !frontmatter_read_incomplete("---\u{a0}\nname: x\n---\n"),
        "only the real loader opens (a NBSP after the fence) and only it closes"
    );
    assert!(frontmatter_read_incomplete("---\u{a0}\nname: x\n"), "opened by the real loader alone, never closed");
}

#[test]
fn every_vector_but_the_two_shell_forms_is_scanned_including_one_not_yet_invented() {
    for scanned in ["allowed-tools", "hooks", "frontmatter-unrecognized", "frontmatter-fence-unrecognized", "a-future-vector"] {
        assert!(is_scanned_permission_field(scanned), "{scanned}");
    }
    for unscanned in ["shell-inline", "shell-fenced"] {
        assert!(!is_scanned_permission_field(unscanned), "{unscanned}");
    }
}

#[test]
fn every_vector_the_detector_returns_has_both_wordings() {
    let content = "---\nallowed-tools: Bash\nhooks: x\n---\n\n!`ls`\n\n```!\nls\n```\n";
    let detected = found(content);
    assert!(
        detected.contains(&"allowed-tools") && detected.contains(&"shell-inline") && detected.contains(&"shell-fenced"),
        "{detected:?}"
    );
    for id in detected.iter().copied().chain(["frontmatter-unrecognized", "frontmatter-fence-unrecognized"]) {
        let text = vector_text(id).unwrap_or_else(|| panic!("no wording for {id}"));
        assert!(!text.terse.is_empty() && !text.verbose.is_empty(), "{id}");
    }
    assert_eq!(VECTOR_TEXT.len(), 6);
    assert!(vector_text("a-future-vector").is_none());
}

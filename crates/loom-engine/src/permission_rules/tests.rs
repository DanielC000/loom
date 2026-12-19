use super::*;

const POSIX: EnvPlatform = EnvPlatform::Posix;
const WINDOWS: EnvPlatform = EnvPlatform::Windows;

#[test]
fn a_posix_path_gets_the_double_slash_and_never_the_inert_single_slash() {
    assert_eq!(claude_absolute_glob("/home/user/.loom/skills"), "//home/user/.loom/skills");
    assert!(!claude_absolute_glob("/home/u/x").starts_with("/h"));
}

#[test]
fn a_windows_path_gets_the_lowercase_drive_and_no_colon_whatever_its_slashes() {
    assert_eq!(claude_absolute_glob("C:/Users/me/.loom/skills"), "//c/Users/me/.loom/skills");
    assert_eq!(claude_absolute_glob(r"C:\Users/me\.loom"), "//c/Users/me/.loom");
    assert_eq!(claude_absolute_glob("D:/x"), "//d/x");
}

#[test]
fn a_drive_pattern_needs_a_letter_then_colon_slash_and_no_line_break_in_the_rest() {
    assert_eq!(claude_absolute_glob("1:/x"), "/1:/x");
    assert_eq!(claude_absolute_glob("C:x"), "/C:x");
    assert_eq!(claude_absolute_glob("C:"), "/C:");
    assert_eq!(claude_absolute_glob("C:/a\nb"), "/C:/a\nb");
    assert_eq!(claude_absolute_glob("C:/"), "//c/");
}

#[test]
fn posix_emits_only_the_documented_form_and_windows_adds_the_plain_one() {
    assert_eq!(claude_absolute_glob_forms("/home/u/x", POSIX), ["//home/u/x"]);
    assert_eq!(claude_absolute_glob_forms(r"C:\Users\u\x", WINDOWS), ["//c/Users/u/x", "C:/Users/u/x"]);
}

#[test]
fn the_windows_plain_form_is_never_the_universal_one_so_both_are_always_emitted() {
    assert_eq!(claude_absolute_glob_forms("//c/x", WINDOWS), ["///c/x", "//c/x"]);
    assert_eq!(claude_absolute_glob_forms("/x", WINDOWS), ["//x", "/x"]);
}

#[test]
fn a_rule_wraps_every_form_and_never_holds_a_backslash() {
    assert_eq!(claude_absolute_rules(RuleTool::Read, "/home/u/settings", "/**", POSIX), ["Read(//home/u/settings/**)"]);
    assert_eq!(claude_absolute_rules(RuleTool::Edit, "/home/u/f.json", "", POSIX), ["Edit(//home/u/f.json)"]);
    let rules = claude_absolute_rules(RuleTool::Read, r"C:\a\b", "/**", WINDOWS);
    assert_eq!(rules, ["Read(//c/a/b/**)", "Read(C:/a/b/**)"]);
    assert!(rules.iter().all(|r| !r.contains('\\')));
}

#[test]
fn the_union_appends_what_the_list_lacked_before_the_batch_in_order_and_keeps_the_batchs_own_duplicates() {
    let mut deny = vec!["a".to_owned(), "b".to_owned()];
    union_deny(&mut deny, ["c".to_owned(), "a".to_owned(), "d".to_owned(), "c".to_owned()]);
    assert_eq!(deny, ["a", "b", "c", "d", "c"]);
    union_deny(&mut deny, ["c".to_owned(), "e".to_owned()]);
    assert_eq!(deny, ["a", "b", "c", "d", "c", "e"]);
    union_deny(&mut deny, Vec::new());
    assert_eq!(deny, ["a", "b", "c", "d", "c", "e"]);
}

// the glob-root refusal (decision 4719181f)

#[test]
fn each_glob_character_is_named_and_a_posix_backslash_is_one() {
    for (path, bad) in [("/a[b]/c", '['), ("/a]/c", ']'), ("/a*/c", '*'), ("/a?/c", '?'), (r"/a\b/c", '\\')] {
        assert_eq!(unsafe_glob_root_reason(path, POSIX), Some(format!("the character '{bad}'")), "{path}");
    }
    assert_eq!(unsafe_glob_root_reason(r"C:\Users\Jo [Admin]\.loom", WINDOWS), Some("the character '['".to_owned()));
}

#[test]
fn a_windows_separator_is_no_hit_and_braces_and_parentheses_are_literal() {
    assert_eq!(unsafe_glob_root_reason(r"C:\Users\Me\.loom", WINDOWS), None);
    assert_eq!(unsafe_glob_root_reason("C:/Users/Me (x86)/{a}/.loom", WINDOWS), None);
    assert_eq!(unsafe_glob_root_reason("/srv/{a}/(b)", POSIX), None);
}

#[test]
fn a_segment_starting_with_hash_or_bang_or_ending_in_a_space_is_a_hit_but_only_at_its_segment_edge() {
    assert_eq!(unsafe_glob_root_reason("/a/#b/c", POSIX), Some("a path segment starting with '#'".to_owned()));
    assert_eq!(unsafe_glob_root_reason("/a/!b/c", POSIX), Some("a path segment starting with '!'".to_owned()));
    assert_eq!(unsafe_glob_root_reason("/a/b /c", POSIX), Some("a path segment ending with a space".to_owned()));
    assert_eq!(unsafe_glob_root_reason("/a/b#/c!/d e", POSIX), None);
    assert_eq!(unsafe_glob_root_reason("/a/ b/c", POSIX), None);
}

#[test]
fn a_character_hit_wins_over_a_segment_hit() {
    assert_eq!(unsafe_glob_root_reason("/#a/b[1]", POSIX), Some("the character '['".to_owned()));
}

#[test]
fn the_refusal_text_is_the_references_and_names_the_opt_out() {
    let refusal = assert_glob_safe_root("LOOM_HOME", &["", "/a[b]/.loom"], POSIX, false).unwrap_err();
    assert_eq!(
        refusal.to_string(),
        "Refusing to spawn: the configured LOOM_HOME \"/a[b]/.loom\" contains the character '['. Claude Code reads permission-rule paths as gitignore patterns, so a deny rule built from this path would silently stop matching the real directory and FAIL OPEN. Move or rename it to a path without [ ] * ? \\ , segments starting with # or !, or segments ending in a space. To spawn anyway, start the daemon with LOOM_ALLOW_UNSAFE_DENY_ROOTS=1: the deny rule for \"/a[b]/.loom\" may then not match, and agents may be able to write there."
    );
}

#[test]
fn the_opt_out_passes_every_unsafe_path_and_a_safe_or_empty_one_never_needs_it() {
    assert!(assert_glob_safe_root("X", &["/a[b]", "/c*"], POSIX, true).is_ok());
    assert!(assert_glob_safe_root("X", &["/plain", ""], POSIX, false).is_ok());
}

#[test]
fn the_second_form_of_a_root_is_checked_too() {
    let refusal = assert_glob_safe_root("X", &["/plain", "/real?"], POSIX, false).unwrap_err();
    assert_eq!((refusal.path.as_str(), refusal.reason.as_str()), ("/real?", "the character '?'"));
}

// the boot lines (decision 4719181f; TS `loomHomeUnsafeDenyRootBootLine`, `claudeConfigDirUnsafeDenyRootBootLine`)

const HOME_OFF: &str = "[boot] LOOM_HOME \"/a[b]/.loom\" contains the character '['; every agent session spawn will be REFUSED, because its LOOM_HOME deny rules would silently fail to match. Move LOOM_HOME to a path without glob characters, or start the daemon with LOOM_ALLOW_UNSAFE_DENY_ROOTS=1 to spawn anyway (the deny may then fail open)";
const HOME_ON: &str = "[boot] LOOM_HOME \"/a[b]/.loom\" contains the character '['; LOOM_ALLOW_UNSAFE_DENY_ROOTS=1 is set, so sessions will spawn but the LOOM_HOME deny rules may not match (the deny may fail open)";
const CONFIG_OFF: &str = "[boot] CLAUDE_CONFIG_DIR \"/c/#x/.claude\" contains a path segment starting with '#'; every spawn of a transcript-deny role (the Platform Lead included) will be REFUSED, because its transcript deny rules would silently fail to match. Move it to a path without glob characters, or start the daemon with LOOM_ALLOW_UNSAFE_DENY_ROOTS=1 to spawn anyway (the deny may then fail open)";
const CONFIG_ON: &str = "[boot] CLAUDE_CONFIG_DIR \"/c/#x/.claude\" contains a path segment starting with '#'; LOOM_ALLOW_UNSAFE_DENY_ROOTS=1 is set, so sessions will spawn but the transcript deny rules may not match (the deny may fail open)";

#[test]
fn the_home_line_is_the_references_text_with_the_opt_out_off() {
    assert_eq!(loom_home_unsafe_deny_root_boot_line(&["/a[b]/.loom"], POSIX, false).as_deref(), Some(HOME_OFF));
}

#[test]
fn the_home_line_says_sessions_will_spawn_with_the_opt_out_on() {
    assert_eq!(loom_home_unsafe_deny_root_boot_line(&["/a[b]/.loom"], POSIX, true).as_deref(), Some(HOME_ON));
}

#[test]
fn the_home_line_names_the_first_unsafe_path_and_is_silent_when_all_are_safe() {
    let line = |paths: &[&str]| loom_home_unsafe_deny_root_boot_line(paths, POSIX, false);
    assert_eq!(line(&["/a[b]/.loom", "/real/.loom"]).as_deref(), Some(HOME_OFF));
    assert_eq!(line(&["/real/.loom", "/a[b]/.loom"]).as_deref(), Some(HOME_OFF));
    let both = line(&["/x?/.loom", "/a[b]/.loom"]).unwrap();
    assert!(both.contains("\"/x?/.loom\"") && !both.contains("/a[b]"), "{both}");
    assert_eq!(line(&["/real/.loom", "/also/.loom"]), None);
    assert_eq!(line(&[]), None);
}

#[test]
fn the_home_line_judges_the_path_by_the_platforms_rule() {
    let windows = r"C:\Users\Jo\.loom";
    assert_eq!(loom_home_unsafe_deny_root_boot_line(&[windows], WINDOWS, false), None);
    let posix = loom_home_unsafe_deny_root_boot_line(&[windows], POSIX, false).unwrap();
    assert!(posix.contains(r#""C:\Users\Jo\.loom" contains the character '\'"#), "{posix}");
}

#[test]
fn the_config_dir_line_is_the_references_text_in_both_polarities() {
    assert_eq!(claude_config_dir_unsafe_deny_root_boot_line(Some("/c/#x/.claude"), POSIX, false).as_deref(), Some(CONFIG_OFF));
    assert_eq!(claude_config_dir_unsafe_deny_root_boot_line(Some("/c/#x/.claude"), POSIX, true).as_deref(), Some(CONFIG_ON));
}

#[test]
fn the_config_dir_line_is_silent_when_unset_empty_or_safe() {
    assert_eq!(claude_config_dir_unsafe_deny_root_boot_line(None, POSIX, false), None);
    assert_eq!(claude_config_dir_unsafe_deny_root_boot_line(Some(""), POSIX, false), None);
    assert_eq!(claude_config_dir_unsafe_deny_root_boot_line(Some("/c/.claude"), POSIX, false), None);
    assert_eq!(claude_config_dir_unsafe_deny_root_boot_line(Some(r"C:\Users\Jo\.claude"), WINDOWS, true), None);
}

/// The reference's own four templates, extracted from the in-repo copy of `pty/loom-home-deny.ts`, rendered and compared with what the Rust prints,
/// so no wording is hand-copied twice.
#[test]
fn the_four_boot_templates_are_the_reference_copys_text() {
    const REFERENCE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/daemon/src/pty/loom-home-deny.ts"));
    let templates: Vec<&str> = REFERENCE
        .lines()
        .map(|line| line.trim().trim_end_matches(';'))
        .filter_map(|line| line.strip_prefix("? `").or_else(|| line.strip_prefix(": `")))
        .filter_map(|line| line.strip_suffix('`'))
        .filter(|template| template.starts_with("[boot] "))
        .collect();
    assert_eq!(templates.len(), 4, "the home on and off, the config dir on and off: {templates:?}");
    let render = |template: &str, subject: &str, reason: &str| {
        template
            .replace("${p}", subject)
            .replace("${dir}", subject)
            .replace("${reason}", reason)
            .replace("${ALLOW_UNSAFE_DENY_ROOTS_ENV}", ALLOW_UNSAFE_DENY_ROOTS_ENV_VAR)
    };
    let (home, config, reason) = ("/a[b]/.loom", "/c[d]/.claude", "the character '['");
    let ours = [
        loom_home_unsafe_deny_root_boot_line(&[home], POSIX, true),
        loom_home_unsafe_deny_root_boot_line(&[home], POSIX, false),
        claude_config_dir_unsafe_deny_root_boot_line(Some(config), POSIX, true),
        claude_config_dir_unsafe_deny_root_boot_line(Some(config), POSIX, false),
    ];
    let subjects = [home, home, config, config];
    for ((template, ours), subject) in templates.iter().zip(ours).zip(subjects) {
        assert_eq!(Some(render(template, subject, reason)), ours);
    }
}

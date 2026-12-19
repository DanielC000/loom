use std::fs;

use super::*;
use crate::testing::{read, write, Tmp};

#[test]
fn the_entries_are_the_skills_then_the_local_settings_file_then_the_quarantine_directory() {
    assert_eq!(
        exclude_entries(&["a".into(), ".loom-skills.json".into()]),
        ["/.claude/skills/a", "/.claude/skills/.loom-skills.json", "/.claude/settings.local.json", "/.claude/.loom-quarantined-skills/"]
    );
}

#[test]
fn only_the_missing_entries_are_appended_under_one_header_and_a_second_call_adds_nothing() {
    let t = Tmp::new();
    write(&t.path().join("info").join("exclude"), "# mine\n/.claude/skills/a\n");
    hide_from_git(t.path(), &["a".into(), "b".into()]);
    let first = read(&t.path().join("info").join("exclude"));
    assert_eq!(
        first,
        "# mine\n/.claude/skills/a\n# loom-managed exclusions (injected per session; do not commit)\n/.claude/skills/b\n/.claude/settings.local.json\n/.claude/.loom-quarantined-skills/\n"
    );
    hide_from_git(t.path(), &["a".into(), "b".into()]);
    assert_eq!(read(&t.path().join("info").join("exclude")), first);
}

#[test]
fn a_file_with_no_trailing_newline_gets_one_and_crlf_lines_still_count_as_listed() {
    let t = Tmp::new();
    write(&t.path().join("info").join("exclude"), "keep");
    hide_from_git(t.path(), &[]);
    assert!(read(&t.path().join("info").join("exclude")).starts_with("keep\n# loom-managed"));
    write(
        &t.path().join("info").join("exclude"),
        "/.claude/settings.local.json\r\n/.claude/.loom-quarantined-skills/\r\n/.claude/skills/a\r\n",
    );
    hide_from_git(t.path(), &["a".into()]);
    assert_eq!(read(&t.path().join("info").join("exclude")).matches("# loom-managed").count(), 0, "nothing was missing");
}

#[test]
fn a_missing_info_directory_is_created_and_a_link_in_the_way_is_refused_not_followed() {
    let t = Tmp::new();
    hide_from_git(t.path(), &["a".into()]);
    assert!(read(&t.path().join("info").join("exclude")).contains("/.claude/skills/a"));
    let t2 = Tmp::new();
    let outside = t2.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let git = t2.path().join("git");
    fs::create_dir_all(&git).unwrap();
    if crate::testing::link_dir(&outside, &git.join("info")) {
        hide_from_git(&git, &["a".into()]);
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0, "nothing is written through the link");
        crate::testing::unlink_dir(&git.join("info"));
    }
}

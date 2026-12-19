use std::fs;

use serde_json::json;

use super::*;
use crate::testing::{bundle, fixture, link_dir, read, skill_text, unlink_dir, write};

fn store_md(s: &SkillStore, name: &str) -> String {
    read(&s.skill_md(name))
}

fn row(s: &SkillStore, name: &str) -> serde_json::Value {
    s.list_skills().into_iter().find(|r| r["name"] == name).unwrap()
}

/// `w` seeded at v1, then shipped at v2.
fn behind() -> (crate::testing::Tmp, SkillStore) {
    let (t, s) = fixture();
    let (v1, v2) = (skill_text("w", "v1"), skill_text("w", "v2"));
    bundle(&s, "w", &[("SKILL.md", v1.as_str()), ("references/r.md", "ref v1")]);
    s.seed_global_skills().unwrap();
    bundle(&s, "w", &[("SKILL.md", v2.as_str()), ("references/r.md", "ref v2")]);
    (t, s)
}

#[test]
fn a_first_boot_copies_each_bundled_skill_whole_and_records_every_base() {
    let (_t, s) = fixture();
    let md = skill_text("w", "v1");
    bundle(&s, "w", &[("SKILL.md", md.as_str()), ("references/r.md", "ref"), ("scripts/t.sh", "echo")]);
    write(&s.assets_dir().join("a-file-not-a-skill"), "ignored");
    assert_eq!(s.seed_global_skills().unwrap(), ["w"]);
    assert_eq!(store_md(&s, "w"), md);
    assert_eq!(read(&s.skills_dir().join("w").join("scripts").join("t.sh")), "echo");
    assert_eq!(read(&s.base_file("w")), md);
    assert_eq!(read(&s.base_dir().join("w").join("references").join("r.md")), "ref");
    assert!(s.seed_global_skills().unwrap().is_empty(), "a second boot seeds nothing new");
}

#[test]
fn a_pristine_skill_advances_to_the_shipped_text_at_boot() {
    let (_t, s) = behind();
    assert_eq!(s.auto_fast_forward_pristine_skills(), ["w"]);
    assert_eq!(store_md(&s, "w"), skill_text("w", "v2"));
    assert_eq!(read(&s.skills_dir().join("w").join("references").join("r.md")), "ref v2");
    let r = row(&s, "w");
    assert_eq!((&r["customized"], &r["updateAvailable"]), (&json!(false), &json!(false)));
    assert_eq!(s.skill_provenance("w"), Some(Provenance::Human), "the fast-forward goes through adopt, which stamps");
}

#[test]
fn a_customized_skill_is_never_advanced_at_boot_and_keeps_waiting_for_an_adopt() {
    let (_t, s) = behind();
    let edited = skill_text("w", "my own v1");
    write(&s.skill_md("w"), &edited);
    s.seed_global_skills().unwrap();
    s.seed_global_skills().unwrap();
    assert_eq!(store_md(&s, "w"), edited, "boot overwrote a customized SKILL.md");
    let r = row(&s, "w");
    assert_eq!((&r["mdCustomized"], &r["mdUpdateAvailable"]), (&json!(true), &json!(true)));
    assert!(s.skill_update_available("w"));
}

#[test]
fn a_customized_skill_md_does_not_hold_back_a_pristine_reference_file_and_an_edited_file_does_not_hold_back_the_others() {
    let (_t, s) = behind();
    write(&s.skill_md("w"), "my own text");
    bundle(&s, "w", &[("references/second.md", "second v2")]);
    write(&s.skills_dir().join("w").join("references").join("second.md"), "my second edit");
    write(&s.base_dir().join("w").join("references").join("second.md"), "second v1");
    s.seed_global_skills().unwrap();
    assert_eq!(store_md(&s, "w"), "my own text");
    assert_eq!(read(&s.skills_dir().join("w").join("references").join("r.md")), "ref v2", "the pristine file advanced on its own");
    assert_eq!(read(&s.skills_dir().join("w").join("references").join("second.md")), "my second edit", "the edited one was left");
}

#[test]
fn a_legacy_customized_skill_with_no_base_reads_customized_with_no_update_until_a_newer_asset_ships() {
    let (_t, s) = fixture();
    let v1 = skill_text("w", "v1");
    bundle(&s, "w", &[("SKILL.md", v1.as_str())]);
    write(&s.skill_md("w"), "edited before bases existed");
    s.seed_global_skills().unwrap();
    assert_eq!(read(&s.base_file("w")), v1, "base starts as shipped, the safe direction");
    let r = row(&s, "w");
    assert_eq!((&r["customized"], &r["updateAvailable"]), (&json!(true), &json!(false)));
    let v2 = skill_text("w", "v2");
    bundle(&s, "w", &[("SKILL.md", v2.as_str())]);
    s.seed_global_skills().unwrap();
    assert_eq!(store_md(&s, "w"), "edited before bases existed");
    assert_eq!(row(&s, "w")["updateAvailable"], true);
}

#[test]
fn the_seed_never_removes_a_store_directory_that_is_not_bundled() {
    let (_t, s) = behind();
    write(&s.skills_dir().join("my-own").join("SKILL.md"), "mine");
    write(&s.skills_dir().join("my-own").join("references").join("x.md"), "x");
    write(&s.skills_dir().join("agent-made").join("SKILL.md"), "a");
    fs::create_dir_all(s.skills_dir().join("empty-dir")).unwrap();
    write(&s.skills_dir().join("stray-file.txt"), "stray");
    write(&s.base_dir().join("my-own.md"), "an orphan base");
    s.seed_global_skills().unwrap();
    s.seed_global_skills().unwrap();
    assert_eq!(read(&s.skills_dir().join("my-own").join("SKILL.md")), "mine");
    assert_eq!(read(&s.skills_dir().join("my-own").join("references").join("x.md")), "x");
    assert!(s.skills_dir().join("agent-made").join("SKILL.md").exists());
    assert!(s.skills_dir().join("empty-dir").is_dir() && s.skills_dir().join("stray-file.txt").is_file());
    assert_eq!(read(&s.base_dir().join("my-own.md")), "an orphan base");
}

#[test]
fn an_existing_skill_md_is_never_overwritten_but_a_new_asset_file_is_backfilled_and_a_hollow_dir_is_reseeded() {
    let (_t, s) = fixture();
    let md = skill_text("w", "v1");
    bundle(&s, "w", &[("SKILL.md", md.as_str())]);
    bundle(&s, "hollow", &[("SKILL.md", "hollow shipped")]);
    write(&s.skill_md("w"), "user edit");
    fs::create_dir_all(s.skills_dir().join("hollow").join("references")).unwrap();
    bundle(&s, "w", &[("NOTICE", "new in this release")]);
    assert_eq!(s.seed_global_skills().unwrap(), ["hollow"]);
    assert_eq!(store_md(&s, "w"), "user edit");
    assert_eq!(read(&s.skills_dir().join("w").join("NOTICE")), "new in this release");
    assert_eq!(store_md(&s, "hollow"), "hollow shipped");
}

#[test]
fn an_unreadable_asset_dir_seeds_nothing_and_does_not_run_the_retire() {
    let (t, _s) = fixture();
    let s = SkillStore::new(t.path().join("h"), t.path().join("no-such-assets"));
    write(&s.skill_md("pickup"), "old");
    write(&s.base_file("pickup"), "old");
    assert!(s.seed_global_skills().unwrap().is_empty());
    assert!(s.skill_md("pickup").exists(), "the retire ran although the bundled set could not be read");
}

#[test]
fn only_a_pristine_allowlisted_name_that_is_no_longer_bundled_is_retired() {
    let (_t, s) = fixture();
    bundle(&s, "keep-me", &[("SKILL.md", "x")]);
    for (name, mine, base) in [
        ("pickup", Some("same"), Some("same")),
        ("doc-hygiene", Some("edited"), Some("original")),
        ("session-end", Some("no base on record"), None),
        ("task-start", Some("same\r\n"), Some("same  ")),
        ("not-on-the-list", Some("same"), Some("same")),
    ] {
        if let Some(m) = mine {
            write(&s.skill_md(name), m);
        }
        if let Some(b) = base {
            write(&s.base_file(name), b);
        }
    }
    write(&s.skill_md("research"), "same");
    write(&s.base_file("research"), "same");
    bundle(&s, "research", &[("SKILL.md", "re-shipped")]);
    assert_eq!(s.retire_orphaned_bundled_skill_dirs(), ["pickup", "task-start"]);
    assert!(!s.skills_dir().join("pickup").exists() && !s.base_file("pickup").exists(), "the retired dir and its base go together");
    assert!(s.skills_dir().join("doc-hygiene").exists(), "an edited copy is never touched");
    assert!(s.skills_dir().join("session-end").exists(), "a missing base is not proof of pristine");
    assert!(s.skills_dir().join("not-on-the-list").exists(), "asset absence alone never retires a dir");
    assert!(s.skills_dir().join("research").exists(), "a name that is bundled again is never touched");
}

#[test]
fn an_unreadable_bundled_set_retires_nothing_while_a_readable_one_retires_the_same_pristine_copy() {
    let (_t, s) = fixture();
    write(&s.skill_md("pickup"), "same");
    write(&s.base_file("pickup"), "same");
    fs::remove_dir_all(s.assets_dir()).unwrap();
    assert!(s.retire_orphaned_bundled_skill_dirs().is_empty());
    assert!(s.skill_md("pickup").exists() && s.base_file("pickup").exists(), "an unreadable set deleted store content");
    fs::create_dir_all(s.assets_dir()).unwrap();
    assert_eq!(s.retire_orphaned_bundled_skill_dirs(), ["pickup"]);
}

#[test]
fn retiring_never_deletes_a_base_snapshot_through_a_skill_base_that_is_a_link() {
    let (t, s) = fixture();
    let outside = t.path().join("outside");
    write(&outside.join("pickup.md"), "same");
    write(&s.skill_md("pickup"), "same");
    assert!(link_dir(&outside, &s.base_dir()), "this platform could not make a directory link");
    assert_eq!(s.retire_orphaned_bundled_skill_dirs(), ["pickup"], "the store copy equals the base it reads through the link");
    assert!(!s.skills_dir().join("pickup").exists());
    assert_eq!(read(&outside.join("pickup.md")), "same", "the retire deleted a file outside the store through the link");
    unlink_dir(&s.base_dir());
}

#[test]
fn a_fresh_seed_that_cannot_copy_a_bundled_skill_is_an_error_and_not_a_warning() {
    let (_t, s) = fixture();
    bundle(&s, "w", &[("SKILL.md", "shipped")]);
    write(&s.skills_dir().join("w"), "a file where the directory should go");
    assert!(s.seed_global_skills().is_err());
    assert!(!s.base_file("w").exists(), "the seed went on past the failed copy");
}

#[test]
fn a_base_snapshot_that_cannot_be_written_is_an_error_and_not_a_warning() {
    let (_t, s) = fixture();
    bundle(&s, "w", &[("SKILL.md", "shipped")]);
    write(&s.base_dir(), "a file where the snapshot directory should go");
    assert!(s.seed_base_snapshots().is_err());
    assert!(s.seed_global_skills().is_err());
}

/// The combined effect of the fail-closed seed and the link guard: where the reference follows a link at `<home>/skills` or
/// `<home>/skill-base` and boots, the seed here fails, and the error names the path and says why.
#[test]
fn a_link_at_the_skills_or_the_base_directory_fails_the_seed_naming_the_path_and_the_reason() {
    for linked in ["skills", "skill-base"] {
        let (t, s) = fixture();
        bundle(&s, "w", &[("SKILL.md", "shipped")]);
        let outside = t.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        let path = s.home().join(linked);
        if linked == "skills" {
            fs::remove_dir_all(&path).unwrap();
        }
        assert!(link_dir(&outside, &path), "this platform could not make a directory link");
        let message = s.seed_global_skills().unwrap_err().to_string();
        assert!(message.contains(&path.display().to_string()), "{message}");
        assert!(message.contains("link") && message.contains("never writes through"), "{message}");
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0, "the seed wrote through the {linked} link");
        unlink_dir(&path);
    }
}

#[test]
fn a_colliding_agent_skill_moves_aside_intact_with_its_stamp_and_the_bundled_one_is_seeded_clean() {
    let (_t, s) = fixture();
    let shipped = skill_text("worker", "shipped");
    bundle(&s, "worker", &[("SKILL.md", shipped.as_str())]);
    write(&s.skill_md("worker"), "---\nname: worker\ndescription: written by an agent\n---\n\nagent body\n");
    write(&s.skills_dir().join("worker").join("notes.md"), "agent notes");
    assert!(s.stamp_skill_provenance_agent("worker"));
    assert_eq!(s.seed_global_skills().unwrap(), ["worker"]);
    assert_eq!(store_md(&s, "worker"), shipped);
    let moved = s.skills_dir().join("worker-agent-renamed");
    assert!(
        read(&moved.join("SKILL.md")).starts_with("---\nname: worker-agent-renamed\ndescription: written by an agent\n---\n\nagent body")
    );
    assert_eq!(read(&moved.join("notes.md")), "agent notes");
    assert_eq!(s.skill_provenance("worker-agent-renamed"), Some(Provenance::Agent));
    assert_eq!(s.skill_provenance("worker"), None, "the old name's stamp is cleared");
}

#[test]
fn a_human_stamped_or_unstamped_collision_is_never_moved() {
    let (_t, s) = fixture();
    let md = skill_text("w", "shipped");
    bundle(&s, "w", &[("SKILL.md", md.as_str())]);
    write(&s.skill_md("w"), "a human's own copy");
    assert!(s.stamp_skill_provenance_human("w"));
    assert_eq!(s.rename_aside_agent_collision("w"), None);
    s.clear_skill_provenance("w");
    assert_eq!(s.rename_aside_agent_collision("w"), None);
    assert_eq!(store_md(&s, "w"), "a human's own copy");
}

#[test]
fn the_rename_aside_picks_a_free_numbered_name_and_never_a_bundled_one() {
    let (_t, s) = fixture();
    bundle(&s, "w", &[("SKILL.md", "shipped")]);
    bundle(&s, "w-agent-renamed-2", &[("SKILL.md", "another shipped skill")]);
    write(&s.skill_md("w"), "agent copy");
    write(&s.skill_md("w-agent-renamed"), "taken");
    assert!(s.stamp_skill_provenance_agent("w"));
    let r = s.rename_aside_agent_collision("w").unwrap();
    assert_eq!(r, RenameAside { new_name: Some("w-agent-renamed-3".into()), stamp_cleared: true });
    assert_eq!(read(&s.skill_md("w-agent-renamed")), "taken");
}

#[test]
fn a_dangling_agent_stamp_with_no_directory_is_cleared_and_a_failed_clear_skips_the_seed_for_that_boot() {
    let (_t, s) = fixture();
    bundle(&s, "w", &[("SKILL.md", "shipped")]);
    assert!(s.stamp_skill_provenance_agent("w"));
    let blocker = s.home().join("skill-provenance.json.tmp");
    fs::create_dir_all(&blocker).unwrap();
    assert_eq!(s.rename_aside_agent_collision("w"), Some(RenameAside { new_name: None, stamp_cleared: false }));
    assert!(s.seed_global_skills().unwrap().is_empty(), "the name was seeded over a stamp that could not be cleared");
    assert!(!s.skill_md("w").exists());
    fs::remove_dir_all(blocker).unwrap();
    assert_eq!(s.seed_global_skills().unwrap(), ["w"], "the next boot clears the stamp and seeds");
    assert_eq!(s.skill_provenance("w"), None);
}

#[test]
fn the_frontmatter_rename_changes_the_name_line_only_and_keeps_a_bom_and_crlf() {
    assert_eq!(
        rename_frontmatter_name("---\nname: old\ndescription: d\n---\nbody name: old\n", "new"),
        "---\nname: new\ndescription: d\n---\nbody name: old\n"
    );
    assert_eq!(rename_frontmatter_name("\u{feff}---\r\nname: old\r\n---\r\n", "new"), "\u{feff}---\r\nname: new\r\n---\r\n");
    assert_eq!(
        rename_frontmatter_name("---\nname:\ndescription: d\n---\n", "new"),
        "---\nname: new\ndescription: d\n---\n",
        "an empty name does not eat the next line"
    );
    assert_eq!(rename_frontmatter_name("---\ndescription: d\n---\n", "new"), "---\ndescription: d\n---\n");
    assert_eq!(rename_frontmatter_name("no frontmatter", "new"), "no frontmatter");
    assert_eq!(rename_frontmatter_name("---\nname: old\nnever closed", "new"), "---\nname: old\nnever closed");
}

#[test]
fn a_user_store_copy_that_later_ships_as_a_bundled_asset_reads_as_one_pristine_bundled_skill() {
    let (_t, s) = fixture();
    let md = skill_text("codescape", "doctrine");
    write(&s.skill_md("codescape"), &md);
    assert!(!s.list_skills().iter().any(|r| r["bundled"] == true), "before the asset ships it is a plain user skill");
    bundle(&s, "codescape", &[("SKILL.md", md.as_str())]);
    assert!(s.seed_global_skills().unwrap().is_empty(), "nothing is newly seeded: the store copy was already there");
    let rows: Vec<_> = s.list_skills().into_iter().filter(|r| r["name"] == "codescape").collect();
    assert_eq!(rows.len(), 1, "no shadow or duplicate");
    assert_eq!((&rows[0]["bundled"], &rows[0]["customized"], &rows[0]["updateAvailable"]), (&json!(true), &json!(false), &json!(false)));
    assert_eq!(read(&s.base_file("codescape")), md, "its base is recorded from the shipped text");
}

/// A store over `<tmp>/<assets_name>` with one bundled skill `w` written under `<tmp>/<real>`.
fn store_over(t: &crate::testing::Tmp, assets: &std::path::Path, home: &str) -> SkillStore {
    let s = SkillStore::new(t.path().join(home), assets);
    fs::create_dir_all(s.skills_dir()).unwrap();
    s
}

#[cfg(windows)]
#[test]
fn a_bundled_directory_ending_in_a_dot_reads_as_missing_though_win32_would_open_the_stripped_one() {
    let t = crate::testing::Tmp::new();
    write(&t.path().join("a").join("w").join("SKILL.md"), &skill_text("w", "v1"));
    let dotted = t.path().join("a.");
    assert!(fs::read_dir(&dotted).is_ok(), "premise: std opens `a.` as `a` on this host");
    assert_eq!(store_over(&t, &t.path().join("a"), "h1").seed_global_skills().unwrap(), ["w"]);
    let aliased = store_over(&t, &dotted, "h2");
    assert!(aliased.seed_global_skills().unwrap().is_empty());
    assert!(aliased.bundled_names().is_empty());
    assert!(aliased.try_bundled_names().is_err());
    assert!(aliased.assets_dir() == dotted, "the configured path itself is kept");
}

#[cfg(unix)]
#[test]
fn a_bundled_directory_ending_in_a_dot_is_an_ordinary_name_off_windows() {
    let t = crate::testing::Tmp::new();
    write(&t.path().join("a.").join("w").join("SKILL.md"), &skill_text("w", "v1"));
    assert_eq!(store_over(&t, &t.path().join("a."), "h").seed_global_skills().unwrap(), ["w"]);
}

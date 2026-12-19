use std::fs;

use super::*;
use crate::testing::{bundle, fixture, read, skill_text, write};

#[test]
fn a_file_with_a_nul_in_its_first_8000_bytes_is_binary_and_an_unreadable_one_is_not() {
    let (t, _s) = fixture();
    let p = t.path().join("f");
    fs::write(&p, [b'a', 0, b'b']).unwrap();
    assert!(is_binary_file(&p));
    let mut late = vec![b'a'; 8000];
    late.push(0);
    fs::write(&p, late).unwrap();
    assert!(!is_binary_file(&p), "a NUL past the sniffed prefix does not count");
    assert!(!is_binary_file(&t.path().join("missing")));
}

#[test]
fn the_bundled_set_is_the_asset_directories_only_and_an_unreadable_one_is_an_error_not_an_empty_set() {
    let (_t, s) = fixture();
    bundle(&s, "b", &[("SKILL.md", "x")]);
    bundle(&s, "a", &[("SKILL.md", "x")]);
    write(&s.assets_dir().join("a-file"), "x");
    assert_eq!(s.try_bundled_names().unwrap().into_iter().collect::<Vec<_>>(), ["a", "b"]);
    fs::remove_dir_all(s.assets_dir()).unwrap();
    assert_eq!(s.try_bundled_names(), Err(BundledSetUnreadable));
    assert!(s.bundled_names().is_empty(), "the infallible read keeps the reference's empty set for the fail-safe callers");
}

#[test]
fn one_entry_that_cannot_be_listed_makes_the_whole_set_unknown() {
    use std::ffi::OsString;
    let ok = |n: &str, dir: bool| Ok((OsString::from(n), dir));
    let bad = || Err(std::io::Error::other("entry"));
    assert_eq!(bundled_from([ok("a", true), ok("f", false)].into_iter()).unwrap().into_iter().collect::<Vec<_>>(), ["a"]);
    assert_eq!(bundled_from([ok("a", true), bad(), ok("b", true)].into_iter()), Err(BundledSetUnreadable));
}

#[test]
fn the_extra_files_are_every_file_but_skill_md_sorted_and_the_walk_is_the_store_side_only() {
    let (_t, s) = fixture();
    write(&s.skills_dir().join("w").join("SKILL.md"), "x");
    write(&s.skills_dir().join("w").join("references").join("b.md"), "x");
    write(&s.skills_dir().join("w").join("references").join("a.md"), "x");
    write(&s.skills_dir().join("w").join("NOTICE"), "x");
    bundle(&s, "w", &[("only-in-assets.md", "x")]);
    assert_eq!(s.extra_file_rel_paths("w"), ["NOTICE", "references/a.md", "references/b.md"]);
}

#[test]
fn a_missing_base_reads_as_shipped_for_skill_md_and_as_mine_for_every_other_file() {
    let (_t, s) = fixture();
    bundle(&s, "w", &[("SKILL.md", "shipped v2"), ("references/r.md", "ref shipped v2")]);
    write(&s.skills_dir().join("w").join("SKILL.md"), "mine");
    write(&s.skills_dir().join("w").join("references").join("r.md"), "ref old seed");
    let md = s.three_versions("w").unwrap();
    assert_eq!((md.base.as_str(), md.customized(), md.update_available()), ("shipped v2", true, false));
    let r = s.file_three_versions("w", "references/r.md").unwrap();
    assert_eq!((r.base.as_str(), r.customized(), r.update_available()), ("ref old seed", false, true));
}

#[test]
fn a_binary_file_one_with_no_shipped_counterpart_and_one_with_no_store_copy_are_not_tracked() {
    let (_t, s) = fixture();
    bundle(&s, "w", &[("SKILL.md", "x"), ("references/text.md", "t"), ("scripts/tool.bin", "b")]);
    write(&s.skills_dir().join("w").join("SKILL.md"), "x");
    write(&s.skills_dir().join("w").join("references").join("text.md"), "t");
    fs::create_dir_all(s.skills_dir().join("w").join("scripts")).unwrap();
    fs::write(s.skills_dir().join("w").join("scripts").join("tool.bin"), [1u8, 0, 2]).unwrap();
    write(&s.skills_dir().join("w").join("references").join("removed-from-bundle.md"), "old");
    assert!(s.file_three_versions("w", "references/text.md").is_some());
    assert!(s.file_three_versions("w", "scripts/tool.bin").is_none(), "binary");
    assert!(s.file_three_versions("w", "references/removed-from-bundle.md").is_none(), "no shipped counterpart");
    assert!(s.file_three_versions("w", "references/never-copied.md").is_none(), "no store copy");
}

#[test]
fn the_per_file_base_backfill_records_mine_once_and_skips_binary_and_unshipped_files() {
    let (_t, s) = fixture();
    bundle(&s, "w", &[("SKILL.md", "x"), ("references/r.md", "shipped")]);
    write(&s.skills_dir().join("w").join("SKILL.md"), "x");
    write(&s.skills_dir().join("w").join("references").join("r.md"), "what the store has");
    write(&s.skills_dir().join("w").join("references").join("gone.md"), "unshipped");
    assert_eq!(s.seed_file_base_snapshots(), ["w/references/r.md"]);
    assert_eq!(read(&s.base_dir().join("w").join("references").join("r.md")), "what the store has");
    assert!(s.seed_file_base_snapshots().is_empty(), "seed-if-absent: a second pass records nothing");
    assert!(!s.base_dir().join("w").join("references").join("gone.md").exists());
}

#[test]
fn an_advance_backs_the_overwritten_file_up_once_ever() {
    let (_t, s) = fixture();
    bundle(&s, "w", &[("SKILL.md", "x"), ("references/r.md", "v2")]);
    write(&s.skills_dir().join("w").join("SKILL.md"), "x");
    write(&s.skills_dir().join("w").join("references").join("r.md"), "v1");
    s.advance_extra_file("w", "references/r.md", "v2").unwrap();
    let backup = s.base_dir().join(".pre-ff-backups").join("w").join("references").join("r.md");
    assert_eq!(read(&backup), "v1");
    assert_eq!(read(&s.skills_dir().join("w").join("references").join("r.md")), "v2");
    assert_eq!(read(&s.base_dir().join("w").join("references").join("r.md")), "v2");
    s.advance_extra_file("w", "references/r.md", "v3").unwrap();
    assert_eq!(read(&backup), "v1", "the backup hedges the first overwrite only");
}

#[test]
fn only_a_pristine_out_of_date_file_advances_and_each_file_is_judged_alone() {
    let (_t, s) = fixture();
    bundle(
        &s,
        "w",
        &[("SKILL.md", "x"), ("references/pristine.md", "new"), ("references/edited.md", "new"), ("references/current.md", "same")],
    );
    let store = s.skills_dir().join("w");
    write(&store.join("SKILL.md"), "customized skill md");
    for (f, text) in [("pristine.md", "old"), ("edited.md", "my edit"), ("current.md", "same")] {
        write(&store.join("references").join(f), text);
    }
    write(&s.base_dir().join("w").join("references").join("pristine.md"), "old");
    write(&s.base_dir().join("w").join("references").join("edited.md"), "old");
    write(&s.base_dir().join("w").join("references").join("current.md"), "same");
    assert_eq!(s.advance_pristine_extra_files("w").unwrap(), ["references/pristine.md"]);
    assert_eq!(read(&store.join("references").join("pristine.md")), "new");
    assert_eq!(read(&store.join("references").join("edited.md")), "my edit", "an edited file is never overwritten");
    assert_eq!(s.extra_files_state("w"), (true, true), "the edited file still reads customized with an update behind it");
}

#[test]
fn a_line_ending_only_difference_is_neither_customized_nor_an_update() {
    let (_t, s) = fixture();
    let text = skill_text("w", "line one\nline two");
    bundle(&s, "w", &[("SKILL.md", text.as_str())]);
    write(&s.skills_dir().join("w").join("SKILL.md"), &text.replace('\n', "\r\n"));
    s.seed_base_snapshots().unwrap();
    let (customized, update) = s.customization_state("w", &read(&s.skills_dir().join("w").join("SKILL.md")));
    assert!(!customized && !update);
}

#[test]
fn a_line_ending_only_difference_in_a_reference_file_is_neither_customized_nor_an_update() {
    let (_t, s) = fixture();
    bundle(&s, "w", &[("SKILL.md", "x"), ("references/r.md", "one\ntwo\n")]);
    write(&s.skills_dir().join("w").join("SKILL.md"), "x");
    write(&s.skills_dir().join("w").join("references").join("r.md"), "one\r\ntwo\r\n");
    write(&s.file_base_path("w", "references/r.md"), "one\ntwo\n");
    let v = s.file_three_versions("w", "references/r.md").unwrap();
    assert!(!v.customized() && !v.update_available());
}

#[test]
fn a_tracked_file_is_one_the_live_walk_finds_and_nothing_a_caller_can_spell() {
    let (_t, s) = fixture();
    write(&s.skills_dir().join("w").join("SKILL.md"), "x");
    write(&s.skills_dir().join("w").join("references").join("r.md"), "x");
    write(&s.skills_dir().join("secret.txt"), "outside the skill");
    assert!(s.is_tracked_file("w", "SKILL.md") && s.is_tracked_file("w", "references/r.md"));
    for bad in [
        "../secret.txt",
        "references/../../secret.txt",
        "/etc/passwd",
        "C:/Windows/win.ini",
        "references\\r.md",
        "References/r.md",
        "references/",
        "",
        "nope.md",
        "references/r.md/",
    ] {
        assert!(!s.is_tracked_file("w", bad), "{bad:?}");
    }
    assert!(!s.is_tracked_file("../w", "SKILL.md") && !s.is_tracked_file("W", "SKILL.md"));
}

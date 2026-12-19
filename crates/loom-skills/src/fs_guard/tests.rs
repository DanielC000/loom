use std::fs;

use super::*;
use crate::testing::{link_dir, read, reparse_dir, reparse_file, unlink_dir, write, Tmp};

fn asset(p: impl Into<PathBuf>) -> AssetRoot {
    AssetRoot::new(p.into())
}

#[test]
fn a_component_with_a_separator_or_a_dot_segment_is_refused() {
    let t = Tmp::new();
    for bad in ["", ".", "..", "a/b"] {
        assert!(matches!(guarded(&asset(t.path()), &[bad]), Err(GuardError::BadComponent(_))), "{bad:?}");
    }
    assert!(guarded(&asset(t.path()), &["skills", "x", "SKILL.md"]).is_ok());
    assert!(matches!(guarded(&asset(t.path()), &["a", ".."]), Err(GuardError::BadComponent(_))));
}

#[cfg(windows)]
#[test]
fn a_windows_device_name_and_a_drive_or_backslash_component_are_refused() {
    let t = Tmp::new();
    for bad in ["con", "NUL", "aux.md", "com1", "LPT9", "a\\b", "c:", "x.", "x "] {
        assert!(matches!(guarded(&asset(t.path()), &[bad]), Err(GuardError::BadComponent(_))), "{bad:?}");
    }
    assert!(guarded(&asset(t.path()), &["com10", "lpt0", "console"]).is_ok());
}

#[test]
fn any_reparse_point_is_a_link_whatever_its_tag_and_a_plain_attribute_is_not() {
    const DIRECTORY: u32 = 0x10;
    const ARCHIVE: u32 = 0x20;
    assert!(attributes_are_a_link(0x400), "a bare reparse point");
    assert!(attributes_are_a_link(0x400 | DIRECTORY | ARCHIVE), "a cloud-file or dedup placeholder carries the bit with other attributes");
    assert!(!attributes_are_a_link(DIRECTORY | ARCHIVE));
    assert!(!attributes_are_a_link(0));
}

#[test]
fn a_users_directory_refuses_only_what_redirects_a_path_and_the_stores_refuse_any_reparse_point() {
    const REPARSE: u32 = 0x400;
    const ARCHIVE: u32 = 0x20;
    for (what, is_symlink, attributes, any, surrogate) in [
        ("a symlink or junction (a name surrogate)", true, REPARSE, true, true),
        ("a cloud placeholder or a deduplicated file", false, REPARSE | ARCHIVE, true, false),
        ("a plain file", false, ARCHIVE, false, false),
    ] {
        assert_eq!(refused(LinkRule::AnyReparsePoint, is_symlink, attributes), any, "{what}: a store");
        assert_eq!(refused(LinkRule::NameSurrogate, is_symlink, attributes), surrogate, "{what}: a user's directory");
    }
    assert_eq!(asset("x").rule(), LinkRule::AnyReparsePoint);
    assert_eq!(UserRoot(PathBuf::from("x")).rule(), LinkRule::NameSurrogate);
}

#[test]
fn a_link_under_a_users_directory_is_still_refused_for_a_write() {
    let t = Tmp::new();
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let root = UserRoot(t.path().join("cwd"));
    fs::create_dir_all(&root.0).unwrap();
    if !link_dir(&outside, &root.0.join("hop")) {
        return;
    }
    assert!(matches!(write_atomic(&root, &["hop", "f"], b"x"), Err(GuardError::Link(_))));
    assert!(!outside.join("f").exists());
    unlink_dir(&root.0.join("hop"));
}

#[test]
fn a_directory_link_inside_a_root_is_refused_for_a_write_and_never_followed() {
    let t = Tmp::new();
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let root = asset(t.path().join("root"));
    fs::create_dir_all(&root).unwrap();
    assert!(link_dir(&outside, &root.join("skills")), "this platform could not make a directory link");
    assert!(is_link_path(&root.join("skills")), "the link is not recognised as one");
    let err = write_atomic(&root, &["skills", "x", "SKILL.md"], b"hi").unwrap_err();
    assert!(matches!(err, GuardError::Link(_)), "{err}");
    assert!(!outside.join("x").exists(), "the write went through the link");
    unlink_dir(&root.join("skills"));
    assert!(outside.exists(), "removing the link removed its target");
}

#[test]
fn a_recursive_delete_never_descends_a_link_and_removes_the_link_itself_when_it_is_the_leaf() {
    let t = Tmp::new();
    let outside = t.path().join("outside");
    write(&outside.join("keep.txt"), "precious");
    let root = asset(t.path().join("root"));
    fs::create_dir_all(root.join("skills")).unwrap();
    assert!(link_dir(&outside, &root.join("skills").join("evil")));
    remove_tree(&root, &["skills", "evil"]).unwrap();
    assert!(!is_link_path(&root.join("skills").join("evil")) && !root.join("skills").join("evil").exists(), "the link is still there");
    assert_eq!(read(&outside.join("keep.txt")), "precious", "the delete followed the link into its target");
    assert!(matches!(remove_tree(&root, &["skills", "evil", "keep.txt"]), Ok(())), "a missing path is fine");
}

#[test]
fn a_recursive_delete_of_a_directory_holding_a_nested_link_removes_the_link_and_never_its_target() {
    let t = Tmp::new();
    let outside = t.path().join("outside");
    write(&outside.join("keep.txt"), "precious");
    write(&outside.join("sub").join("deep.txt"), "precious too");
    let root = asset(t.path().join("root"));
    write(&root.join("skills").join("x").join("SKILL.md"), "x");
    write(&root.join("skills").join("x").join("references").join("r.md"), "r");
    assert!(link_dir(&outside, &root.join("skills").join("x").join("hop")));
    remove_tree(&root, &["skills", "x"]).unwrap();
    assert!(!root.join("skills").join("x").exists(), "the directory is still there");
    assert_eq!(read(&outside.join("keep.txt")), "precious", "the delete descended the nested link");
    assert_eq!(read(&outside.join("sub").join("deep.txt")), "precious too", "the delete descended the nested link");
}

#[test]
fn a_parent_that_is_a_link_stops_a_delete_below_it() {
    let t = Tmp::new();
    let outside = t.path().join("outside");
    write(&outside.join("sub").join("f.txt"), "x");
    let root = asset(t.path().join("root"));
    fs::create_dir_all(&root).unwrap();
    assert!(link_dir(&outside, &root.join("hop")));
    assert!(matches!(remove_tree(&root, &["hop", "sub"]), Err(GuardError::Link(_))));
    assert!(outside.join("sub").join("f.txt").exists());
    unlink_dir(&root.join("hop"));
}

#[test]
fn a_write_replaces_the_file_through_its_fixed_tmp_name_and_creates_the_parents() {
    let t = Tmp::new();
    write_atomic(&asset(t.path()), &["a", "b", "f.md"], b"one").unwrap();
    write_atomic(&asset(t.path()), &["a", "b", "f.md"], b"two").unwrap();
    assert_eq!(read(&t.path().join("a").join("b").join("f.md")), "two");
    assert!(!t.path().join("a").join("b").join("f.md.tmp").exists(), "the tmp file was left behind");
}

#[test]
fn a_link_sitting_at_the_tmp_path_is_refused_rather_than_written_through() {
    let t = Tmp::new();
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(t.path().join("root")).unwrap();
    assert!(link_dir(&outside, &t.path().join("root").join("f.md.tmp")));
    assert!(matches!(write_atomic(&asset(t.path().join("root")), &["f.md"], b"x"), Err(GuardError::Link(_))));
    unlink_dir(&t.path().join("root").join("f.md.tmp"));
}

#[test]
fn a_copy_skips_a_link_in_the_source_and_leaves_an_existing_file_when_it_may_not_overwrite() {
    let t = Tmp::new();
    let src = t.path().join("src");
    write(&src.join("SKILL.md"), "shipped");
    write(&src.join("references").join("r.md"), "ref");
    let outside = t.path().join("outside");
    write(&outside.join("secret.txt"), "s");
    assert!(link_dir(&outside, &src.join("hop")));
    let root = asset(t.path().join("root"));
    write(&root.join("skills").join("x").join("SKILL.md"), "mine");
    copy_tree(&src, &root, &["skills", "x"], false).unwrap();
    assert_eq!(read(&root.join("skills").join("x").join("SKILL.md")), "mine", "force:false overwrote an existing file");
    assert_eq!(read(&root.join("skills").join("x").join("references").join("r.md")), "ref", "a missing entry was not backfilled");
    assert!(!root.join("skills").join("x").join("hop").exists(), "a link in the source was followed or recreated");
    copy_tree(&src, &root, &["skills", "x"], true).unwrap();
    assert_eq!(read(&root.join("skills").join("x").join("SKILL.md")), "shipped");
    unlink_dir(&src.join("hop"));
}

#[test]
fn the_walk_lists_regular_files_with_slash_paths_and_never_follows_a_directory_link() {
    let t = Tmp::new();
    write(&t.path().join("SKILL.md"), "x");
    write(&t.path().join("references").join("a.md"), "x");
    let outside = t.path().join("outside");
    write(&outside.join("secret.txt"), "s");
    let dir = t.path().join("skill");
    fs::create_dir_all(&dir).unwrap();
    write(&dir.join("SKILL.md"), "x");
    write(&dir.join("references").join("deep").join("b.md"), "x");
    assert!(link_dir(&outside, &dir.join("hop")));
    let mut files = walk_files(&dir);
    files.sort();
    assert_eq!(files, ["SKILL.md", "references/deep/b.md"]);
    unlink_dir(&dir.join("hop"));
    assert!(walk_files(&t.path().join("missing")).is_empty());
}

#[test]
fn the_walk_skips_a_non_surrogate_reparse_file_and_never_descends_into_a_reparse_directory() {
    let t = Tmp::new();
    let dir = t.path().join("skill");
    write(&dir.join("SKILL.md"), "x");
    write(&dir.join("references").join("r.md"), "x");
    let Some(_file) = reparse_file(&dir.join("references").join("cloud.md")) else { return };
    let _cache = reparse_dir(&dir.join("cache"));
    let mut files = walk_files(&dir);
    files.sort();
    assert_eq!(files, ["SKILL.md", "references/r.md"], "the reference's readdir reports every reparse entry as a link, and skips it");
}

#[test]
fn a_read_below_a_base_refuses_a_link_under_the_rule_of_the_base_root() {
    let t = Tmp::new();
    let dir = t.path().join("skill");
    write(&dir.join("SKILL.md"), "x");
    write(&dir.join("cloud.md"), "y");
    let _marked = fake_reparse::mark(&dir.join("cloud.md"));
    assert_eq!(
        read_text_unlinked(&dir, LinkRule::NameSurrogate, "cloud.md").as_deref(),
        Some("y"),
        "a user's directory refuses only a name surrogate"
    );
    assert_eq!(read_text_unlinked(&dir, LinkRule::AnyReparsePoint, "cloud.md"), None, "a store refuses any reparse point");
    assert_eq!(read_text_unlinked(&dir, LinkRule::AnyReparsePoint, "SKILL.md").as_deref(), Some("x"));
}

#[test]
fn the_text_read_replaces_invalid_utf8_and_keeps_a_bom() {
    let t = Tmp::new();
    fs::write(t.path().join("f"), [0xef, 0xbb, 0xbf, b'a', 0xff]).unwrap();
    assert_eq!(read_text(&t.path().join("f")).unwrap(), "\u{feff}a\u{fffd}");
    assert!(read_text(&t.path().join("none")).is_none());
}

#[test]
fn a_unique_atomic_write_replaces_the_file_leaves_no_temp_and_gives_every_call_its_own_temp_name() {
    let t = Tmp::new();
    write_atomic_unique(&asset(t.path()), &["d", "f.json"], b"one").unwrap();
    write_atomic_unique(&asset(t.path()), &["d", "f.json"], b"two").unwrap();
    assert_eq!(read(&t.path().join("d").join("f.json")), "two");
    assert_eq!(fs::read_dir(t.path().join("d")).unwrap().count(), 1, "no temp file is left behind");
    let mut seen = Vec::new();
    write_atomic_unique_with(&asset(t.path()), &["g"], b"x", &mut |from, to| {
        seen.push(from.to_path_buf());
        fs::rename(from, to)
    })
    .unwrap();
    write_atomic_unique_with(&asset(t.path()), &["g"], b"y", &mut |from, to| {
        seen.push(from.to_path_buf());
        fs::rename(from, to)
    })
    .unwrap();
    assert_ne!(seen[0], seen[1]);
    assert!(seen[0].to_string_lossy().ends_with(".loom.tmp"));
}

#[test]
fn a_rename_that_fails_transiently_is_retried_until_it_lands() {
    let t = Tmp::new();
    let mut fails = 3;
    write_atomic_unique_with(&asset(t.path()), &["f"], b"ok", &mut |from, to| {
        if fails > 0 {
            fails -= 1;
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        fs::rename(from, to)
    })
    .unwrap();
    assert_eq!(fails, 0);
    assert_eq!(read(&t.path().join("f")), "ok");
}

#[test]
fn a_rename_that_keeps_failing_or_fails_for_good_is_an_error_and_removes_its_temp_file() {
    let t = Tmp::new();
    let mut calls = 0;
    let r = write_atomic_unique_with(&asset(t.path()), &["f"], b"x", &mut |_, _| {
        calls += 1;
        Err(io::Error::from(io::ErrorKind::PermissionDenied))
    });
    assert!(matches!(r, Err(GuardError::Io(_))));
    assert_eq!(calls, 13, "the first try plus twelve retries");
    let r = write_atomic_unique_with(&asset(t.path()), &["f"], b"x", &mut |_, _| Err(io::Error::from(io::ErrorKind::NotFound)));
    assert!(r.is_err());
    assert_eq!(fs::read_dir(t.path()).unwrap().count(), 0, "no temp file is left");
}

#[test]
fn a_unique_atomic_write_through_a_link_component_is_refused() {
    let t = Tmp::new();
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let root = asset(t.path().join("root"));
    fs::create_dir_all(&root).unwrap();
    if !link_dir(&outside, &root.join("hop")) {
        return;
    }
    assert!(matches!(write_atomic_unique(&root, &["hop", "f"], b"x"), Err(GuardError::Link(_))));
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    unlink_dir(&root.join("hop"));
}

#[test]
fn an_append_creates_the_parents_appends_and_refuses_a_link_in_the_path_or_as_the_file() {
    let t = Tmp::new();
    append_text(&asset(t.path()), &["info", "exclude"], "a\n").unwrap();
    append_text(&asset(t.path()), &["info", "exclude"], "b\n").unwrap();
    assert_eq!(read(&t.path().join("info").join("exclude")), "a\nb\n");
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    if link_dir(&outside, &t.path().join("hop")) {
        assert!(matches!(append_text(&asset(t.path()), &["hop", "exclude"], "x"), Err(GuardError::Link(_))));
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        unlink_dir(&t.path().join("hop"));
    }
}

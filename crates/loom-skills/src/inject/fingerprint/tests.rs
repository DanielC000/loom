use std::fs;
use std::path::Path;

use serde_json::Value;

use super::*;
use crate::fs_guard::fake_reparse;
use crate::testing::{link_dir, reparse_dir, reparse_file, unlink_dir, write, Tmp};

fn from_hex(h: &str) -> Vec<u8> {
    (0..h.len()).step_by(2).map(|i| u8::from_str_radix(&h[i..i + 2], 16).unwrap()).collect()
}

fn fp(dir: &Path) -> Option<String> {
    fingerprint_skill_dir(&UserRoot(dir.to_path_buf()))
}

#[test]
fn every_fingerprint_the_reference_computed_is_reproduced_byte_for_byte() {
    let vectors: Value = serde_json::from_str(include_str!("vectors.json")).unwrap();
    let cases = vectors.as_object().unwrap();
    assert!(cases.len() >= 5);
    for (name, case) in cases {
        let t = Tmp::new();
        for f in case["files"].as_array().unwrap() {
            let p = f["rel"].as_str().unwrap().split('/').fold(t.path().to_path_buf(), |p, c| p.join(c));
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, from_hex(f["hex"].as_str().unwrap())).unwrap();
        }
        assert_eq!(fp(t.path()).as_deref(), case["fingerprint"].as_str(), "{name}");
    }
}

#[test]
fn paths_sort_by_utf16_unit_so_an_astral_name_precedes_a_later_bmp_name() {
    let t = Tmp::new();
    write(&t.path().join("\u{1d49c}.md"), "a");
    write(&t.path().join("\u{ff71}.md"), "b");
    let order = regular_files(&UserRoot(t.path().to_path_buf())).unwrap();
    assert_eq!(order, ["\u{1d49c}.md", "\u{ff71}.md"], "UTF-8 byte order would list the BMP name first");
}

#[test]
fn a_changed_added_or_renamed_file_changes_the_fingerprint_and_a_missing_directory_has_none() {
    let t = Tmp::new();
    write(&t.path().join("SKILL.md"), "x");
    let base = fp(t.path()).unwrap();
    write(&t.path().join("SKILL.md"), "y");
    assert_ne!(fp(t.path()).unwrap(), base);
    write(&t.path().join("SKILL.md"), "x");
    assert_eq!(fp(t.path()).unwrap(), base);
    write(&t.path().join("extra"), "");
    assert_ne!(fp(t.path()).unwrap(), base);
    assert_eq!(fp(&t.path().join("missing")), None);
}

#[test]
fn a_junction_or_symlink_child_is_excluded_from_the_fingerprint_and_never_followed() {
    let t = Tmp::new();
    let skill = t.path().join("skill");
    write(&skill.join("SKILL.md"), "x");
    let plain = fp(&skill).unwrap();
    let outside = t.path().join("outside");
    write(&outside.join("secret"), "s");
    if !link_dir(&outside, &skill.join("hop")) {
        return;
    }
    assert_eq!(fp(&skill).unwrap(), plain, "the link child contributes nothing");
    write(&outside.join("secret"), "changed");
    assert_eq!(fp(&skill).unwrap(), plain, "and what it points at is never read");
    unlink_dir(&skill.join("hop"));
}

#[test]
fn a_non_surrogate_reparse_file_or_directory_in_a_copy_gives_no_fingerprint() {
    let t = Tmp::new();
    let skill = t.path().join("skill");
    write(&skill.join("SKILL.md"), "x");
    let base = fp(&skill).unwrap();
    let Some(file) = reparse_file(&skill.join("cloud.md")) else { return };
    assert_eq!(fp(&skill), None, "a hand edit of a file the walk skips could never be seen, so the copy has no fingerprint");
    file.remove();
    assert_eq!(fp(&skill).as_deref(), Some(base.as_str()), "and an unchanged copy without it is fingerprinted again");
    let dir = reparse_dir(&skill.join("cache"));
    assert_eq!(fp(&skill), None, "a reparse directory is not descended into and not trusted either");
    dir.remove();
    assert_eq!(fp(&skill).as_deref(), Some(base.as_str()));
}

#[test]
fn a_copy_directory_that_is_itself_a_non_surrogate_reparse_point_is_opened_through() {
    let t = Tmp::new();
    let skill = t.path().join("skill");
    write(&skill.join("SKILL.md"), "x");
    let base = fp(&skill).unwrap();
    let _marked = fake_reparse::mark(&skill);
    assert_eq!(fp(&skill).as_deref(), Some(base.as_str()));
}

#[cfg(unix)]
#[test]
fn a_subdirectory_that_cannot_be_read_is_no_fingerprint_never_an_empty_one() {
    use std::os::unix::fs::PermissionsExt;
    let t = Tmp::new();
    let skill = t.path().join("skill");
    write(&skill.join("SKILL.md"), "x");
    write(&skill.join("sub").join("f.md"), "y");
    fs::set_permissions(skill.join("sub"), fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read_dir(skill.join("sub")).is_ok() {
        fs::set_permissions(skill.join("sub"), fs::Permissions::from_mode(0o755)).unwrap();
        loom_contract::test_support::skip("this user reads a mode 000 directory");
        return;
    }
    let got = fp(&skill);
    fs::set_permissions(skill.join("sub"), fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(got, None);
}

#[test]
fn a_junction_at_the_skill_dir_itself_cannot_be_fingerprinted() {
    let t = Tmp::new();
    let real = t.path().join("real");
    write(&real.join("SKILL.md"), "x");
    assert!(fp(&real).is_some());
    let link = t.path().join("link");
    if !link_dir(&real, &link) {
        return;
    }
    assert_eq!(fp(&link), None);
    unlink_dir(&link);
    assert!(real.join("SKILL.md").exists());
}

#[test]
fn a_recorded_match_a_fallback_match_and_nothing_else_count_as_loom_own() {
    let rec = vec!["aa".to_owned(), "bb".to_owned()];
    assert!(matches_recorded(Some("bb"), Some(&rec), || None));
    assert!(!matches_recorded(Some("cc"), Some(&rec), || None));
    assert!(matches_recorded(Some("cc"), Some(&rec), || Some("cc".into())));
    assert!(matches_recorded(Some("cc"), None, || Some("cc".into())));
    assert!(!matches_recorded(None, Some(&rec), || Some("aa".into())), "no current fingerprint never matches");
    assert!(!matches_recorded(Some(""), None, || Some(String::new())), "an empty fingerprint never matches");
    assert!(!matches_recorded(Some("cc"), None, || None));
}

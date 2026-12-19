use std::ffi::OsString;
use std::path::PathBuf;

use super::*;

fn at(dev: u64, ino: u64, tail: &[&str], unc: bool) -> PathIdentity {
    PathIdentity { id: FileIdentity { dev, ino }, tail: tail.iter().map(OsString::from).collect(), unc }
}

#[test]
fn a_local_path_and_its_unc_alias_are_one_directory_on_windows_though_their_devices_differ() {
    let local = at(0, 7, &[], false);
    let alias = at(1_089_859_727, 7, &[], true);
    assert!(local.same_directory_on(&alias, true));
    assert!(alias.same_directory_on(&local, true));
    assert!(!local.same_directory_on(&alias, false), "POSIX compares the device strictly");
}

#[cfg(windows)]
#[test]
fn the_production_rule_on_windows_is_the_windows_rule() {
    let local = at(0, 7, &[], false);
    let alias = at(1_089_859_727, 7, &[], true);
    assert!(local.same_directory(&alias), "same_directory dispatches on cfg!(windows)");
}

#[cfg(not(windows))]
#[test]
fn the_production_rule_on_posix_compares_devices_strictly() {
    let local = at(0, 7, &[], false);
    let alias = at(1_089_859_727, 7, &[], true);
    assert!(!local.same_directory(&alias));
}

#[test]
fn a_tail_that_differs_only_in_case_is_another_directory_on_posix() {
    assert!(!at(5, 7, &["X"], false).same_directory_on(&at(5, 7, &["x"], false), false));
}

#[test]
fn windows_compares_devices_only_when_both_are_comparable() {
    let a = at(5, 7, &[], false);
    assert!(a.same_directory_on(&at(5, 7, &[], false), true), "equal devices");
    assert!(a.same_directory_on(&at(0, 7, &[], false), true), "one device is 0");
    assert!(at(0, 7, &[], false).same_directory_on(&a, true), "the other device is 0");
    assert!(a.same_directory_on(&at(6, 7, &[], true), true), "a UNC spelling is involved");
    assert!(!a.same_directory_on(&at(6, 7, &[], false), true), "two local devices that differ are two volumes");
}

#[test]
fn another_index_or_another_tail_is_another_directory() {
    let a = at(5, 7, &["x"], false);
    assert!(!a.same_directory_on(&at(5, 8, &["x"], false), true));
    assert!(!a.same_directory_on(&at(5, 8, &["x"], false), false));
    assert!(!a.same_directory_on(&at(5, 7, &["y"], false), true));
    assert!(!a.same_directory_on(&at(5, 7, &[], false), false));
}

#[test]
fn only_unc_spellings_are_unc() {
    for unc in [
        r"\\localhost\C$\x",
        r"\\127.0.0.1\C$\x",
        r"\\[::1]\C$\x",
        r"\\?\UNC\localhost\C$\x",
        r"\\?\unc\localhost\C$\x",
        r"\\.\UNC\localhost\C$\x",
        r"\\?\GLOBALROOT\Device\Mup\localhost\C$\x",
    ] {
        assert!(unc_text(unc), "{unc}");
    }
    for local in [r"C:\x", r"\\?\C:\x", r"\\.\C:\x", r"\\?\GLOBALROOT\Device\HarddiskVolume1\x", "/a/b", "", r"\x"] {
        assert!(!unc_text(local), "{local}");
    }
}

fn scratch(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("loom-id-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    assert!(std::fs::create_dir_all(&dir).is_ok(), "the test directory {} must exist", dir.display());
    dir
}

#[test]
fn a_missing_path_keeps_its_existing_ancestor_and_the_missing_tail() {
    let dir = scratch("tail");
    let here = path_identity(&dir).expect("an existing directory has an identity");
    let missing = path_identity(&dir.join("Not").join("Yet")).expect("the ancestor resolves");
    assert_eq!(missing.id.ino, here.id.ino);
    let want: Vec<OsString> = if cfg!(windows) { vec!["not".into(), "yet".into()] } else { vec!["Not".into(), "Yet".into()] };
    assert_eq!(missing.tail, want);
    assert!(here.tail.is_empty());
    assert!(!here.unc, "a local spelling is never UNC");
    std::fs::remove_dir_all(&dir).unwrap_or_default();
}

#[test]
fn two_directories_have_two_indexes() {
    let dir = scratch("two");
    let (a, b) = (dir.join("a"), dir.join("b"));
    std::fs::create_dir_all(&a).unwrap_or_default();
    std::fs::create_dir_all(&b).unwrap_or_default();
    let (ia, ib) = (path_identity(&a).expect("a"), path_identity(&b).expect("b"));
    assert!(!ia.same_directory(&ib));
    assert!(ia.same_directory(&path_identity(&a).expect("a again")));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
}

#[cfg(unix)]
#[test]
fn a_path_below_a_file_cannot_be_resolved() {
    let dir = scratch("notdir");
    let file = dir.join("file");
    std::fs::write(&file, b"x").unwrap_or_default();
    assert_eq!(path_identity(&file.join("child")), None, "ENOTDIR is not 'not found': the identity is unknown");
    std::fs::remove_dir_all(&dir).unwrap_or_default();
}

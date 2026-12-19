use loom_contract::test_support::{link_dir, unlink_dir};

use super::*;

fn temp(tag: &str) -> PathBuf {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "loom-sh-{tag}-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn a_name_becomes_a_lowercase_dashed_slug_of_at_most_64_characters() {
    assert_eq!(slugify_project_dir("My Cool App!").as_deref(), Some("my-cool-app"));
    assert_eq!(slugify_project_dir("--a__b--").as_deref(), Some("a-b"));
    assert_eq!(slugify_project_dir("Ünï 9").as_deref(), Some("n-9"));
    assert_eq!(slugify_project_dir("!!!"), None);
    assert_eq!(slugify_project_dir(""), None);
    let long = "a".repeat(100);
    assert_eq!(slugify_project_dir(&long).map(|s| s.len()), Some(64));
    assert_eq!(
        slugify_project_dir(&format!("{} b", "a".repeat(63))).as_deref(),
        Some(&*format!("{}-", "a".repeat(63))),
        "the cap is applied after the dashes, as the reference does"
    );
}

#[test]
fn the_leaf_is_the_explicit_dir_name_else_the_slug_and_is_trimmed() {
    assert_eq!(project_init_leaf("My App", None).unwrap(), "my-app");
    assert_eq!(project_init_leaf("My App", Some("  custom  ")).unwrap(), "custom");
    assert_eq!(project_init_leaf("My App", Some("Keeps_Case.v2")).unwrap(), "Keeps_Case.v2");
}

const DERIVE: &str = "could not derive a directory name from the project name — pass an explicit dirName (letters, digits, dashes)";

#[test]
fn nothing_to_derive_is_refused_and_an_empty_dir_name_is_not_replaced_by_the_slug() {
    assert_eq!(project_init_leaf("!!!", None).unwrap_err(), DERIVE);
    assert_eq!(project_init_leaf("fine", Some("")).unwrap_err(), DERIVE);
    assert_eq!(project_init_leaf("fine", Some("   ")).unwrap_err(), DERIVE);
}

fn invalid(leaf: &str) -> String {
    format!("invalid directory name \"{leaf}\" — must be a single path segment (no separators, no \"..\", not absolute)")
}

#[test]
fn a_leaf_that_could_leave_the_base_or_name_another_place_is_refused_everywhere() {
    for bad in ["..", ".", "../evil", "a/b", "a\\b", "/abs", "\\abs", "C:foo", "C:\\x", "c:", "a:b", "x/", "..\\..", "name."] {
        assert_eq!(project_init_leaf("x", Some(bad)).unwrap_err(), invalid(bad.trim()), "{bad}");
    }
}

#[test]
fn windows_device_names_are_refused_in_any_case_with_or_without_an_extension() {
    for bad in [
        "CON",
        "con",
        "Prn",
        "AUX",
        "nul",
        "NUL.txt",
        "com1",
        "COM9",
        "lpt1",
        "LPT9.log",
        "con.tar.gz",
        "com0",
        "LPT0",
        "COM¹",
        "lpt²",
        "COM³.txt",
        "CONIN$",
        "conout$",
        "con .txt",
        "nul  .log",
    ] {
        assert!(project_init_leaf("x", Some(bad)).is_err(), "{bad}");
    }
    for fine in ["console", "com10", "lpt", "comet", "nulled", "aux1", "my-con", "com¹²", "conin", "con-.txt"] {
        assert_eq!(project_init_leaf("x", Some(fine)).unwrap(), fine, "{fine}");
    }
}

#[test]
fn the_target_is_the_leaf_directly_under_the_base_and_nothing_is_created() {
    let base = temp("target");
    let target = resolve_project_init_target(&base, "My App", None).unwrap();
    assert_eq!(target, base.join("my-app"));
    assert!(!target.exists());
    assert_eq!(resolve_project_init_target(&base, "x", Some("../evil")).unwrap_err(), invalid("../evil"));
    std::fs::remove_dir_all(&base).unwrap();
}

#[test]
fn an_existing_entry_at_the_target_refuses_whatever_it_is() {
    let base = temp("exists");
    std::fs::create_dir(base.join("taken")).unwrap();
    std::fs::write(base.join("a-file"), b"x").unwrap();
    assert_eq!(
        resolve_project_init_target(&base, "taken", None).unwrap_err(),
        format!("a directory already exists at {} — choose a different name", base.join("taken").display())
    );
    assert!(resolve_project_init_target(&base, "a-file", None).unwrap_err().starts_with("a directory already exists at "));
    std::fs::remove_dir_all(&base).unwrap();
}

#[test]
fn a_dangling_link_at_the_target_counts_as_taken() {
    let base = temp("dangling");
    let gone = base.join("gone");
    std::fs::create_dir(&gone).unwrap();
    let linked = link_dir(&gone, &base.join("trap"));
    std::fs::remove_dir(&gone).unwrap();
    if linked {
        assert!(resolve_project_init_target(&base, "trap", None).unwrap_err().starts_with("a directory already exists at "));
    }
    unlink_dir(&base.join("trap"));
    std::fs::remove_dir_all(&base).unwrap();
}

#[test]
fn a_live_link_at_the_target_counts_as_taken() {
    let base = temp("live-link");
    let outside = temp("live-link-outside");
    let linked = link_dir(&outside, &base.join("trap"));
    if linked {
        assert!(resolve_project_init_target(&base, "trap", None).unwrap_err().starts_with("a directory already exists at "));
    }
    unlink_dir(&base.join("trap"));
    std::fs::remove_dir_all(&base).unwrap();
    std::fs::remove_dir_all(&outside).unwrap();
}

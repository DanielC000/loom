use super::*;
use crate::canonical_git::tests::TempDir;

use EnvPlatform::{Posix, Windows};

#[test]
fn no_vault_has_no_resume_doc() {
    for platform in [Posix, Windows] {
        assert_eq!(resume_doc_path_on(platform, "", Some("x.md")), "");
    }
}

#[test]
fn the_default_and_a_blank_override_name_the_default_filename() {
    for given in [None, Some(""), Some("   ")] {
        assert_eq!(resume_doc_path_on(Posix, "/v", given), "/v/Orchestrator Log.md", "{given:?}");
        assert_eq!(resume_doc_path_on(Windows, "C:/v", given), r"C:\v\Orchestrator Log.md", "{given:?}");
    }
}

#[test]
fn a_plain_override_is_trimmed_and_a_nested_one_inside_the_vault_is_kept() {
    assert_eq!(resume_doc_path_on(Posix, "/v", Some("  Log.md ")), "/v/Log.md");
    assert_eq!(resume_doc_path_on(Posix, "/v", Some("Operations/Log.md")), "/v/Operations/Log.md");
    assert_eq!(resume_doc_path_on(Windows, "C:/v", Some("Operations/Log.md")), r"C:\v\Operations\Log.md");
    assert_eq!(resume_doc_path_on(Windows, r"C:\v", Some(r"Operations\Log.md")), r"C:\v\Operations\Log.md");
}

#[test]
fn the_path_is_folded_as_nodes_join_folds_it_with_the_platforms_separator() {
    assert_eq!(resume_doc_path_on(Posix, "/v", Some("./Log.md")), "/v/Log.md");
    assert_eq!(resume_doc_path_on(Posix, "/v", Some("sub/../Log.md")), "/v/Log.md");
    assert_eq!(resume_doc_path_on(Posix, "/v//w/./x/", Some("Log.md")), "/v/w/x/Log.md");
    assert_eq!(resume_doc_path_on(Windows, "C:/v/./w//x", Some("sub/../Log.md")), r"C:\v\w\x\Log.md");
    assert_eq!(resume_doc_path_on(Windows, r"\\srv\share\v", Some("Log.md")), r"\\srv\share\v\Log.md");
}

#[test]
fn an_override_that_leaves_the_vault_falls_back_to_the_default() {
    for escaped in ["../outside.md", "a/../../outside.md", ".."] {
        assert_eq!(resume_doc_path_on(Posix, "/v", Some(escaped)), "/v/Orchestrator Log.md", "{escaped}");
        assert_eq!(resume_doc_path_on(Windows, "C:/v", Some(escaped)), r"C:\v\Orchestrator Log.md", "{escaped}");
    }
}

#[test]
fn a_rooted_or_drive_prefixed_override_is_outside_the_vault() {
    assert_eq!(resume_doc_path_on(Posix, "/v", Some("/etc/x.md")), "/v/Orchestrator Log.md");
    assert_eq!(resume_doc_path_on(Windows, "C:/v", Some("D:/x.md")), r"C:\v\Orchestrator Log.md");
    assert_eq!(resume_doc_path_on(Windows, "C:/v", Some(r"\x.md")), r"C:\v\Orchestrator Log.md");
    assert_eq!(resume_doc_path_on(Windows, "C:/v", Some("/x.md")), r"C:\v\Orchestrator Log.md");
    assert_eq!(resume_doc_path_on(Windows, "C:/v", Some("D:x.md")), r"C:\v\Orchestrator Log.md");
}

#[test]
fn a_backslash_or_colon_name_is_a_plain_name_on_posix() {
    assert_eq!(resume_doc_path_on(Posix, "/v", Some(r"\x.md")), r"/v/\x.md");
    assert_eq!(resume_doc_path_on(Posix, "/v", Some("D:/x.md")), "/v/D:/x.md");
}

#[test]
fn a_vault_at_the_root_keeps_an_override_inside_it_and_a_sibling_prefix_is_outside() {
    assert_eq!(resume_doc_path_on(Posix, "/", Some("Log.md")), "/Log.md");
    assert_eq!(resume_doc_path_on(Posix, "/v", Some("../v2/Log.md")), "/v/Orchestrator Log.md");
}

#[test]
fn this_platforms_spelling_is_the_one_the_manager_block_uses() {
    let expected = if cfg!(windows) { r"\v\Log.md" } else { "/v/Log.md" };
    assert_eq!(resume_doc_path("/v", Some("Log.md")), expected);
}

#[test]
fn a_doc_under_the_threshold_or_missing_has_no_note() {
    let dir = TempDir::new("resume-doc");
    assert_eq!(size_warning(&dir.path().join("none.md").to_string_lossy(), "T"), "");
    let small = dir.path().join("small.md");
    std::fs::write(&small, vec![b'x'; 45 * 1024 - 1]).expect("write");
    assert_eq!(size_warning(&small.to_string_lossy(), "T"), "");
}

#[test]
fn a_doc_at_the_threshold_gets_the_note_naming_its_size_path_and_measure_time() {
    let dir = TempDir::new("resume-doc");
    let big = dir.path().join("big.md");
    std::fs::write(&big, vec![b'x'; 45 * 1024]).expect("write");
    let path = big.to_string_lossy().into_owned();
    let note = size_warning(&path, "2026-12-12T00:00:00.000Z");
    assert!(note.starts_with(&format!(
        "[loom:resume-doc-size] Your resume doc (`{path}`) was ~45KB as of 2026-12-12T00:00:00.000Z (measured-at \u{2014} NOT"
    )));
    assert!(note.ends_with("a Write to a path that no longer exists needs no prior Read either."));
    assert_eq!(note.matches("\n\n").count(), 2);
}

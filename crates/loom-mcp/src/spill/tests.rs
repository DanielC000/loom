use std::sync::atomic::{AtomicU64, Ordering};

use super::*;

fn scratch() -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("loom-mcp-spill-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn the_scratch_root_is_tmp_scratch_under_the_home() {
    assert_eq!(scratch_root(Path::new("h")), Path::new("h").join("tmp").join("scratch"));
}

#[test]
fn text_at_the_cap_stays_inline_and_writes_nothing() {
    let root = scratch();
    assert_eq!(spill_text_if_large(&root, "s1", "d", "k", &"a".repeat(10), 10), Ok(Spill::Inline));
    assert!(!root.join("s1").exists());
}

#[test]
fn text_one_unit_over_the_cap_spills_verbatim_to_the_deterministic_path() {
    let root = scratch();
    let text = format!("{}\nsecond line", "a".repeat(10));
    let spilled = spill_text_if_large(&root, "s1", "skill-list-spills", "skills", &text, 10).unwrap();
    let file = root.join("s1").join("skill-list-spills").join("skills");
    assert_eq!(spilled, Spill::File { file: file.clone(), chars: text.encode_utf16().count() });
    assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
    spill_text_if_large(&root, "s1", "skill-list-spills", "skills", "overwritten and long", 5).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "overwritten and long");
}

#[test]
fn the_cap_counts_utf16_units_not_scalars_or_bytes() {
    let root = scratch();
    assert_eq!(spill_text_if_large(&root, "s1", "d", "k", "😀😀", 4), Ok(Spill::Inline));
    assert!(matches!(spill_text_if_large(&root, "s1", "d", "k", "😀😀", 3), Ok(Spill::File { chars: 4, .. })));
    assert_eq!(spill_text_if_large(&root, "s2", "d", "k", "ééé", 3), Ok(Spill::Inline));
}

#[test]
fn a_session_id_subdir_or_key_that_is_not_one_safe_segment_is_refused_even_for_small_text() {
    let root = scratch();
    for bad in ["", ".", "..", "a/b", "a\\b", "../x", "a b", "é"] {
        assert!(spill_text_if_large(&root, bad, "d", "k", "x", 10).is_err(), "session id {bad:?}");
        assert!(spill_text_if_large(&root, "s", bad, "k", "x", 10).is_err(), "subdir {bad:?}");
        assert!(spill_text_if_large(&root, "s", "d", bad, "x", 10).is_err(), "key {bad:?}");
    }
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
}

#[test]
fn a_write_that_fails_is_an_error() {
    let root = scratch();
    std::fs::write(root.join("s1"), "a file where the session directory belongs").unwrap();
    assert!(spill_text_if_large(&root, "s1", "d", "k", "too long for the cap", 3).is_err());
}

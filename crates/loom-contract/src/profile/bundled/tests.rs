//! The Rust catalogue against `tests/bundled_profiles.json`, which `tests/gen-bundled-profiles.mjs` writes from the reference copy of `seed.ts`.
//! Each element is the text TS stores as a bundled profile's base snapshot, so the entry, its keys and its order must match byte for byte.

use super::*;

const GOLDEN: &str = include_str!("../../../tests/bundled_profiles.json");

fn golden() -> Vec<String> {
    serde_json::from_str(GOLDEN).unwrap()
}

#[test]
fn every_entry_serializes_to_the_reference_snapshot_in_the_reference_order() {
    let golden = golden();
    let mine: Vec<String> = bundled_profiles().iter().map(BundledProfile::snapshot_json).collect();
    assert_eq!(mine.len(), golden.len(), "the catalogue and the reference list a different number of rigs");
    for (i, (mine, golden)) in mine.iter().zip(&golden).enumerate() {
        assert_eq!(mine, golden, "entry {i}");
    }
}

#[test]
fn names_are_unique_and_found_by_name() {
    let golden = golden();
    for text in &golden {
        let name = serde_json::from_str::<Value>(text).unwrap()["name"].as_str().unwrap().to_owned();
        assert_eq!(bundled_profile_by_name(&name).map(|b| b.name), Some(name.as_str()));
    }
    let mut names: Vec<_> = bundled_profiles().iter().map(|b| b.name).collect();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), golden.len());
    assert!(bundled_profile_by_name("Nope Made Up").is_none());
}

#[test]
fn a_stored_rig_carries_the_entry_and_nothing_else() {
    let qa = bundled_profile_by_name("QA Tester").unwrap().into_profile("p".into());
    assert!(qa.browser_testing && !qa.no_commit && !qa.restricted_tools && !qa.document_conversion && !qa.vault_write);
    assert_eq!((qa.role, qa.skills, qa.model, qa.harness), (Some(SessionRole::Worker), None, None, None));
    assert_eq!(qa.icon.as_deref(), Some("🧪"));
}

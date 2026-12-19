use std::fs;
use std::path::Path;

use serde_json::json;

use super::*;
use crate::testing::Tmp;

fn parse(content: &str) -> Sidecar {
    let t = Tmp::new();
    let p = t.path().join("s.json");
    fs::write(&p, content).unwrap();
    read_sidecar(&p)
}

const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

#[test]
fn a_file_the_reference_wrote_reads_back_exactly_and_serializes_to_the_same_json() {
    let text = json!({
        "__pendingReclaim": {"a": {"deadFingerprints": [FP, "bb"], "firstSeenAt": 1700000000000u64}},
        "__lastPlaced": {"a": [FP], "9": ["cc"]},
        "__released": {"b": {"reason": "abandoned", "firstSeenAt": 5}},
        "__readopted": {"c": {"firstSeenAt": 7}}
    });
    let s = parse(&text.to_string());
    assert_eq!(s.pending.get("a"), Some(&Pending { dead_fingerprints: vec![FP.into(), "bb".into()], first_seen_at: 1.7e12 }));
    assert_eq!(s.last_placed.get("9"), Some(&vec!["cc".to_owned()]));
    assert_eq!(s.released.get("b").map(|r| r.reason), Some(ReleaseReason::Abandoned));
    assert_eq!(s.readopted.get("c"), Some(&Readopted { first_seen_at: 7.0 }));
    assert_eq!(
        s.to_json().to_string(),
        json!({
            "__pendingReclaim": {"a": {"deadFingerprints": [FP, "bb"], "firstSeenAt": 1700000000000u64}},
            "__lastPlaced": {"9": ["cc"], "a": [FP]},
            "__released": {"b": {"reason": "abandoned", "firstSeenAt": 5}},
            "__readopted": {"c": {"firstSeenAt": 7}}
        })
        .to_string(),
        "integer-like names list first, as Object.fromEntries does"
    );
}

#[test]
fn an_empty_sidecar_serializes_to_an_empty_object_and_empty_maps_drop_their_keys() {
    assert_eq!(Sidecar::default().to_json().to_string(), "{}");
    let mut s = Sidecar::default();
    s.last_placed.insert("a", vec!["x".into()]);
    assert_eq!(s.to_json().to_string(), r#"{"__lastPlaced":{"a":["x"]}}"#);
}

#[test]
fn a_per_session_record_from_before_lastplaced_folds_in_once_and_its_key_is_never_kept() {
    let s = parse(
        &json!({"sess-1": {"a": "f1", "../x": "f2", "b": ""}, "sess-2": {"a": "f3", "a2": 5}, "__lastPlaced": {"a": ["f9"]}}).to_string(),
    );
    assert_eq!(s.last_placed.get("a"), Some(&vec!["f1".to_owned(), "f3".to_owned(), "f9".to_owned()]), "unioned, never replaced");
    assert!(s.last_placed.get("b").is_none() && s.last_placed.get("a2").is_none() && s.last_placed.get("../x").is_none());
    assert!(!s.to_json().to_string().contains("sess-"));
}

#[test]
fn a_last_placed_list_drops_duplicates_and_bad_values_and_is_capped() {
    let many: Vec<String> = (0..20).map(|i| format!("f{i}")).collect();
    let s = parse(&json!({"__lastPlaced": {"a": many, "b": ["x", "x", 5, "", "y"], "c": [], "d": "str", "e/f": ["z"]}}).to_string());
    assert_eq!(s.last_placed.get("a").map(Vec::len), Some(LAST_PLACED_MAX_FPS));
    assert_eq!(s.last_placed.get("b"), Some(&vec!["x".to_owned(), "y".to_owned()]));
    assert_eq!(s.last_placed.len(), 2);
}

#[test]
fn a_fingerprint_longer_than_the_bound_reads_as_none() {
    let long = "f".repeat(FINGERPRINT_MAX_LEN + 1);
    let ok = "f".repeat(FINGERPRINT_MAX_LEN);
    let s = parse(&json!({"__lastPlaced": {"a": [long], "b": [ok]}}).to_string());
    assert!(s.last_placed.get("a").is_none());
    assert!(s.last_placed.get("b").is_some());
}

#[test]
fn a_pending_records_dead_fingerprints_are_read_without_duplicates_as_the_reference_reads_them() {
    let s = parse(&json!({"__pendingReclaim": {"a": {"deadFingerprints": [FP, "bb", FP, "bb"], "firstSeenAt": 1}}}).to_string());
    assert_eq!(s.pending.get("a").unwrap().dead_fingerprints, [FP, "bb"]);
}

#[test]
fn invalid_pending_released_and_readopted_records_are_dropped() {
    let s = parse(&json!({
        "__pendingReclaim": {"a": {"deadFingerprints": [], "firstSeenAt": 1}, "b": {"deadFingerprints": ["x"], "firstSeenAt": -1}, "c": {"deadFingerprints": ["x"]}, "d": {"deadFingerprints": ["x"], "firstSeenAt": 2}, "e": []},
        "__released": {"a": {"reason": "weird", "firstSeenAt": 1}, "b": {"reason": "modified", "firstSeenAt": "1"}, "c": {"reason": "modified", "firstSeenAt": 1}},
        "__readopted": {"a": {}, "b": {"firstSeenAt": 3}, "c": 5}
    }).to_string());
    assert_eq!(s.pending.keys(), ["d"]);
    assert_eq!(s.released.keys(), ["c"]);
    assert_eq!(s.readopted.keys(), ["b"]);
}

#[test]
fn a_file_that_is_missing_corrupt_or_not_an_object_reads_as_empty() {
    for bad in ["", "[", "[1]", "5", "null"] {
        assert_eq!(parse(bad), Sidecar::default(), "{bad:?}");
    }
    assert_eq!(read_sidecar(Path::new("definitely/not/here.json")), Sidecar::default());
}

#[test]
fn a_release_keeps_its_first_reason_and_time_and_a_clear_removes_it() {
    let mut s = Sidecar::default();
    s.record_released("a", ReleaseReason::Modified, 10.0);
    s.record_released("a", ReleaseReason::Abandoned, 99.0);
    assert_eq!(s.released.get("a"), Some(&Released { reason: ReleaseReason::Modified, first_seen_at: 10.0 }));
    s.clear_released("a", Path::new("/c"), "test");
    assert!(s.released.is_empty());
}

#[test]
fn the_oldest_entries_beyond_the_cap_are_dropped_first_with_the_name_as_the_tiebreak() {
    let mut m: Ordered<f64> = Ordered::default();
    for (n, t) in [("c", 5.0), ("a", 5.0), ("b", 1.0), ("d", 9.0)] {
        m.insert(n, t);
    }
    assert_eq!(drop_oldest(&mut m, 2, |t| *t), ["b", "a"]);
    assert_eq!(m.keys(), ["c", "d"]);
    assert!(drop_oldest(&mut m, 2, |t| *t).is_empty());
}

#[test]
fn a_timestamp_prints_as_an_integer_when_it_is_one() {
    assert_eq!(number(1700000000000.0).to_string(), "1700000000000");
    assert_eq!(number(1.5).to_string(), "1.5");
}

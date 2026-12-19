use super::*;
use crate::testing::{booted, mem, race};

fn raw(conn: &Connection, project: &str, repo: &str) -> Option<String> {
    meta::get(conn, &key(project, repo)).unwrap()
}

#[test]
fn the_first_sighting_creates_a_marker_and_says_it_is_new() {
    let conn = mem();
    let (marker, is_new) = record(&conn, "p1", "k1", SkipCause::RefUnresolvable, Some("main")).unwrap();
    assert!(is_new);
    assert_eq!((marker.cause, marker.branch.as_deref(), marker.nudged_at.as_deref()), (SkipCause::RefUnresolvable, Some("main"), None));
    let stored: serde_json::Value = serde_json::from_str(&raw(&conn, "p1", "k1").unwrap()).unwrap();
    assert_eq!(stored["cause"], "ref-unresolvable");
    assert_eq!(stored["branch"], "main");
    assert!(stored["nudgedAt"].is_null());
}

#[test]
fn an_unreadable_marker_has_no_branch_key() {
    let conn = mem();
    record(&conn, "p1", "k1", SkipCause::Unreadable, None).unwrap();
    let stored: serde_json::Value = serde_json::from_str(&raw(&conn, "p1", "k1").unwrap()).unwrap();
    assert_eq!(stored["cause"], "unreadable");
    assert!(stored.get("branch").is_none());
}

#[test]
fn a_repeat_of_the_same_cause_and_branch_is_not_new_and_writes_nothing() {
    let conn = mem();
    record(&conn, "p1", "k1", SkipCause::RefUnresolvable, Some("main")).unwrap();
    let before = raw(&conn, "p1", "k1");
    let (_, is_new) = record(&conn, "p1", "k1", SkipCause::RefUnresolvable, Some("main")).unwrap();
    assert!(!is_new);
    assert_eq!(raw(&conn, "p1", "k1"), before);
}

#[test]
fn a_changed_cause_or_branch_updates_the_marker_but_keeps_its_times_and_is_not_new() {
    let conn = mem();
    let (first, _) = record(&conn, "p1", "k1", SkipCause::RefUnresolvable, Some("main")).unwrap();
    let nudged = WatermarkFinalizeSkip { nudged_at: Some("2026-01-01T00:00:00.000Z".into()), ..first.clone() };
    write(&conn, &key("p1", "k1"), &nudged).unwrap();
    let (flipped, is_new) = record(&conn, "p1", "k1", SkipCause::Unreadable, None).unwrap();
    assert!(!is_new);
    assert_eq!(flipped, WatermarkFinalizeSkip { cause: SkipCause::Unreadable, branch: None, ..nudged.clone() });
    let (moved, is_new) = record(&conn, "p1", "k1", SkipCause::RefUnresolvable, Some("dev")).unwrap();
    assert!(!is_new);
    assert_eq!(
        (moved.branch.as_deref(), moved.detected_at.as_str(), moved.nudged_at),
        (Some("dev"), first.detected_at.as_str(), nudged.nudged_at)
    );
}

#[test]
fn a_marker_of_the_wrong_shape_reads_as_absent_so_the_next_record_is_new() {
    let conn = mem();
    for bad in ["", "not json", "null", "5", r#"{"cause":"other","detectedAt":"t"}"#, r#"{"cause":"unreadable"}"#] {
        meta::set(&conn, &key("p1", "k1"), bad).unwrap();
        let (_, is_new) = record(&conn, "p1", "k1", SkipCause::Unreadable, None).unwrap();
        assert!(is_new, "{bad:?}");
    }
}

#[test]
fn clearing_re_arms_the_marker() {
    let conn = mem();
    record(&conn, "p1", "k1", SkipCause::Unreadable, None).unwrap();
    clear(&conn, "p1", "k1").unwrap();
    clear(&conn, "p1", "k1").unwrap();
    assert_eq!(raw(&conn, "p1", "k1"), None);
    assert!(record(&conn, "p1", "k1", SkipCause::Unreadable, None).unwrap().1);
}

#[test]
fn pending_lists_only_this_projects_never_nudged_markers_with_their_raw_text() {
    let conn = mem();
    record(&conn, "p1", "k1", SkipCause::Unreadable, None).unwrap();
    record(&conn, "p1", "k:2", SkipCause::RefUnresolvable, Some("b")).unwrap();
    record(&conn, "p1", "k3", SkipCause::Unreadable, None).unwrap();
    record(&conn, "p10", "k1", SkipCause::Unreadable, None).unwrap();
    record(&conn, "p_", "k1", SkipCause::Unreadable, None).unwrap();
    let done = parse(&raw(&conn, "p1", "k3").unwrap()).unwrap();
    write(&conn, &key("p1", "k3"), &WatermarkFinalizeSkip { nudged_at: Some("t".into()), ..done }).unwrap();
    meta::set(&conn, &key("p1", "empty"), r#"{"cause":"unreadable","detectedAt":"t","nudgedAt":""}"#).unwrap();
    meta::set(&conn, &key("p1", "junk"), "junk").unwrap();
    let mut pending = list_pending(&conn, "p1").unwrap();
    pending.sort_by(|a, b| a.repo_key.cmp(&b.repo_key));
    assert_eq!(pending.iter().map(|p| p.repo_key.as_str()).collect::<Vec<_>>(), ["empty", "k1", "k:2"]);
    assert_eq!(pending[1].key, key("p1", "k1"));
    assert_eq!(Some(pending[1].raw.clone()), raw(&conn, "p1", "k1"));
    assert_eq!(list_pending(&conn, "p_").unwrap().len(), 1);
}

/// Atomicity: of N racing records of one pair exactly one is new, so exactly one caller files the episode's event.
#[tokio::test]
async fn racing_records_have_exactly_one_new() {
    let (store, _home) = booted("skip-new").await;
    let news = race(16, |_| {
        let s = store.clone();
        async move { s.watermark_skip_record("p1".into(), "k1".into(), SkipCause::Unreadable, None).await.unwrap().1 }
    })
    .await;
    assert_eq!(news.iter().filter(|n| **n).count(), 1);
    assert_eq!(store.watermark_skips_pending("p1".into()).await.unwrap().len(), 1);
}

use super::*;
use crate::meta;
use crate::testing::{booted, mem, race};

const T1: &str = "2026-01-01T00:00:00.000Z";
const T2: &str = "2026-01-02T00:00:00.000Z";
const KEY: &str = "stale_generation_merge_unresolved";

fn ctx(branch: &str) -> StaleContext {
    StaleContext { branch: Some(branch.into()), task_id: Some("t1".into()), project_id: "p1".into() }
}

fn put(conn: &Connection, raw: &str) {
    meta::set(conn, KEY, raw).unwrap();
}

const CONTENT: &str = r#""reason":"r","kind":"transient","firstDetectedAt":"a","lastAttemptAt":"b","attempts":2,"escalated":false"#;
const WATERMARK: &str = r#""watermark":{"reason":"w","firstDetectedAt":"a","lastAttemptAt":"b","attempts":3,"escalated":true}"#;

fn row(session: &str, extra: &str) -> String {
    format!(r#"{{"sessionId":"{session}","branch":null,"taskId":null,"projectId":"p1"{extra}}}"#)
}

#[test]
fn a_first_content_sighting_is_attempt_one_and_a_repeat_keeps_the_first_time_and_the_flag() {
    let (rows, first) = with_content_sighting(Vec::new(), "s1", &ctx("b1"), "no attribution", StaleKind::Definitive, T1);
    let content = first.content.clone().unwrap();
    assert_eq!((content.attempts, content.escalated, content.kind), (1, false, StaleKind::Definitive));
    assert_eq!((content.first_detected_at.as_str(), content.last_attempt_at.as_str()), (T1, T1));
    let rows = with_content_escalated(rows, "s1").unwrap();
    let (rows, again) = with_content_sighting(rows, "s1", &ctx("b2"), "other", StaleKind::Transient, T2);
    let content = again.content.clone().unwrap();
    assert_eq!((content.attempts, content.escalated, content.kind, content.reason.as_str()), (2, true, StaleKind::Transient, "other"));
    assert_eq!((content.first_detected_at.as_str(), content.last_attempt_at.as_str()), (T1, T2));
    assert_eq!(again.branch.as_deref(), Some("b2"));
    assert_eq!(rows, [again]);
}

#[test]
fn a_watermark_sighting_counts_on_its_own_and_leaves_the_content_tracker_alone() {
    let (rows, _) = with_content_sighting(Vec::new(), "s1", &ctx("b"), "r", StaleKind::Definitive, T1);
    let (rows, first) = with_watermark_sighting(rows, "s1", &ctx("b"), "wm", T1);
    assert_eq!(first.watermark.as_ref().map(|w| w.attempts), Some(1));
    assert_eq!(first.content.as_ref().map(|c| c.attempts), Some(1));
    let (_, second) = with_watermark_sighting(rows, "s1", &ctx("b"), "wm2", T2);
    let watermark = second.watermark.unwrap();
    assert_eq!((watermark.attempts, watermark.first_detected_at.as_str(), watermark.reason.as_str()), (2, T1, "wm2"));
    assert_eq!(second.content.map(|c| c.attempts), Some(1));
}

#[test]
fn the_first_content_sighting_on_a_watermark_only_row_is_attempt_one_and_carries_the_watermark() {
    let (rows, _) = with_watermark_sighting(Vec::new(), "s1", &ctx("b"), "wm", T1);
    let (_, row) = with_content_sighting(rows, "s1", &ctx("b"), "r", StaleKind::Transient, T2);
    let content = row.content.unwrap();
    assert_eq!((content.attempts, content.first_detected_at.as_str(), content.escalated), (1, T2, false));
    assert_eq!(row.watermark.map(|w| w.first_detected_at), Some(T1.to_owned()));
}

#[test]
fn escalating_the_content_check_needs_a_content_sighting_and_is_one_shot() {
    let (rows, _) = with_watermark_sighting(Vec::new(), "s1", &ctx("b"), "wm", T1);
    assert_eq!(with_content_escalated(rows.clone(), "s1"), None, "a watermark-only row has no content check to escalate");
    assert_eq!(with_content_escalated(rows, "missing"), None);
    let (rows, _) = with_content_sighting(Vec::new(), "s1", &ctx("b"), "r", StaleKind::Definitive, T1);
    let escalated = with_content_escalated(rows, "s1").unwrap();
    assert_eq!(with_content_escalated(escalated.clone(), "s1"), None);
    assert_eq!(escalated[0].content.as_ref().map(|c| c.escalated), Some(true));
}

#[test]
fn escalating_one_tracker_never_touches_the_other() {
    let (rows, _) = with_content_sighting(Vec::new(), "s1", &ctx("b"), "r", StaleKind::Definitive, T1);
    let (rows, _) = with_watermark_sighting(rows, "s1", &ctx("b"), "wm", T1);
    let rows = with_watermark_escalated(rows, "s1").unwrap();
    assert_eq!(with_watermark_escalated(rows.clone(), "s1"), None);
    assert_eq!((rows[0].content.as_ref().unwrap().escalated, rows[0].watermark.as_ref().unwrap().escalated), (false, true));
    let rows = with_content_escalated(rows, "s1").unwrap();
    assert_eq!((rows[0].content.as_ref().unwrap().escalated, rows[0].watermark.as_ref().unwrap().escalated), (true, true));
}

#[test]
fn escalating_the_watermark_needs_a_watermark_tracker() {
    let (rows, _) = with_content_sighting(Vec::new(), "s1", &ctx("b"), "r", StaleKind::Definitive, T1);
    assert_eq!(with_watermark_escalated(rows, "s1"), None);
}

#[test]
fn a_row_with_content_fields_and_no_kind_is_a_legacy_definitive_row() {
    let conn = mem();
    let legacy = CONTENT.replace(r#""kind":"transient","#, "");
    put(&conn, &format!("[{}]", row("s1", &format!(",{legacy}"))));
    let rows = list(&conn).unwrap();
    assert_eq!(rows[0].content.as_ref().map(|c| c.kind), Some(StaleKind::Definitive));
}

#[test]
fn the_default_kind_is_written_back_by_the_next_write_that_touches_the_row() {
    let conn = mem();
    put(&conn, &format!("[{}]", row("s1", &format!(",{}", CONTENT.replace(r#""kind":"transient","#, "")))));
    assert!(mark_content_escalated(&conn, "s1").unwrap());
    let stored = meta::get(&conn, KEY).unwrap().unwrap();
    assert!(stored.contains(r#""kind":"definitive""#), "{stored}");
}

#[test]
fn a_row_with_only_some_content_fields_or_an_unknown_kind_or_a_malformed_watermark_is_dropped() {
    let conn = mem();
    let partial = row("partial", r#","reason":"r","escalated":false"#);
    let only_kind = row("only-kind", r#","kind":"definitive""#);
    let bad_kind = row("bad-kind", &format!(",{}", CONTENT.replace("transient", "other")));
    let null_kind = row("null-kind", &format!(",{}", CONTENT.replace(r#""transient""#, "null")));
    let bad_wm = row("bad-wm", r#","watermark":{"reason":"w"}"#);
    let null_wm = row("null-wm", r#","watermark":null"#);
    let missing_project = r#"{"sessionId":"x"}"#;
    let good_content = row("good-content", &format!(",{CONTENT}"));
    let good_both = row("good-both", &format!(",{CONTENT},{WATERMARK}"));
    let good_wm_only = row("good-wm", &format!(",{WATERMARK}"));
    let bare = row("bare", "");
    put(
        &conn,
        &format!("[{partial},{only_kind},{bad_kind},{null_kind},{bad_wm},{null_wm},{missing_project},{good_content},{good_both},{good_wm_only},{bare},5,null]"),
    );
    let kept: Vec<String> = list(&conn).unwrap().into_iter().map(|e| e.session_id).collect();
    assert_eq!(kept, ["good-content", "good-both", "good-wm", "bare"]);
}

#[test]
fn a_write_drops_the_rows_a_read_would_have_dropped() {
    let conn = mem();
    put(&conn, &format!("[{},{}]", row("bad", r#","reason":"r""#), row("ok", "")));
    record_watermark(&conn, "s1", &ctx("b"), "wm").unwrap();
    let ids: Vec<String> = list(&conn).unwrap().into_iter().map(|e| e.session_id).collect();
    assert_eq!(ids, ["ok", "s1"]);
}

#[test]
fn the_stored_row_is_flat_for_the_content_check_and_nested_for_the_watermark() {
    let conn = mem();
    record_content(&conn, "s1", &ctx("b"), "r", StaleKind::Transient).unwrap();
    record_watermark(&conn, "s1", &ctx("b"), "wm").unwrap();
    let rows: serde_json::Value = serde_json::from_str(&meta::get(&conn, KEY).unwrap().unwrap()).unwrap();
    let mut keys: Vec<&str> = rows[0].as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "attempts",
            "branch",
            "escalated",
            "firstDetectedAt",
            "kind",
            "lastAttemptAt",
            "projectId",
            "reason",
            "sessionId",
            "taskId",
            "watermark"
        ]
    );
    assert_eq!(rows[0]["kind"], "transient");
    assert_eq!(rows[0]["watermark"]["attempts"], 1);
}

#[test]
fn a_watermark_only_row_stores_no_content_keys() {
    let conn = mem();
    record_watermark(&conn, "s1", &ctx("b"), "wm").unwrap();
    let rows: serde_json::Value = serde_json::from_str(&meta::get(&conn, KEY).unwrap().unwrap()).unwrap();
    let row = rows[0].as_object().unwrap();
    assert!(CONTENT_KEYS.iter().all(|k| !row.contains_key(*k)));
    assert_eq!(list(&conn).unwrap().len(), 1, "what it wrote it reads back");
}

#[test]
fn marking_a_watermark_only_row_for_content_escalation_writes_nothing() {
    let conn = mem();
    record_watermark(&conn, "s1", &ctx("b"), "wm").unwrap();
    let before = meta::get(&conn, KEY).unwrap();
    assert!(!mark_content_escalated(&conn, "s1").unwrap());
    assert_eq!(meta::get(&conn, KEY).unwrap(), before);
    assert!(mark_watermark_escalated(&conn, "s1").unwrap());
    assert!(!mark_content_escalated(&conn, "s1").unwrap());
    assert_eq!(list(&conn).unwrap().len(), 1, "the escalated watermark survives the content no-op");
}

/// Atomicity: N concurrent content sightings of one session leave exactly N attempts.
#[tokio::test]
async fn racing_content_sightings_are_all_counted() {
    let (store, _home) = booted("stale-content").await;
    race(16, |_| {
        let s = store.clone();
        async move { s.stale_generation_record_unresolved("s1".into(), ctx("b"), "r".into(), StaleKind::Definitive).await.unwrap() }
    })
    .await;
    let rows = store.stale_generation_unresolved().await.unwrap();
    assert_eq!(rows.iter().filter_map(|e| e.content.as_ref().map(|c| c.attempts)).collect::<Vec<_>>(), [16]);
}

/// Atomicity: N concurrent watermark sightings of one session leave exactly N attempts on the nested tracker.
#[tokio::test]
async fn racing_watermark_sightings_are_all_counted() {
    let (store, _home) = booted("stale-watermark").await;
    race(16, |_| {
        let s = store.clone();
        async move { s.stale_generation_record_watermark_unresolved("s1".into(), ctx("b"), "w".into()).await.unwrap() }
    })
    .await;
    let rows = store.stale_generation_unresolved().await.unwrap();
    assert_eq!(rows.iter().filter_map(|e| e.watermark.as_ref().map(|w| w.attempts)).collect::<Vec<_>>(), [16]);
}

/// Atomicity: N concurrent sightings of N sessions leave N rows.
#[tokio::test]
async fn racing_sightings_of_distinct_sessions_are_all_kept() {
    let (store, _home) = booted("stale-distinct").await;
    race(16, |i| {
        let s = store.clone();
        async move {
            if i % 2 == 0 {
                s.stale_generation_record_unresolved(format!("s{i}"), ctx("b"), "r".into(), StaleKind::Transient).await.unwrap();
            } else {
                s.stale_generation_record_watermark_unresolved(format!("s{i}"), ctx("b"), "w".into()).await.unwrap();
            }
        }
    })
    .await;
    assert_eq!(store.stale_generation_unresolved().await.unwrap().len(), 16);
}

/// Atomicity: of N racing content escalations exactly one answers true.
#[tokio::test]
async fn racing_content_escalations_have_exactly_one_flipper() {
    let (store, _home) = booted("stale-esc-content").await;
    store.stale_generation_record_unresolved("s1".into(), ctx("b"), "r".into(), StaleKind::Definitive).await.unwrap();
    let flips = race(16, |_| {
        let s = store.clone();
        async move { s.stale_generation_mark_escalated("s1".into()).await.unwrap() }
    })
    .await;
    assert_eq!(flips.iter().filter(|f| **f).count(), 1);
}

/// Atomicity: of N racing watermark escalations exactly one answers true.
#[tokio::test]
async fn racing_watermark_escalations_have_exactly_one_flipper() {
    let (store, _home) = booted("stale-esc-watermark").await;
    store.stale_generation_record_watermark_unresolved("s1".into(), ctx("b"), "w".into()).await.unwrap();
    let flips = race(16, |_| {
        let s = store.clone();
        async move { s.stale_generation_mark_watermark_escalated("s1".into()).await.unwrap() }
    })
    .await;
    assert_eq!(flips.iter().filter(|f| **f).count(), 1);
}

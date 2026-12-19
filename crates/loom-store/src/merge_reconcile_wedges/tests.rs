use super::*;
use crate::meta;
use crate::testing::{booted, mem, race};

const T1: &str = "2026-01-01T00:00:00.000Z";
const T2: &str = "2026-01-02T00:00:00.000Z";

fn ctx(branch: &str, repo_key: Option<&str>) -> ReconcileContext {
    ReconcileContext {
        branch: Some(branch.into()),
        task_id: Some("t1".into()),
        project_id: "p1".into(),
        repo_key: repo_key.map(Into::into),
    }
}

#[test]
fn a_first_sighting_creates_the_entry_and_a_repeat_bumps_it_replacing_the_context() {
    let (rows, first) = with_attempt(Vec::new(), "s1", &ctx("b1", Some("k1")), "no such repo", T1);
    assert_eq!(
        first,
        MergeReconcileWedge {
            session_id: "s1".into(),
            branch: Some("b1".into()),
            task_id: Some("t1".into()),
            project_id: "p1".into(),
            repo_key: Some("k1".into()),
            first_wedged_at: T1.into(),
            last_attempt_at: T1.into(),
            attempts: 1,
            reason: "no such repo".into(),
            escalated: false,
        }
    );
    let (rows, second) = with_attempt(rows, "s1", &ctx("b2", None), "still none", T2);
    assert_eq!((second.attempts, second.first_wedged_at.as_str(), second.last_attempt_at.as_str()), (2, T1, T2));
    assert_eq!((second.branch.as_deref(), second.repo_key.as_deref(), second.reason.as_str()), (Some("b2"), None, "still none"));
    assert_eq!(rows, [second]);
}

#[test]
fn a_repeat_keeps_the_escalated_flag_and_moves_the_entry_to_the_end() {
    let (rows, _) = with_attempt(Vec::new(), "s1", &ctx("b", None), "x", T1);
    let (rows, _) = with_attempt(rows, "s2", &ctx("b", None), "x", T1);
    let rows = with_escalated(rows, "s1").unwrap();
    let (rows, again) = with_attempt(rows, "s1", &ctx("b", None), "x", T2);
    assert!(again.escalated);
    assert_eq!(rows.iter().map(|e| e.session_id.as_str()).collect::<Vec<_>>(), ["s2", "s1"]);
}

#[test]
fn escalating_is_one_shot_and_needs_a_tracked_session() {
    let conn = mem();
    assert!(!mark_escalated(&conn, "s1").unwrap());
    assert_eq!(meta::get(&conn, "merge_reconcile_wedged").unwrap(), None);
    record_attempt(&conn, "s1", &ctx("b", None), "x").unwrap();
    assert!(mark_escalated(&conn, "s1").unwrap());
    assert!(!mark_escalated(&conn, "s1").unwrap());
    assert!(list(&conn).unwrap()[0].escalated);
}

#[test]
fn clearing_drops_the_session_and_an_untracked_clear_writes_nothing() {
    let conn = mem();
    clear(&conn, "s1").unwrap();
    assert_eq!(meta::get(&conn, "merge_reconcile_wedged").unwrap(), None);
    record_attempt(&conn, "s1", &ctx("b", None), "x").unwrap();
    record_attempt(&conn, "s2", &ctx("b", None), "x").unwrap();
    clear(&conn, "s1").unwrap();
    assert_eq!(list(&conn).unwrap().iter().map(|e| e.session_id.as_str()).collect::<Vec<_>>(), ["s2"]);
}

#[test]
fn the_stored_blob_has_the_reference_keys_and_null_for_an_absent_context() {
    let conn = mem();
    record_attempt(&conn, "s1", &ReconcileContext { branch: None, task_id: None, project_id: "p".into(), repo_key: None }, "x").unwrap();
    let rows: serde_json::Value = serde_json::from_str(&meta::get(&conn, "merge_reconcile_wedged").unwrap().unwrap()).unwrap();
    let row = rows[0].as_object().unwrap();
    let mut keys: Vec<&str> = row.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        ["attempts", "branch", "escalated", "firstWedgedAt", "lastAttemptAt", "projectId", "reason", "repoKey", "sessionId", "taskId"]
    );
    assert!(row["branch"].is_null() && row["repoKey"].is_null() && row["taskId"].is_null());
}

#[test]
fn a_row_of_the_wrong_shape_is_dropped_and_a_missing_context_reads_as_none() {
    let conn = mem();
    let ok = r#"{"sessionId":"s1","projectId":"p","firstWedgedAt":"a","lastAttemptAt":"b","attempts":1,"reason":"r","escalated":false}"#;
    let bad = r#"{"sessionId":"s2","projectId":"p","firstWedgedAt":"a","lastAttemptAt":"b","attempts":"1","reason":"r","escalated":false}"#;
    meta::set(&conn, "merge_reconcile_wedged", &format!("[{ok},{bad}]")).unwrap();
    let rows = list(&conn).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].branch.as_deref(), rows[0].repo_key.as_deref()), (None, None));
}

/// Atomicity: N concurrent attempts against one session leave exactly N attempts.
#[tokio::test]
async fn racing_attempts_on_one_session_are_all_counted() {
    let (store, _home) = booted("wedge-mr-same").await;
    race(16, |_| {
        let s = store.clone();
        async move { s.merge_reconcile_wedge_record_attempt("s1".into(), ctx("b", None), "x".into()).await.unwrap() }
    })
    .await;
    let rows = store.merge_reconcile_wedges().await.unwrap();
    assert_eq!(rows.iter().map(|e| e.attempts).collect::<Vec<_>>(), [16]);
}

/// Atomicity: N concurrent attempts against N sessions leave N entries.
#[tokio::test]
async fn racing_attempts_on_distinct_sessions_are_all_kept() {
    let (store, _home) = booted("wedge-mr-distinct").await;
    race(16, |i| {
        let s = store.clone();
        async move { s.merge_reconcile_wedge_record_attempt(format!("s{i}"), ctx("b", None), "x".into()).await.unwrap() }
    })
    .await;
    assert_eq!(store.merge_reconcile_wedges().await.unwrap().len(), 16);
}

/// Atomicity: of N racing escalations exactly one answers true, so exactly one caller sends the nudge.
#[tokio::test]
async fn racing_escalations_have_exactly_one_flipper() {
    let (store, _home) = booted("wedge-mr-escalate").await;
    store.merge_reconcile_wedge_record_attempt("s1".into(), ctx("b", None), "x".into()).await.unwrap();
    let flips = race(16, |_| {
        let s = store.clone();
        async move { s.merge_reconcile_wedge_mark_escalated("s1".into()).await.unwrap() }
    })
    .await;
    assert_eq!(flips.iter().filter(|f| **f).count(), 1);
    assert!(store.merge_reconcile_wedge("s1".into()).await.unwrap().unwrap().escalated);
}

/// Atomicity: N clears of one session racing N attempts on other sessions drop that one and lose none of the others.
#[tokio::test]
async fn racing_clears_never_lose_another_sessions_attempt() {
    let (store, _home) = booted("wedge-mr-clear").await;
    store.merge_reconcile_wedge_record_attempt("sx".into(), ctx("b", None), "x".into()).await.unwrap();
    race(16, |i| {
        let s = store.clone();
        async move {
            if i % 2 == 0 {
                s.merge_reconcile_wedge_clear("sx".into()).await.unwrap();
            } else {
                s.merge_reconcile_wedge_record_attempt(format!("sy{i}"), ctx("b", None), "x".into()).await.unwrap();
            }
        }
    })
    .await;
    let rows = store.merge_reconcile_wedges().await.unwrap();
    assert_eq!(rows.len(), 8);
    assert!(rows.iter().all(|e| e.session_id != "sx"));
}

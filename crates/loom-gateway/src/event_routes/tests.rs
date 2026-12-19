use axum::http::StatusCode;
use serde_json::{json, Value};

use super::*;
use crate::fixture::{rig, Rig};

async fn text(rig: &Rig, path: &str) -> (StatusCode, String) {
    let (status, _, body) = rig.call_full("GET", path, &[], "").await;
    (status, body)
}

async fn seed(rig: &Rig) {
    rig.sql(
        "PRAGMA foreign_keys = OFF;
         INSERT INTO wakes (id, session_id, wake_at, note, created_at, route) VALUES
           ('late', 's1', '2026-12-03T00:00:00.000Z', 'later', '2026-12-01T00:00:00.000Z', NULL),
           ('soon', 's1', '2026-12-02T00:00:00.000Z', 'sooner', '2026-12-01T00:00:00.000Z', '{\"channel\":\"c\"}'),
           ('other', 's2', '2026-12-01T00:00:00.000Z', 'not mine', '2026-12-01T00:00:00.000Z', NULL);
         INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, task_id, kind, detail_json, seq) VALUES
           ('e2', '2026-12-01T00:00:02.000Z', 'm1', 'w1', 't1', 'worker_parked', '{\"wakeId\":\"soon\"}', 2),
           ('e1', '2026-12-01T00:00:01.000Z', 'm1', NULL, NULL, 'wake_scheduled', NULL, 1),
           ('e3', '2026-12-01T00:00:03.000Z', 'm2', 'w2', NULL, 'worker_parked', '{\"wakeId\":\"x\"}', 3),
           ('e4', '2026-12-01T00:00:04.000Z', 'm2', NULL, NULL, 'wake_fired', NULL, 4);",
    )
    .await;
}

#[tokio::test]
async fn a_sessions_wakes_come_soonest_first_in_the_reference_field_order_with_the_route_parsed() {
    let rig = rig().await;
    seed(&rig).await;
    let (status, body) = text(&rig, "/api/sessions/s1/wakes").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        r#"[{"id":"soon","sessionId":"s1","wakeAt":"2026-12-02T00:00:00.000Z","note":"sooner","createdAt":"2026-12-01T00:00:00.000Z","route":{"channel":"c"}},{"id":"late","sessionId":"s1","wakeAt":"2026-12-03T00:00:00.000Z","note":"later","createdAt":"2026-12-01T00:00:00.000Z"}]"#
    );
}

#[tokio::test]
async fn a_session_with_no_wakes_and_an_unknown_session_both_answer_an_empty_list() {
    let rig = rig().await;
    seed(&rig).await;
    for path in ["/api/sessions/s3/wakes", "/api/sessions/no-such-session/wakes"] {
        assert_eq!(text(&rig, path).await, (StatusCode::OK, "[]".to_owned()), "{path}");
    }
    let (_, other) = rig.call("GET", "/api/sessions/s2/wakes", "").await;
    assert_eq!(other.as_array().unwrap().iter().map(|w| w["id"].clone()).collect::<Vec<_>>(), [json!("other")]);
}

#[tokio::test]
async fn a_managers_events_come_oldest_first_with_null_ids_kept_and_an_absent_detail_left_out() {
    let rig = rig().await;
    seed(&rig).await;
    let (status, body) = text(&rig, "/api/orchestration/events?managerId=m1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        r#"[{"id":"e1","ts":"2026-12-01T00:00:01.000Z","managerSessionId":"m1","workerSessionId":null,"taskId":null,"kind":"wake_scheduled"},{"id":"e2","ts":"2026-12-01T00:00:02.000Z","managerSessionId":"m1","workerSessionId":"w1","taskId":"t1","kind":"worker_parked","detail":{"wakeId":"soon"}}]"#
    );
}

#[tokio::test]
async fn the_kinds_filter_reads_across_every_manager_newest_first_and_only_the_named_kinds() {
    let rig = rig().await;
    seed(&rig).await;
    let ids = |body: Value| body.as_array().unwrap().iter().map(|e| e["id"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let (_, parked) = rig.call("GET", "/api/orchestration/events?kinds=worker_parked", "").await;
    assert_eq!(ids(parked), ["e3", "e2"]);
    let (_, both) = rig.call("GET", "/api/orchestration/events?kinds=worker_parked,%20wake_fired%20,,", "").await;
    assert_eq!(ids(both), ["e4", "e3", "e2"], "blanks and spaces around a kind are dropped");
    let (_, none) = rig.call("GET", "/api/orchestration/events?kinds=deploy", "").await;
    assert_eq!(none, json!([]));
}

#[tokio::test]
async fn kinds_wins_over_a_manager_id_that_is_also_present() {
    let rig = rig().await;
    seed(&rig).await;
    let (_, body) = rig.call("GET", "/api/orchestration/events?managerId=m1&kinds=wake_fired", "").await;
    assert_eq!(body.as_array().unwrap().iter().map(|e| e["id"].clone()).collect::<Vec<_>>(), [json!("e4")]);
}

#[tokio::test]
async fn an_unfiltered_read_returns_nothing_by_construction_whatever_the_log_holds() {
    let rig = rig().await;
    seed(&rig).await;
    for path in [
        "/api/orchestration/events",
        "/api/orchestration/events?managerId=",
        "/api/orchestration/events?kinds=",
        "/api/orchestration/events?kinds=,%20,",
        "/api/orchestration/events?managerId=unknown",
        "/api/orchestration/events?other=1",
    ] {
        assert_eq!(text(&rig, path).await, (StatusCode::OK, "[]".to_owned()), "{path}");
    }
}

#[tokio::test]
async fn an_unknown_kind_is_a_400_before_anything_is_read() {
    let rig = rig().await;
    seed(&rig).await;
    for path in ["/api/orchestration/events?kinds=worker_parked,not_a_kind", "/api/orchestration/events?kinds=not_a_kind&managerId=m1"] {
        assert_eq!(text(&rig, path).await, (StatusCode::BAD_REQUEST, r#"{"error":"unknown event kind in 'kinds'"}"#.to_owned()), "{path}");
    }
}

#[tokio::test]
async fn a_kinds_read_is_bounded_to_the_newest_five_hundred() {
    let rig = rig().await;
    rig.sql(
        "PRAGMA foreign_keys = OFF;
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 501)
         INSERT INTO orchestration_events (id, ts, manager_session_id, kind, seq)
         SELECT 'e' || i, '2026-12-01T00:00:00.000Z', 'm', 'deploy', i FROM n;",
    )
    .await;
    let (_, body) = rig.call("GET", "/api/orchestration/events?kinds=deploy", "").await;
    let events = body.as_array().unwrap();
    assert_eq!(events.len(), 500);
    assert_eq!(events[0]["id"], "e501", "newest first, so the oldest is the one cut");
}

#[test]
fn the_read_a_query_asks_for_is_decided_in_the_reference_order() {
    let q = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect::<Vec<_>>();
    assert_eq!(read_of(&q(&[])), Read::Nothing);
    assert_eq!(read_of(&q(&[("managerId", "m")])), Read::Manager("m".into()));
    assert_eq!(read_of(&q(&[("managerId", "m"), ("kinds", "deploy")])), Read::Kinds(vec!["deploy".into()]));
    assert_eq!(read_of(&q(&[("kinds", "deploy,nope")])), Read::UnknownKind);
    assert_eq!(read_of(&q(&[("kinds", " , ")])), Read::Nothing);
}

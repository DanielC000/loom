use serde_json::{json, Value};

use super::*;
use crate::testing::mem;

fn event(id: &str, project: &str, at: &str) -> RunEvent {
    RunEvent {
        id: id.into(),
        project_id: project.into(),
        key_id: None,
        run_id: None,
        kind: "cap_rejected".into(),
        detail: Value::Null,
        created_at: at.into(),
    }
}

fn ids(conn: &Connection, project: &str, limit: i64) -> Vec<String> {
    list_run_events(conn, project, limit).unwrap().into_iter().map(|e| e.id).collect()
}

#[test]
fn an_event_round_trips_with_its_detail_and_ids() {
    let conn = mem();
    let full = RunEvent {
        key_id: Some("k".into()),
        run_id: Some("r".into()),
        detail: json!({"cap": "concurrency", "limit": 2, "observed": 2, "agentId": "a"}),
        ..event("e", "p", "2026-01-01T00:00:00.000Z")
    };
    insert_run_event(&conn, &full).unwrap();
    insert_run_event(&conn, &event("bare", "p", "2026-01-01T00:00:00.000Z")).unwrap();
    let rows = list_run_events(&conn, "p", 10).unwrap();
    assert_eq!(rows.iter().find(|e| e.id == "e"), Some(&full));
    assert!(rows.iter().any(|e| e.id == "bare" && e.detail.is_null() && e.key_id.is_none() && e.run_id.is_none()));
}

#[test]
fn events_list_newest_first_with_a_tie_listing_the_later_insert_first() {
    let conn = mem();
    for (id, at) in [("a", "2026-01-01T00:00:00.000Z"), ("b", "2026-01-03T00:00:00.000Z"), ("c", "2026-01-02T00:00:00.000Z")] {
        insert_run_event(&conn, &event(id, "p", at)).unwrap();
    }
    insert_run_event(&conn, &event("t1", "p", "2026-01-04T00:00:00.000Z")).unwrap();
    insert_run_event(&conn, &event("t2", "p", "2026-01-04T00:00:00.000Z")).unwrap();
    insert_run_event(&conn, &event("other", "q", "2026-01-05T00:00:00.000Z")).unwrap();
    assert_eq!(ids(&conn, "p", 10), ["t2", "t1", "b", "c", "a"]);
    assert_eq!(ids(&conn, "p", 2), ["t2", "t1"]);
    assert_eq!(ids(&conn, "nobody", 10), Vec::<String>::new());
}

#[test]
fn a_malformed_or_empty_detail_reads_as_null_where_ts_throws() {
    let conn = mem();
    insert_run_event(&conn, &event("e", "p", "2026-01-01T00:00:00.000Z")).unwrap();
    for stored in ["{bad", ""] {
        conn.execute("UPDATE run_events SET detail_json = ?", [stored]).unwrap();
        assert_eq!(list_run_events(&conn, "p", 10).unwrap()[0].detail, Value::Null, "{stored:?}");
    }
}

#[tokio::test]
async fn the_default_page_is_two_hundred() {
    let (store, _home) = crate::testing::booted("run-events").await;
    for i in 0..201 {
        store.run_event_insert(event(&format!("e{i:03}"), "p", &format!("2026-01-01T00:00:00.{i:03}Z"))).await.unwrap();
    }
    let page = store.run_events_list("p".into(), None).await.unwrap();
    assert_eq!((page.len(), page[0].id.as_str()), (RUN_EVENTS_DEFAULT_LIMIT as usize, "e200"));
    assert_eq!(store.run_events_list("p".into(), Some(3)).await.unwrap().len(), 3);
}

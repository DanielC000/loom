use serde_json::json;

use super::*;
use crate::testing::{booted, mem, released_together, seed_session};

fn queue(conn: &Connection, msg_id: Option<&str>, worker: &str) {
    let detail = msg_id.map_or(json!({"sender": "mgr"}), |id| json!({"msgId": id, "sender": "mgr"}));
    append(
        conn,
        &NewEvent { manager_session_id: "mgr", worker_session_id: Some(worker), kind: "session_message_queued", detail, task_id: None },
    )
    .unwrap();
}

fn marker(conn: &Connection, msg_id: Option<&str>, reason: Option<&str>) {
    let mut detail = msg_id.map_or(json!({}), |id| json!({"msgId": id}));
    if let Some(reason) = reason {
        detail["reason"] = json!(reason);
    }
    append(conn, &NewEvent { manager_session_id: "", kind: DELIVERED_KIND, detail, ..Default::default() }).unwrap();
}

fn msg_ids(events: &[OrchestrationEvent]) -> Vec<String> {
    events.iter().map(|e| e.detail.as_ref().and_then(|d| d["msgId"].as_str()).unwrap_or("").to_owned()).collect()
}

fn markers(conn: &Connection) -> i64 {
    crate::testing::count(conn, "SELECT count(*) FROM orchestration_events WHERE kind = 'session_message_delivered'")
}

#[test]
fn a_queued_message_is_unresolved_until_its_marker_and_the_scan_is_oldest_first() {
    let conn = mem();
    queue(&conn, Some("m1"), "w1");
    queue(&conn, Some("m2"), "w2");
    queue(&conn, Some("m3"), "w1");
    assert_eq!(msg_ids(&undelivered(&conn).unwrap()), ["m1", "m2", "m3"]);
    marker(&conn, Some("m2"), None);
    marker(&conn, Some("orphan"), None);
    assert_eq!(msg_ids(&undelivered(&conn).unwrap()), ["m1", "m3"], "an orphan marker selects nothing");
    assert_eq!(msg_ids(&unresolved_for_worker(&conn, "w1").unwrap()), ["m1", "m3"]);
    assert!(unresolved_for_worker(&conn, "w2").unwrap().is_empty());
    assert!(is_delivered(&conn, "m2").unwrap() && !is_delivered(&conn, "m1").unwrap());
    marker(&conn, Some("m1"), Some("superseded"));
    assert_eq!(msg_ids(&undelivered(&conn).unwrap()), ["m3"], "a reasoned marker also resolves the message");
}

#[test]
fn a_queued_message_with_no_msg_id_is_its_own_key_and_a_marker_with_none_resolves_it() {
    let conn = mem();
    queue(&conn, None, "w");
    queue(&conn, Some("m"), "w");
    assert_eq!(undelivered(&conn).unwrap().len(), 2);
    marker(&conn, None, None);
    assert_eq!(msg_ids(&undelivered(&conn).unwrap()), ["m"]);
}

#[test]
fn the_anti_join_is_planned_through_the_delivered_msgid_index() {
    let conn = mem();
    let plan: Vec<String> =
        crate::repo::query_all(&conn, &format!("EXPLAIN QUERY PLAN SELECT id FROM orchestration_events WHERE {UNRESOLVED}"), [], |r| {
            r.get::<_, String>(3)
        })
        .unwrap();
    assert!(plan.iter().any(|step| step.contains("idx_orch_events_delivered_msgid")), "{plan:?}");
}

#[test]
fn the_hand_off_time_is_the_earliest_reasonless_marker() {
    let conn = mem();
    assert_eq!(delivered_at(&conn, "m").unwrap(), None);
    marker(&conn, Some("m"), Some("obsolete"));
    assert_eq!(delivered_at(&conn, "m").unwrap(), None, "a reasoned marker never delivered the text");
    conn.execute("UPDATE orchestration_events SET ts = '2026-01-05T00:00:00.000Z'", []).unwrap();
    marker(&conn, Some("m"), None);
    conn.execute("UPDATE orchestration_events SET ts = '2026-01-03T00:00:00.000Z' WHERE json_extract(detail_json, '$.reason') IS NULL", [])
        .unwrap();
    marker(&conn, Some("m"), None);
    assert_eq!(delivered_at(&conn, "m").unwrap().as_deref(), Some("2026-01-03T00:00:00.000Z"));
}

#[test]
fn cross_project_messages_are_matched_on_both_projects() {
    let conn = mem();
    for (from, to, n) in [("a", "b", 1), ("a", "c", 2), ("b", "a", 3), ("a", "b", 4)] {
        let detail = json!({"originProjectId": from, "targetProjectId": to, "n": n});
        append(&conn, &NewEvent { manager_session_id: "m", kind: "cross_project_message", detail, ..Default::default() }).unwrap();
    }
    let found = cross_project_from_to(&conn, "a", "b").unwrap();
    assert_eq!(found.iter().map(|e| e.detail.as_ref().unwrap()["n"].as_i64().unwrap()).collect::<Vec<_>>(), [1, 4]);
}

#[test]
fn a_hand_off_stamps_the_recipients_turn_and_a_reasoned_one_never_does() {
    let conn = mem();
    seed_session(&conn, "r", &[("turn_seq", "7")]);
    let handed = Resolution { sender: "mgr".into(), recipient: Some("r".into()), reason: None };
    assert!(resolve(&conn, "m1", &handed).unwrap());
    assert!(!resolve(&conn, "m1", &handed).unwrap(), "already resolved");
    let reasoned = Resolution { reason: Some("superseded".into()), ..handed.clone() };
    assert!(resolve(&conn, "m2", &reasoned).unwrap());
    assert!(resolve(&conn, "m3", &Resolution { reason: Some(String::new()), ..handed.clone() }).unwrap(), "an empty reason is no reason");
    assert!(resolve(&conn, "m4", &Resolution { recipient: Some("gone".into()), ..handed.clone() }).unwrap());
    assert!(resolve(&conn, "m5", &Resolution::default()).unwrap());
    let rows = crate::event_reads::for_manager(&conn, "mgr").unwrap();
    let detail = |i: usize| rows[i].detail.clone().unwrap();
    assert_eq!(detail(0), json!({"msgId": "m1", "turnSeqAtDelivery": 7}));
    assert_eq!(rows[0].worker_session_id.as_deref(), Some("r"));
    assert_eq!(detail(1), json!({"msgId": "m2", "reason": "superseded"}));
    assert_eq!(detail(2), json!({"msgId": "m3", "turnSeqAtDelivery": 7}));
    assert_eq!(detail(3), json!({"msgId": "m4"}), "a recipient with no row stamps nothing");
    assert_eq!(rows.len(), 4, "m5 was filed under the empty sender");
    assert_eq!(markers(&conn), 5);
}

#[tokio::test]
async fn racing_resolutions_of_one_message_write_exactly_one_marker() {
    let (store, _home) = booted("resolve-race").await;
    let wins = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.queued_message_resolve("m".into(), Resolution::default()).await.unwrap()
        }
    })
    .await;
    assert_eq!(wins.iter().filter(|won| **won).count(), 1);
    assert_eq!(store.call(|c| Ok(markers(c))).await.unwrap(), 1);
}

#[tokio::test]
async fn the_resolution_split_into_check_then_append_writes_a_marker_per_racer() {
    let (store, _home) = booted("resolve-split").await;
    let wrote = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            let delivered = store.queued_message_is_delivered("m".into()).await.unwrap();
            gate.wait().await;
            if !delivered {
                let detail = json!({"msgId": "m"});
                store
                    .call(move |c| append(c, &NewEvent { manager_session_id: "", kind: DELIVERED_KIND, detail, ..Default::default() }))
                    .await
                    .unwrap();
            }
            !delivered
        }
    })
    .await;
    assert!(wrote.iter().all(|w| *w), "every racer saw the message unresolved");
    assert_eq!(store.call(|c| Ok(markers(c))).await.unwrap(), 8, "the duplicate hand-offs the one-closure resolve prevents");
}

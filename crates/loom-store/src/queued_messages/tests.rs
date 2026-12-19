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

fn queue_with(conn: &Connection, detail: Value, task: Option<&str>) -> OrchestrationEvent {
    append(
        conn,
        &NewEvent { manager_session_id: "mgr", worker_session_id: Some("dead"), kind: "session_message_queued", detail, task_id: task },
    )
    .unwrap();
    unresolved_for_worker(conn, "dead").unwrap().pop().unwrap()
}

fn carry(record: &OrchestrationEvent, text: &str) -> Remint {
    Remint { record: record.clone(), recipient: "pred".into(), superseded_under: "dead".into(), text: text.into() }
}

fn of_kind(conn: &Connection, kind: &str) -> Vec<OrchestrationEvent> {
    query_events(conn, "WHERE kind = ? ORDER BY ts, rowid", [kind]).unwrap()
}

#[test]
fn a_remint_queues_the_carried_record_for_the_new_recipient_supersedes_the_old_and_links_the_two() {
    let conn = mem();
    let old = queue_with(
        &conn,
        json!({"msgId": "old", "text": "t", "sender": "boss", "kind": "warning", "rootMsgId": "root", "chainDepth": 2,
               "reportEventId": "rep", "joinedOntoParkedRoot": true, "giveUpHeldUntil": 99, "route": {"channel": "c", "chatId": "x"}}),
        Some("task-1"),
    );
    let new = remint(&conn, &carry(&old, "carried text")).unwrap().unwrap().msg_id;
    let queued = of_kind(&conn, "session_message_queued").into_iter().find(|e| e.worker_session_id.as_deref() == Some("pred")).unwrap();
    let detail = queued.detail.unwrap();
    assert_eq!(
        [&detail["msgId"], &detail["text"], &detail["sender"], &detail["kind"], &detail["rootMsgId"], &detail["reportEventId"]],
        [&json!(new), &json!("carried text"), &json!("boss"), &json!("warning"), &json!("root"), &json!("rep")]
    );
    assert_eq!((&detail["chainDepth"], &detail["joinedOntoParkedRoot"]), (&json!(2), &json!(true)));
    assert!(detail.get("route").is_none() && detail.get("giveUpHeldUntil").is_none(), "the TS carry passes neither");
    assert_eq!((queued.manager_session_id.as_str(), queued.task_id.as_deref()), ("boss", Some("task-1")));
    assert!(unresolved_for_worker(&conn, "dead").unwrap().is_empty(), "the old record is resolved");
    let marker = of_kind(&conn, DELIVERED_KIND).pop().unwrap();
    assert_eq!(marker.detail.unwrap(), json!({"msgId": "old", "reason": "superseded"}));
    assert_eq!((marker.manager_session_id.as_str(), marker.worker_session_id.as_deref()), ("boss", Some("dead")));
    let gave_up = of_kind(&conn, "session_message_gave_up").pop().unwrap();
    assert_eq!(
        gave_up.detail.unwrap(),
        json!({"msgId": "old", "rootMsgId": "root", "chainDepth": 2, "outcome": "reminted", "remintedAs": new})
    );
    assert_eq!((gave_up.worker_session_id.as_deref(), gave_up.task_id.as_deref()), (Some("pred"), Some("task-1")));
}

#[test]
fn a_record_with_no_kind_chain_or_sender_gets_the_defaults_a_fresh_enqueue_would() {
    let conn = mem();
    let old = queue_with(&conn, json!({"msgId": "old", "text": "t"}), None);
    let new = remint(&conn, &carry(&old, "t")).unwrap().unwrap().msg_id;
    let detail = of_kind(&conn, "session_message_queued").pop().unwrap().detail.unwrap();
    assert_eq!(
        [&detail["kind"], &detail["rootMsgId"], &detail["chainDepth"], &detail["sender"], &detail["joinedOntoParkedRoot"]],
        [&json!("agent"), &json!(new), &json!(0), &json!("mgr"), &json!(false)],
        "an unknown kind reads as agent, a missing root is the new message's own id, a missing sender is the record's manager"
    );
    assert!(detail.get("reportEventId").is_none());
    let gave_up = of_kind(&conn, "session_message_gave_up").pop().unwrap().detail.unwrap();
    assert_eq!(
        (&gave_up["rootMsgId"], &gave_up["chainDepth"]),
        (&json!("old"), &json!(0)),
        "the link roots at the OLD id when no root was carried"
    );
}

#[test]
fn a_record_with_no_message_id_is_reminted_without_a_link() {
    let conn = mem();
    let old = queue_with(&conn, json!({"text": "t", "sender": "boss"}), None);
    remint(&conn, &carry(&old, "t")).unwrap();
    assert_eq!(of_kind(&conn, "session_message_gave_up").len() + of_kind(&conn, DELIVERED_KIND).len(), 0);
    assert_eq!(of_kind(&conn, "session_message_queued").len(), 2);
}

#[test]
fn a_remint_of_a_record_resolved_since_it_was_read_appends_nothing_and_says_so() {
    let conn = mem();
    let old = queue_with(&conn, json!({"msgId": "old", "text": "t", "sender": "boss"}), None);
    resolve(&conn, "old", &Resolution { sender: "boss".into(), recipient: Some("dead".into()), reason: None }).unwrap();
    assert_eq!(remint(&conn, &carry(&old, "t")).unwrap(), None, "reported as not carried");
    assert_eq!(of_kind(&conn, "session_message_queued").len(), 1, "no copy for the successor");
    assert_eq!(of_kind(&conn, "session_message_gave_up").len(), 0, "no link to a copy that does not exist");
    assert_eq!(of_kind(&conn, DELIVERED_KIND).len(), 1, "the one hand-off marker, no second resolution");
}

#[test]
fn a_remint_that_fails_at_its_last_write_leaves_nothing_behind() {
    let conn = mem();
    let old = queue_with(&conn, json!({"msgId": "old", "text": "t"}), None);
    conn.execute_batch(
        "CREATE TRIGGER forced BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'session_message_gave_up' BEGIN SELECT RAISE(ABORT, 'forced'); END",
    )
    .unwrap();
    assert!(remint(&conn, &carry(&old, "t")).is_err());
    assert_eq!(of_kind(&conn, "session_message_queued").len(), 1, "no new record");
    assert_eq!(unresolved_for_worker(&conn, "dead").unwrap().len(), 1, "the old one is still unresolved");
}

#[test]
fn a_recorded_nudge_is_an_unresolved_warning_from_the_system_rooted_at_its_own_id() {
    let conn = mem();
    let msg_id = record_nudge(&conn, &NewNudge { recipient: "pred".into(), text: "[loom:recycle-failed] x".into() }).unwrap();
    let rows = unresolved_for_worker(&conn, "pred").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].manager_session_id.as_str(), rows[0].kind.as_str()), ("system", "session_message_queued"));
    assert_eq!(
        rows[0].detail,
        Some(json!({
            "msgId": msg_id, "text": "[loom:recycle-failed] x", "sender": "system", "kind": "warning",
            "rootMsgId": msg_id, "chainDepth": 0, "joinedOntoParkedRoot": false,
        }))
    );
}

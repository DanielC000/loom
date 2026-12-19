use super::*;
use crate::events::{append, NewEvent};
use crate::testing::{booted, mem, released_together, seed_store_session};
use serde_json::json;

fn row(id: &str, session: &str, at: &str) -> WakeRow {
    WakeRow {
        id: id.to_owned(),
        session_id: session.to_owned(),
        wake_at: at.to_owned(),
        note: format!("note {id}"),
        created_at: "2026-12-01T00:00:00.000Z".to_owned(),
        route: None,
    }
}

fn db() -> Connection {
    let conn = mem();
    conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    conn
}

fn parked(conn: &Connection, session: &str, detail: serde_json::Value) {
    let event =
        NewEvent { manager_session_id: "mgr", kind: "worker_parked", detail, worker_session_id: Some(session), ..NewEvent::default() };
    append(conn, &event).unwrap();
}

#[test]
fn a_wake_round_trips_with_its_route_text_untouched() {
    let conn = db();
    let routed = WakeRow { route: Some(r#"{"channel":"c","chatId":"1"}"#.to_owned()), ..row("w1", "s1", "2026-12-02T00:00:00.000Z") };
    insert(&conn, &routed).unwrap();
    assert_eq!(get(&conn, "w1").unwrap(), Some(routed));
    assert_eq!(get(&conn, "missing").unwrap(), None);
}

#[test]
fn only_the_wakes_at_or_before_now_are_due_and_they_come_oldest_first() {
    let conn = db();
    for (id, at) in [("late", "2026-12-03T00:00:00.000Z"), ("b", "2026-12-02T00:00:00.000Z"), ("a", "2026-12-01T00:00:00.000Z")] {
        insert(&conn, &row(id, "s1", at)).unwrap();
    }
    let due: Vec<String> = list_due(&conn, "2026-12-02T00:00:00.000Z").unwrap().into_iter().map(|w| w.id).collect();
    assert_eq!(due, ["a", "b"], "the boundary instant is due, a later wake is not");
}

#[test]
fn a_delete_reports_whether_this_call_removed_the_row() {
    let conn = db();
    insert(&conn, &row("w1", "s1", "2026-12-01T00:00:00.000Z")).unwrap();
    assert!(delete(&conn, "w1").unwrap(), "the first caller owns the wake");
    assert!(!delete(&conn, "w1").unwrap(), "a second caller lost it");
}

#[test]
fn cancelling_a_sessions_wakes_removes_exactly_that_sessions_and_counts_them() {
    let conn = db();
    for (id, session) in [("a", "s1"), ("b", "s1"), ("c", "s2")] {
        insert(&conn, &row(id, session, "2026-12-01T00:00:00.000Z")).unwrap();
    }
    assert_eq!(cancel_for_session(&conn, "s1").unwrap(), 2);
    assert_eq!(get(&conn, "a").unwrap(), None);
    assert!(get(&conn, "c").unwrap().is_some(), "another session's wake stays");
    assert_eq!(cancel_for_session(&conn, "s1").unwrap(), 0, "a second cancel finds none");
}

#[test]
fn a_sessions_wakes_list_soonest_first_and_never_include_another_sessions() {
    let conn = db();
    for (id, session, at) in [
        ("late", "s1", "2026-12-03T00:00:00.000Z"),
        ("other", "s2", "2026-12-01T00:00:00.000Z"),
        ("soon", "s1", "2026-12-02T00:00:00.000Z"),
    ] {
        insert(&conn, &row(id, session, at)).unwrap();
    }
    let ids = |session| list_for_session(&conn, session).unwrap().into_iter().map(|w| w.id).collect::<Vec<_>>();
    assert_eq!(ids("s1"), ["soon", "late"]);
    assert_eq!(ids("s2"), ["other"]);
    assert!(ids("unknown").is_empty());
}

#[test]
fn the_wire_shape_is_camel_case_in_order_with_the_route_parsed_and_left_out_when_absent_or_empty() {
    let plain = row("w1", "s1", "2026-12-02T00:00:00.000Z").to_wire().unwrap();
    assert_eq!(
        plain.to_string(),
        r#"{"id":"w1","sessionId":"s1","wakeAt":"2026-12-02T00:00:00.000Z","note":"note w1","createdAt":"2026-12-01T00:00:00.000Z"}"#
    );
    let routed = WakeRow { route: Some(r#"{"channel":"c"}"#.to_owned()), ..row("w2", "s1", "2026-12-02T00:00:00.000Z") };
    assert_eq!(routed.to_wire().unwrap()["route"], json!({ "channel": "c" }));
    let empty = WakeRow { route: Some(String::new()), ..row("w3", "s1", "2026-12-02T00:00:00.000Z") };
    assert!(empty.to_wire().unwrap().get("route").is_none());
    let bad = WakeRow { route: Some("not json".to_owned()), ..row("w4", "s1", "2026-12-02T00:00:00.000Z") };
    assert!(bad.to_wire().is_err());
}

fn scheduled_events(conn: &Connection, session: &str) -> Vec<String> {
    let mut statement = conn
        .prepare("SELECT detail_json FROM orchestration_events WHERE kind = 'wake_scheduled' AND manager_session_id = ?1 ORDER BY seq")
        .unwrap();
    statement.query_map([session], |r| r.get::<_, String>(0)).unwrap().collect::<Result<_, _>>().unwrap()
}

#[test]
fn scheduling_inserts_the_wake_and_files_its_event_naming_the_wake_and_its_instant() {
    let conn = db();
    let wake = row("w1", "s1", "2026-12-02T00:00:00.000Z");
    assert_eq!(schedule(&conn, &wake, 10).unwrap(), Some(wake.clone()));
    assert_eq!(get(&conn, "w1").unwrap(), Some(wake));
    assert_eq!(scheduled_events(&conn, "s1"), [r#"{"wakeId":"w1","wakeAt":"2026-12-02T00:00:00.000Z"}"#]);
}

#[test]
fn a_session_at_its_cap_is_refused_with_no_wake_and_no_event_written_and_another_session_is_not_counted() {
    let conn = db();
    for n in 0..3 {
        assert!(schedule(&conn, &row(&format!("w{n}"), "s1", "2026-12-02T00:00:00.000Z"), 3).unwrap().is_some());
    }
    assert_eq!(schedule(&conn, &row("over", "s1", "2026-12-02T00:00:00.000Z"), 3).unwrap(), None);
    assert_eq!(get(&conn, "over").unwrap(), None);
    assert_eq!(scheduled_events(&conn, "s1").len(), 3);
    assert!(schedule(&conn, &row("other", "s2", "2026-12-02T00:00:00.000Z"), 3).unwrap().is_some());
}

#[test]
fn a_parks_own_wake_is_the_one_its_latest_park_event_names() {
    let conn = db();
    insert(&conn, &row("park-1", "s1", "2026-12-02T00:00:00.000Z")).unwrap();
    insert(&conn, &row("wake-me", "s1", "2026-12-02T00:00:00.000Z")).unwrap();
    parked(&conn, "s1", json!({ "source": "manager", "wakeId": "park-1" }));
    assert_eq!(park_wake_for_session(&conn, "s1").unwrap().map(|w| w.id).as_deref(), Some("park-1"), "never the session's wake_me");
    insert(&conn, &row("park-2", "s1", "2026-12-03T00:00:00.000Z")).unwrap();
    parked(&conn, "s1", json!({ "wakeId": "park-2" }));
    assert_eq!(park_wake_for_session(&conn, "s1").unwrap().map(|w| w.id).as_deref(), Some("park-2"), "the latest park wins");
}

#[test]
fn a_park_with_no_wake_a_fired_wake_or_unreadable_detail_names_nothing() {
    let conn = db();
    assert_eq!(park_wake_for_session(&conn, "s1").unwrap(), None, "never parked");
    parked(&conn, "s1", json!({ "wakeId": null }));
    assert_eq!(park_wake_for_session(&conn, "s1").unwrap(), None, "no wake was scheduled");
    parked(&conn, "s1", json!({ "wakeId": "gone" }));
    assert_eq!(park_wake_for_session(&conn, "s1").unwrap(), None, "the wake already fired");
    conn.execute(
        "INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, kind, detail_json, seq) VALUES ('bad', '2026-12-04T00:00:00.000Z', 'mgr', 's2', 'worker_parked', 'not json', 9999)",
        [],
    )
    .unwrap();
    assert_eq!(park_wake_for_session(&conn, "s2").unwrap(), None, "unreadable detail is not an error");
}

#[test]
fn the_batched_read_groups_each_sessions_wakes_soonest_first_and_leaves_out_a_session_with_none() {
    let conn = db();
    for (id, session, at) in [
        ("s1-late", "s1", "2026-12-03T00:00:00.000Z"),
        ("s2-only", "s2", "2026-12-01T00:00:00.000Z"),
        ("s1-soon", "s1", "2026-12-02T00:00:00.000Z"),
        ("s3-unasked", "s3", "2026-12-01T00:00:00.000Z"),
    ] {
        insert(&conn, &row(id, session, at)).unwrap();
    }
    let ids = ["s1".to_owned(), "s2".to_owned(), "none".to_owned()];
    let grouped = list_for_sessions(&conn, &ids).unwrap();
    let names = |session: &str| grouped[session].iter().map(|w| w.id.clone()).collect::<Vec<_>>();
    assert_eq!(names("s1"), ["s1-soon", "s1-late"]);
    assert_eq!(names("s2"), ["s2-only"]);
    assert_eq!(grouped.len(), 2);
    assert!(list_for_sessions(&conn, &[]).unwrap().is_empty());
}

#[test]
fn the_pending_count_is_per_session() {
    let conn = db();
    for (id, session) in [("a", "s1"), ("b", "s1"), ("c", "s2")] {
        insert(&conn, &row(id, session, "2026-12-01T00:00:00.000Z")).unwrap();
    }
    assert_eq!((count_pending(&conn, "s1").unwrap(), count_pending(&conn, "s2").unwrap(), count_pending(&conn, "s3").unwrap()), (2, 1, 0));
}

#[tokio::test]
async fn racing_schedules_for_one_session_stop_at_the_cap_and_file_one_event_per_wake() {
    let (store, _home) = booted("wake-cap-race").await;
    seed_store_session(&store, "s1").await;
    let results = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.wake_schedule(row(&format!("w{i}"), "s1", "2026-12-02T00:00:00.000Z"), 3).await.unwrap().is_some()
        }
    })
    .await;
    assert_eq!(results.iter().filter(|ok| **ok).count(), 3, "exactly the cap won");
    assert_eq!(store.wake_count_pending("s1".into()).await.unwrap(), 3);
    let events = store.call(|c| Ok(scheduled_events(c, "s1"))).await.unwrap();
    assert_eq!(events.len(), 3, "a refused schedule files no event");
}

/// The cap written as a count and a separate insert: every racer sees room, so the session ends over its cap.
#[tokio::test]
async fn the_schedule_split_into_count_then_insert_overshoots_the_cap() {
    let (store, _home) = booted("wake-cap-split").await;
    seed_store_session(&store, "s1").await;
    let admitted = released_together(8, |i, gate| {
        let store = store.clone();
        async move {
            let room = store.wake_count_pending("s1".into()).await.unwrap() < 3;
            gate.wait().await;
            if room {
                store.wake_insert(row(&format!("w{i}"), "s1", "2026-12-02T00:00:00.000Z")).await.unwrap();
            }
            room
        }
    })
    .await;
    assert!(admitted.iter().all(|room| *room), "every racer counted fewer than the cap");
    assert_eq!(store.wake_count_pending("s1".into()).await.unwrap(), 8, "the overshoot the one-closure schedule prevents");
}

#[tokio::test]
async fn racing_deletes_of_one_wake_give_exactly_one_caller_the_wake() {
    let (store, _home) = booted("wake-delete-race").await;
    seed_store_session(&store, "s1").await;
    store.wake_insert(row("w1", "s1", "2026-12-02T00:00:00.000Z")).await.unwrap();
    let owners = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.wake_delete("w1".into()).await.unwrap()
        }
    })
    .await;
    assert_eq!(owners.iter().filter(|owner| **owner).count(), 1);
}

/// The claim written as a read and a separate delete: every racer reads the wake, so every one of them fires it.
#[tokio::test]
async fn the_delete_split_into_get_then_delete_lets_every_racer_fire_the_wake() {
    let (store, _home) = booted("wake-delete-split").await;
    seed_store_session(&store, "s1").await;
    store.wake_insert(row("w1", "s1", "2026-12-02T00:00:00.000Z")).await.unwrap();
    let (acted, owned): (Vec<bool>, Vec<bool>) = released_together(8, |_, gate| {
        let store = store.clone();
        async move {
            let wake = store.wake_get("w1".into()).await.unwrap();
            gate.wait().await;
            let removed = store.wake_delete("w1".into()).await.unwrap();
            (wake.is_some(), removed)
        }
    })
    .await
    .into_iter()
    .unzip();
    assert_eq!(acted.iter().filter(|a| **a).count(), 8, "the read alone admits every racer, so a get-based claim fires the wake 8 times");
    assert_eq!(owned.iter().filter(|o| **o).count(), 1, "only the delete's own answer admits exactly one");
}

fn park_and_wake(conn: &Connection, wake_id: &str) {
    crate::testing::seed_session(conn, "s1", &[("role", "worker"), ("process_state", "exited"), ("resumability", "resumable")]);
    insert(conn, &row(wake_id, "s1", "2026-12-02T00:00:00.000Z")).unwrap();
    parked(conn, "s1", json!({ "wakeId": wake_id }));
}

fn unpark(conn: &Connection) {
    let event = NewEvent { manager_session_id: "mgr", kind: "worker_unparked", worker_session_id: Some("s1"), ..NewEvent::default() };
    append(conn, &event).unwrap();
}

#[test]
fn a_parks_own_wake_goes_back_while_the_worker_is_still_parked() {
    let conn = db();
    park_and_wake(&conn, "park-1");
    assert!(delete(&conn, "park-1").unwrap());
    assert!(put_back(&conn, &row("park-1", "s1", "2026-12-02T00:00:00.000Z")).unwrap());
    assert!(get(&conn, "park-1").unwrap().is_some());
}

#[test]
fn a_parks_own_wake_is_not_resurrected_once_a_resume_has_ended_the_park() {
    let conn = db();
    park_and_wake(&conn, "park-1");
    assert!(delete(&conn, "park-1").unwrap());
    unpark(&conn);
    assert!(
        !put_back(&conn, &row("park-1", "s1", "2026-12-02T00:00:00.000Z")).unwrap(),
        "the park ended between the claim and the put-back"
    );
    assert_eq!(get(&conn, "park-1").unwrap(), None, "a resurrected wake would fire a second nudge");
}

const NO_EVENTS: &str = "CREATE TRIGGER no_events BEFORE INSERT ON orchestration_events BEGIN SELECT RAISE(ABORT, 'no events'); END";

fn event_of(kind: &str) -> EventInput {
    EventInput {
        manager_session_id: "mgr".to_owned(),
        kind: kind.to_owned(),
        detail: json!({ "reason": "test" }),
        worker_session_id: Some("s1".to_owned()),
        ..EventInput::default()
    }
}

async fn parked_store(name: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(name).await;
    seed_store_session(&store, "s1").await;
    store.wake_insert(row("park-1", "s1", "2026-12-02T00:00:00.000Z")).await.unwrap();
    store.wake_insert(row("wake-me", "s1", "2026-12-03T00:00:00.000Z")).await.unwrap();
    store.event_append(EventInput { detail: json!({ "wakeId": "park-1" }), ..event_of("worker_parked") }).await.unwrap();
    (store, home)
}

#[tokio::test]
async fn ending_a_park_deletes_its_own_wake_only_and_files_the_event_with_it() {
    let (store, _home) = parked_store("wake-end-park").await;
    store.wake_end_park("s1".to_owned(), event_of("worker_unparked")).await.unwrap();
    assert_eq!(store.wake_get("park-1".to_owned()).await.unwrap(), None);
    assert!(store.wake_get("wake-me".to_owned()).await.unwrap().is_some(), "a wake_me is not the park's wake");
    assert!(store.events_has_worker_event_kind("s1".to_owned(), "worker_unparked".to_owned()).await.unwrap());
}

/// The delete and the event are one transaction: an event that cannot be filed leaves the wake where it was.
#[tokio::test]
async fn ending_a_park_whose_event_cannot_be_filed_deletes_nothing() {
    let (store, _home) = parked_store("wake-end-park-rollback").await;
    store.call(|c| Ok(c.execute_batch(NO_EVENTS)?)).await.unwrap();
    store.wake_end_park("s1".to_owned(), event_of("worker_unparked")).await.expect_err("the event is refused");
    assert!(store.wake_get("park-1".to_owned()).await.unwrap().is_some());
}

#[test]
fn any_other_wake_goes_back_whatever_the_park_state() {
    let conn = db();
    park_and_wake(&conn, "park-1");
    unpark(&conn);
    assert!(put_back(&conn, &row("wake-me", "s1", "2026-12-02T00:00:00.000Z")).unwrap(), "a wake_me is not the park's own wake");
    assert!(get(&conn, "wake-me").unwrap().is_some());
}

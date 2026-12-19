use super::*;
use crate::events::{append, NewEvent};
use crate::testing::{mem, seed_session};

const TASK: &str = "t1";

fn worker(conn: &Connection, id: &str, set: &[(&str, &str)]) {
    let defaults = [("role", "worker"), ("task_id", TASK), ("process_state", "exited"), ("resumability", "resumable")];
    let mut columns: Vec<(&str, &str)> =
        defaults.into_iter().filter(|(name, _)| !set.iter().any(|(set_name, _)| set_name == name)).collect();
    columns.extend_from_slice(set);
    seed_session(conn, id, &columns);
}

fn event(conn: &Connection, kind: &str, session: &str) {
    append(conn, &NewEvent { manager_session_id: "mgr", kind, worker_session_id: Some(session), ..NewEvent::default() }).unwrap();
}

fn parked(conn: &Connection, exclude: Option<&str>) -> Option<String> {
    parked_session_for_task(conn, TASK, exclude).unwrap()
}

fn db() -> Connection {
    let conn = mem();
    conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    conn
}

#[test]
fn a_worker_whose_latest_park_is_unanswered_holds_the_task() {
    let conn = db();
    worker(&conn, "w1", &[]);
    event(&conn, "worker_parked", "w1");
    assert_eq!(parked(&conn, None).as_deref(), Some("w1"));
}

#[test]
fn a_worker_never_parked_does_not_hold_the_task() {
    let conn = db();
    worker(&conn, "w1", &[]);
    assert_eq!(parked(&conn, None), None);
}

#[test]
fn an_unpark_after_the_park_releases_the_task_and_a_later_park_takes_it_again() {
    let conn = db();
    worker(&conn, "w1", &[]);
    event(&conn, "worker_parked", "w1");
    event(&conn, "worker_unparked", "w1");
    assert_eq!(parked(&conn, None), None);
    event(&conn, "worker_parked", "w1");
    assert_eq!(parked(&conn, None).as_deref(), Some("w1"), "the epoch is the latest park against the latest unpark");
}

#[test]
fn a_retirement_after_the_park_ends_the_epoch_for_good_even_once_it_is_lifted() {
    let conn = db();
    worker(&conn, "w1", &[]);
    event(&conn, "worker_parked", "w1");
    event(&conn, "worker_retired", "w1");
    assert_eq!(parked(&conn, None), None);
    event(&conn, "worker_retirement_lifted", "w1");
    assert_eq!(parked(&conn, None), None, "a stop after the park wins and stays winning");
    event(&conn, "worker_parked", "w1");
    assert_eq!(parked(&conn, None).as_deref(), Some("w1"), "a fresh park after the retirement starts a new epoch");
}

#[test]
fn a_recycled_worker_is_never_parked_again() {
    let conn = db();
    worker(&conn, "w1", &[]);
    event(&conn, "worker_parked", "w1");
    worker(&conn, "w2", &[("recycled_from", "w1")]);
    assert_eq!(parked(&conn, None), None);
}

#[test]
fn only_a_resumable_unarchived_exited_worker_of_this_task_counts() {
    let conn = db();
    for (id, set) in [
        ("live", vec![("process_state", "live")]),
        ("archived", vec![("archived_at", "2026-01-01T00:00:00.000Z")]),
        ("dead", vec![("resumability", "dead")]),
        ("manager", vec![("role", "manager")]),
        ("other-task", vec![("task_id", "t2")]),
    ] {
        worker(&conn, id, &set);
        event(&conn, "worker_parked", id);
    }
    assert_eq!(parked(&conn, None), None);
}

#[test]
fn the_excluded_session_is_skipped_and_the_next_parked_one_is_named() {
    let conn = db();
    worker(&conn, "w1", &[("created_at", "2026-01-01T00:00:00.000Z")]);
    worker(&conn, "w2", &[("created_at", "2026-01-02T00:00:00.000Z")]);
    event(&conn, "worker_parked", "w1");
    event(&conn, "worker_parked", "w2");
    assert_eq!(parked(&conn, None).as_deref(), Some("w1"), "the oldest holds it");
    assert_eq!(parked(&conn, Some("w1")).as_deref(), Some("w2"));
    assert_eq!(parked(&conn, Some("w2")).as_deref(), Some("w1"));
}

fn is_parked(conn: &Connection, id: &str) -> bool {
    is_worker_parked(conn, id).unwrap()
}

#[test]
fn a_worker_is_parked_by_its_latest_park_whatever_its_state_or_task() {
    let conn = db();
    worker(&conn, "w1", &[("process_state", "live"), ("task_id", "t2")]);
    assert!(!is_parked(&conn, "w1"), "never parked");
    event(&conn, "worker_parked", "w1");
    assert!(is_parked(&conn, "w1"), "a worker caught mid-park is still live in the row");
    assert!(!is_parked(&conn, "nobody"), "an id with no events");
}

#[test]
fn an_unpark_or_a_retirement_after_the_park_ends_it_and_a_fresh_park_starts_it_again() {
    let conn = db();
    worker(&conn, "w1", &[]);
    event(&conn, "worker_parked", "w1");
    event(&conn, "worker_unparked", "w1");
    assert!(!is_parked(&conn, "w1"));
    event(&conn, "worker_parked", "w1");
    event(&conn, "worker_retired", "w1");
    event(&conn, "worker_retirement_lifted", "w1");
    assert!(!is_parked(&conn, "w1"), "a retirement ends the epoch for good");
    event(&conn, "worker_parked", "w1");
    assert!(is_parked(&conn, "w1"));
}

#[test]
fn a_worker_with_a_recycle_successor_is_never_parked() {
    let conn = db();
    worker(&conn, "w1", &[]);
    event(&conn, "worker_parked", "w1");
    worker(&conn, "w2", &[("recycled_from", "w1")]);
    assert!(!is_parked(&conn, "w1"));
}

#[tokio::test]
async fn the_store_method_reads_the_same_answer() {
    let (store, _home) = crate::testing::booted("parked").await;
    store
        .call(|conn| {
            conn.execute_batch("PRAGMA foreign_keys = OFF")?;
            worker(conn, "w1", &[]);
            event(conn, "worker_parked", "w1");
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(store.parked_session_for_task(TASK.into(), None).await.unwrap().as_deref(), Some("w1"));
    assert_eq!(store.parked_session_for_task(TASK.into(), Some("w1".into())).await.unwrap(), None);
    assert!(store.session_is_worker_parked("w1".into()).await.unwrap());
    store.close().await;
}

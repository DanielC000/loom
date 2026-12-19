use serde_json::{json, Value};

use super::*;
use crate::event_reads::for_session;
use crate::events::{append, NewEvent};
use crate::testing::{mem, seed_session};

fn put(conn: &Connection, manager: &str, worker: Option<&str>, kind: &str, detail: Value) {
    append(conn, &NewEvent { manager_session_id: manager, worker_session_id: worker, kind, detail, task_id: None }).unwrap();
}

fn retired(conn: &Connection, pred: &str, fresh: &str) {
    put(conn, pred, Some(fresh), RETIRED, json!({ "predecessorId": pred }));
}

fn lineage() -> Connection {
    let conn = mem();
    conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    seed_session(&conn, "pred", &[("role", "manager")]);
    seed_session(&conn, "fresh", &[("role", "manager")]);
    retired(&conn, "pred", "fresh");
    conn
}

fn pairs(conn: &Connection) -> Vec<(String, String)> {
    list_unfinished(conn, None).unwrap().into_iter().map(|u| (u.predecessor_id, u.fresh_id)).collect()
}

fn owed() -> Vec<(String, String)> {
    vec![("pred".to_owned(), "fresh".to_owned())]
}

#[test]
fn a_retired_successor_without_a_completion_is_unfinished() {
    assert_eq!(pairs(&lineage()), owed());
}

#[test]
fn a_recovered_event_naming_the_successor_finishes_it_and_another_successors_does_not() {
    let conn = lineage();
    put(&conn, "pred", None, RECOVERED, json!({ "deadSuccessorId": "other" }));
    assert_eq!(pairs(&conn), owed(), "a recovery of another successor leaves this one owed");
    put(&conn, "pred", None, RECOVERED, json!({ "deadSuccessorId": "fresh" }));
    assert!(pairs(&conn).is_empty());
}

#[test]
fn a_stranded_or_consolidated_completion_finishes_it_too() {
    for kind in [STRANDED, CONSOLIDATED] {
        let conn = lineage();
        put(&conn, "pred", None, kind, json!({ "deadSuccessorId": "fresh" }));
        assert!(pairs(&conn).is_empty(), "{kind}");
    }
}

#[test]
fn a_resolved_lineage_is_not_owed() {
    let conn = lineage();
    put(&conn, "fresh", Some("pred"), RESOLVED, json!({ "successorId": "fresh", "gen": 2 }));
    assert!(pairs(&conn).is_empty());
}

#[test]
fn a_pair_a_boot_marker_names_is_left_to_that_boot_reconcile() {
    for column in ["recycle_settle_pending_for", "halted_recycle_pending_for"] {
        let conn = lineage();
        conn.execute(&format!("UPDATE sessions SET {column} = 'fresh' WHERE id = 'pred'"), []).unwrap();
        assert!(pairs(&conn).is_empty(), "{column}");
        conn.execute(&format!("UPDATE sessions SET {column} = 'another' WHERE id = 'pred'"), []).unwrap();
        assert_eq!(pairs(&conn), owed(), "a marker naming another successor does not own this pair ({column})");
    }
}

#[test]
fn a_predecessor_with_no_row_is_not_listed() {
    let conn = lineage();
    conn.execute("DELETE FROM sessions WHERE id = 'pred'", []).unwrap();
    assert!(pairs(&conn).is_empty());
}

/// SQL-only exclusions (the Rust `finished_for` reads one predecessor's events and cannot see them): a missing predecessor, a pending marker, and a later
/// recycle's successor. The pair's own linked successor is not a later one.
#[test]
fn a_pair_a_later_recycle_superseded_is_not_listed_but_its_own_linked_successor_does_not_supersede_it() {
    let conn = lineage();
    // PLANTED: every retirement cuts the successor's link first, so a re-linked retired successor is a state no writer produces; it pins that the
    // exclusion in the SQL (`n.id != r.worker_session_id`) is defensive and a re-linked own successor never supersedes its own pair.
    conn.execute("UPDATE sessions SET recycled_from = 'pred' WHERE id = 'fresh'", []).unwrap();
    assert_eq!(pairs(&conn), owed(), "the pair's own successor, still linked, is not a later recycle");
    seed_session(&conn, "later", &[("role", "manager"), ("recycled_from", "pred")]);
    assert!(pairs(&conn).is_empty(), "a successor other than the pair's own superseded the predecessor");
}

/// Reopening is intended: the superseding successor losing its link hands the fleet back to the predecessor, so the pair it had set aside is owed again.
#[test]
fn a_pair_is_listed_again_once_the_successor_that_superseded_it_loses_its_link() {
    let conn = lineage();
    seed_session(&conn, "later", &[("role", "manager"), ("recycled_from", "pred")]);
    assert!(pairs(&conn).is_empty(), "PLANTED: a later successor is linked");
    conn.execute("UPDATE sessions SET recycled_from = NULL WHERE id = 'later'", []).unwrap();
    assert_eq!(pairs(&conn), owed(), "the later successor's link was cut: the pair is owed again");
}

/// The same reopening through a reclaim: the later successor's own retirement is a LATER event of the log, and it never sets the earlier pair aside for good.
#[test]
fn a_pair_is_listed_again_when_the_successor_that_superseded_it_was_retired_after_it() {
    let conn = lineage();
    seed_session(&conn, "later", &[("role", "manager"), ("recycled_from", "pred")]);
    assert!(pairs(&conn).is_empty(), "PLANTED: a later successor is linked");
    conn.execute("UPDATE sessions SET recycled_from = NULL WHERE id = 'later'", []).unwrap();
    retired(&conn, "pred", "later");
    assert!(
        pairs(&conn).contains(&("pred".to_owned(), "fresh".to_owned())),
        "the retirement of the later successor reopens the first pair: {:?}",
        pairs(&conn)
    );
}

/// Owed pairs come in the log's order, not the clock's: a retirement stamped later by a clock that stepped forward is still listed in the order it was filed.
#[test]
fn owed_pairs_are_listed_in_the_order_they_were_retired_whatever_their_stamps() {
    let conn = lineage();
    retired(&conn, "pred", "fresh2");
    // PLANTED: the first retirement carries a stamp later than the second's.
    conn.execute("UPDATE orchestration_events SET ts = '2999-01-01T00:00:00.000Z' WHERE worker_session_id = 'fresh'", []).unwrap();
    let order: Vec<String> = pairs(&conn).into_iter().map(|(_, fresh)| fresh).collect();
    assert_eq!(order, ["fresh", "fresh2"]);
}

#[test]
fn the_read_can_be_scoped_to_one_predecessor() {
    let conn = lineage();
    seed_session(&conn, "pred2", &[("role", "manager")]);
    retired(&conn, "pred2", "fresh2");
    assert_eq!(pairs(&conn).len(), 2);
    let scoped = list_unfinished(&conn, Some("pred2")).unwrap();
    assert_eq!(scoped, vec![Unfinished { predecessor_id: "pred2".into(), fresh_id: "fresh2".into() }]);
    assert!(list_unfinished(&conn, Some("nobody")).unwrap().is_empty());
}

#[test]
fn the_rust_predicate_and_the_sql_agree_on_every_completion() {
    let cases: [(&str, Option<&str>, &str, Value); 5] = [
        ("pred", None, RECOVERED, json!({ "deadSuccessorId": "fresh" })),
        ("pred", None, STRANDED, json!({ "deadSuccessorId": "fresh" })),
        ("pred", None, CONSOLIDATED, json!({ "deadSuccessorId": "fresh" })),
        ("fresh", Some("pred"), RESOLVED, json!({ "successorId": "fresh" })),
        ("pred", None, RECOVERED, json!({ "deadSuccessorId": "other" })),
    ];
    for (manager, worker, kind, detail) in cases {
        let conn = lineage();
        put(&conn, manager, worker, kind, detail);
        let events = for_session(&conn, "pred").unwrap();
        assert_eq!(finished_for(&events, "fresh"), pairs(&conn).is_empty(), "{kind} {manager}");
    }
}

#[test]
fn the_anti_join_probes_the_indexes() {
    let conn = lineage();
    let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {UNFINISHED}")).unwrap();
    let plan: Vec<String> = stmt.query_map(unfinished_params(None), |r| r.get::<_, String>(3)).unwrap().map(Result::unwrap).collect();
    // The one accepted pass is over `sessions` for a later successor (no index on `recycled_from`), once per retirement row, never over the log.
    let full_scans: Vec<&String> = plan.iter().filter(|step| step.starts_with("SCAN") && step.as_str() != "SCAN n").collect();
    assert!(plan.iter().any(|step| step.contains("idx_orch_events_kind")), "the outer set is the RETIRED rows: {plan:?}");
    assert!(full_scans.is_empty(), "no pass over the whole log: {plan:?}");
}

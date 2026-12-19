use serde_json::{json, Value};

use super::*;
use crate::events::{append, NewEvent};
use crate::testing::{mem, seed_session};

fn db() -> Connection {
    let conn = mem();
    conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    conn
}

/// `pred` and its successor `fresh` at generation 2.
fn lineage(conn: &Connection) {
    seed_session(conn, "pred", &[("role", "manager"), ("gen", "1")]);
    seed_session(conn, "fresh", &[("role", "manager"), ("gen", "2"), ("recycled_from", "pred")]);
}

fn event(conn: &Connection, kind: &str, manager: &str, detail: Value) {
    append(conn, &NewEvent { manager_session_id: manager, kind, worker_session_id: Some("pred"), detail, ..NewEvent::default() }).unwrap();
}

fn halted(conn: &Connection) -> Option<String> {
    halted_successor(conn, "pred").unwrap().map(|s| s.id)
}

#[test]
fn a_session_with_no_successor_is_neither_halted_nor_superseded() {
    let conn = db();
    seed_session(&conn, "pred", &[("role", "manager")]);
    assert_eq!((halted(&conn), superseded_by_recycle(&conn, "pred").unwrap()), (None, false));
}

#[test]
fn an_ordinary_recycle_is_superseded_and_never_halted() {
    let conn = db();
    lineage(&conn);
    assert_eq!((halted(&conn), superseded_by_recycle(&conn, "pred").unwrap()), (None, true));
}

#[test]
fn the_successor_the_latest_halt_names_at_its_generation_is_the_halted_one_and_not_superseded() {
    let conn = db();
    lineage(&conn);
    event(&conn, "recycle_ownership_transfer_failed", "fresh", json!({ "gen": 2 }));
    assert_eq!((halted(&conn).as_deref(), superseded_by_recycle(&conn, "pred").unwrap()), (Some("fresh"), false));
}

#[test]
fn a_halt_naming_another_session_or_another_generation_leaves_the_lineage_superseded() {
    let conn = db();
    lineage(&conn);
    event(&conn, "recycle_ownership_transfer_failed", "elsewhere", json!({ "gen": 2 }));
    assert_eq!((halted(&conn), superseded_by_recycle(&conn, "pred").unwrap()), (None, true), "another session");
    event(&conn, "recycle_ownership_transfer_failed", "fresh", json!({ "gen": 3 }));
    assert_eq!(halted(&conn), None, "another generation");
}

#[test]
fn a_generation_that_is_missing_or_not_a_number_never_matches() {
    let conn = db();
    lineage(&conn);
    event(&conn, "recycle_ownership_transfer_failed", "fresh", json!({}));
    assert_eq!(halted(&conn), None, "missing");
    event(&conn, "recycle_ownership_transfer_failed", "fresh", json!({ "gen": "2" }));
    assert_eq!(halted(&conn), None, "a string");
}

#[test]
fn an_event_naming_the_session_only_as_the_manager_is_not_a_halt_of_its_own_lineage() {
    let conn = db();
    lineage(&conn);
    event(&conn, "recycle_ownership_transfer_failed", "fresh", json!({ "gen": 2 }));
    append(
        &conn,
        &NewEvent {
            manager_session_id: "pred",
            kind: "recycle_ownership_transfer_failed",
            worker_session_id: Some("another-seat"),
            detail: json!({ "gen": 2 }),
            ..NewEvent::default()
        },
    )
    .unwrap();
    assert_eq!(halted(&conn).as_deref(), Some("fresh"), "a later halt filed by this session for another seat is not its latest word");
}

#[test]
fn a_resolved_event_after_the_halt_ends_it_and_a_later_halt_starts_it_again() {
    let conn = db();
    lineage(&conn);
    event(&conn, "recycle_ownership_transfer_failed", "fresh", json!({ "gen": 2 }));
    event(&conn, "recycle_ownership_transfer_resolved", "fresh", json!({}));
    assert_eq!((halted(&conn), superseded_by_recycle(&conn, "pred").unwrap()), (None, true));
    event(&conn, "recycle_ownership_transfer_failed", "fresh", json!({ "gen": 2 }));
    assert_eq!(halted(&conn).as_deref(), Some("fresh"));
}

#[test]
fn the_event_only_half_matches_the_latest_timeout_alert_naming_the_successor_whatever_its_readiness() {
    let at = |kind: &str, detail: Value| OrchestrationEvent {
        id: "e".into(),
        ts: "t".into(),
        manager_session_id: "pred".into(),
        worker_session_id: None,
        task_id: None,
        kind: kind.into(),
        detail: Some(detail),
    };
    let alert = at("recycle_fleet_unresolved", json!({ "deadSuccessorId": "fresh", "reason": "timeout" }));
    assert!(latest_matching_unresolved_settle_event(std::slice::from_ref(&alert), "fresh").is_some());
    assert!(latest_matching_unresolved_settle_event(std::slice::from_ref(&alert), "other").is_none(), "another successor");
    let halted = at("recycle_fleet_unresolved", json!({ "deadSuccessorId": "fresh", "reason": "timeout", "halted": true }));
    assert!(latest_matching_unresolved_settle_event(&[halted], "fresh").is_none(), "a halted alert");
    let resolved = at("recycle_fleet_resolved", json!({}));
    assert!(latest_matching_unresolved_settle_event(&[alert.clone(), resolved], "fresh").is_none(), "a later resolution");
    let other_reason = at("recycle_fleet_unresolved", json!({ "deadSuccessorId": "fresh", "reason": "successor-died" }));
    assert!(latest_matching_unresolved_settle_event(&[other_reason], "fresh").is_none(), "only a timeout alert counts");
    let unrelated_after = at("worker_report", json!({}));
    assert!(latest_matching_unresolved_settle_event(&[alert, unrelated_after], "fresh").is_some(), "a non-fleet event leaves it");
    assert!(latest_matching_unresolved_settle_event(&[], "fresh").is_none());
}

#[test]
fn the_general_alert_match_takes_any_reason_and_halted_alerts_but_only_the_latest_fleet_event_naming_the_successor() {
    let at = |kind: &str, detail: Value| OrchestrationEvent {
        id: "e".into(),
        ts: "t".into(),
        manager_session_id: "pred".into(),
        worker_session_id: None,
        task_id: None,
        kind: kind.into(),
        detail: Some(detail),
    };
    let halted = at("recycle_fleet_unresolved", json!({ "deadSuccessorId": "fresh", "reason": "timeout", "halted": true }));
    let died = at("recycle_fleet_unresolved", json!({ "deadSuccessorId": "fresh", "reason": "successor-died" }));
    assert!(open_unresolved_fleet_alert(std::slice::from_ref(&halted), "fresh").is_some(), "a halted alert");
    assert!(open_unresolved_fleet_alert(std::slice::from_ref(&died), "fresh").is_some(), "a non-timeout alert");
    assert!(open_unresolved_fleet_alert(std::slice::from_ref(&died), "other").is_none(), "another successor");
    let resolved = at("recycle_fleet_resolved", json!({}));
    assert!(open_unresolved_fleet_alert(&[halted, resolved], "fresh").is_none(), "a later resolution");
    assert!(open_unresolved_fleet_alert(&[], "fresh").is_none());
}

/// The died alert of one successor stands until an event naming THAT successor closes it: another pair's later alert never hides it, and a closing event of
/// another pair never closes it.
#[test]
fn a_successor_died_alert_is_keyed_on_its_own_successor_not_on_the_latest_fleet_event() {
    let conn = db();
    lineage(&conn);
    let died = |fresh: &str| json!({ "deadSuccessorId": fresh, "oldStillLive": false, "reason": "successor-died" });
    let open = |conn: &Connection, fresh: &str| open_successor_died_alert(&for_session(conn, "pred").unwrap(), fresh).is_some();
    event(&conn, "recycle_fleet_unresolved", "pred", died("first"));
    event(&conn, "recycle_fleet_unresolved", "pred", died("second"));
    assert!(open(&conn, "first") && open(&conn, "second"), "the later alert of the second pair does not hide the first's");
    event(&conn, "recycle_fleet_unresolved", "pred", json!({ "deadSuccessorId": "first", "reason": "timeout" }));
    assert!(open(&conn, "first"), "a timeout alert neither opens nor closes the died alert");
    event(&conn, "recycle_fleet_recovered", "pred", json!({ "deadSuccessorId": "second" }));
    assert!(open(&conn, "first") && !open(&conn, "second"), "a recovery of the second pair closes only its alert");
    event(&conn, "recycle_fleet_resolved", "pred", json!({ "successorId": "first" }));
    assert!(!open(&conn, "first"), "a resolution naming the successor closes it");
    event(&conn, "recycle_fleet_unresolved", "pred", died("first"));
    assert!(open(&conn, "first"), "an alert after the closing event stands again");
}

fn unresolved(conn: &Connection) -> Option<String> {
    unresolved_settle_successor(conn, "pred").unwrap().map(|s| s.id)
}

#[test]
fn an_unresolved_timeout_alert_names_the_successor_until_the_latest_fleet_event_or_its_readiness_says_otherwise() {
    let conn = db();
    lineage(&conn);
    assert_eq!(unresolved(&conn), None, "no alert");
    let alert = json!({ "deadSuccessorId": "fresh", "oldStillLive": true, "reason": "timeout", "halted": false });
    event(&conn, "recycle_fleet_unresolved", "pred", alert.clone());
    assert_eq!(unresolved(&conn).as_deref(), Some("fresh"));
    event(&conn, "recycle_fleet_resolved", "pred", json!({ "successorId": "fresh" }));
    assert_eq!(unresolved(&conn), None, "the latest fleet event is a resolution");
    event(&conn, "recycle_fleet_unresolved", "pred", json!({ "deadSuccessorId": "fresh", "reason": "timeout", "halted": true }));
    assert_eq!(unresolved(&conn), None, "a halted alert is the halted watch's own");
    event(&conn, "recycle_fleet_unresolved", "pred", json!({ "deadSuccessorId": "other", "reason": "timeout", "halted": false }));
    assert_eq!(unresolved(&conn), None, "an alert naming another successor");
    event(&conn, "recycle_fleet_unresolved", "pred", json!({ "deadSuccessorId": "fresh", "reason": "successor-died" }));
    assert_eq!(unresolved(&conn), None, "only a timeout alert counts");
    event(&conn, "recycle_fleet_unresolved", "pred", alert);
    assert_eq!(unresolved(&conn).as_deref(), Some("fresh"));
    conn.execute("UPDATE sessions SET reached_ready_at = 't' WHERE id = 'fresh'", []).unwrap();
    assert_eq!(unresolved(&conn), None, "a ready successor is not unresolved whatever the log says");
}

fn log(kind: &str, manager: &str, worker: &str) -> OrchestrationEvent {
    OrchestrationEvent {
        id: "e".to_owned(),
        ts: "2026-01-01T00:00:00.000Z".to_owned(),
        manager_session_id: manager.to_owned(),
        worker_session_id: Some(worker.to_owned()),
        task_id: None,
        kind: kind.to_owned(),
        detail: None,
    }
}

fn retired(successor: &str) -> OrchestrationEvent {
    log("recycle_successor_retired", "pred", successor)
}

fn halt(successor: &str, predecessor: &str) -> OrchestrationEvent {
    log("recycle_ownership_transfer_failed", successor, predecessor)
}

#[test]
fn the_replacement_of_a_pair_is_the_latest_successor_named_after_its_retirement_by_either_route() {
    assert_eq!(replacement_of(&[retired("f"), retired("g")], "pred", "f"), Some("g"), "a reclaim's retirement");
    // The halted reconcile cut g's link and no retirement of g was filed: only g's halt names it.
    assert_eq!(replacement_of(&[retired("f"), halt("g", "pred")], "pred", "f"), Some("g"), "the halt alone");
}

/// Two reopenings: the pair was owed again after g1 lost its link and again after g2 did, and the nudge names the latest (g2), not the first.
#[test]
fn the_replacement_of_a_pair_reopened_twice_is_the_latest_successor() {
    assert_eq!(replacement_of(&[retired("f"), retired("g1"), halt("g2", "pred")], "pred", "f"), Some("g2"));
    assert_eq!(replacement_of(&[retired("f"), halt("g1", "pred"), retired("g2")], "pred", "f"), Some("g2"));
}

#[test]
fn a_halt_of_the_pair_itself_or_of_another_predecessor_or_one_before_its_retirement_names_no_replacement() {
    assert_eq!(replacement_of(&[halt("g", "pred"), retired("f")], "pred", "f"), None, "before the retirement");
    assert_eq!(replacement_of(&[retired("f"), halt("f", "pred")], "pred", "f"), None, "the pair's own halt");
    assert_eq!(replacement_of(&[retired("f"), halt("g", "elsewhere")], "pred", "f"), None, "another predecessor's halt");
    assert_eq!(replacement_of(&[retired("g")], "pred", "f"), None, "no retirement of the pair");
    assert_eq!(
        replacement_of(&[retired("f"), log("recycle_successor_retired", "elsewhere", "g")], "pred", "f"),
        None,
        "another predecessor's retirement"
    );
}

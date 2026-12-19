use serde_json::{json, Value};

use super::*;
use crate::testing::{booted, count, released_together, seed_session, session_column};

fn put(conn: &Connection, manager: &str, worker: Option<&str>, kind: &str, detail: Value) {
    append(conn, &NewEvent { manager_session_id: manager, worker_session_id: worker, kind, detail, task_id: None }).unwrap();
}

/// A halted lineage: `pred` and its linked successor `fresh` (generation 2) with the halt event the lineage reads.
fn halted_lineage(conn: &Connection) {
    conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    seed_session(conn, "pred", &[("role", "manager"), ("gen", "1")]);
    seed_session(conn, "fresh", &[("role", "manager"), ("gen", "2"), ("recycled_from", "pred")]);
    put(conn, "fresh", Some("pred"), "recycle_ownership_transfer_failed", json!({ "gen": 2, "failedSteps": ["wakes"] }));
}

fn resolved_event() -> EventInput {
    EventInput {
        manager_session_id: "fresh".into(),
        worker_session_id: Some("pred".into()),
        kind: RESOLVED.into(),
        detail: json!({ "successorId": "fresh", "gen": 2 }),
        task_id: None,
    }
}

fn kinds(conn: &Connection, kind: &str) -> i64 {
    count(conn, &format!("SELECT count(*) FROM orchestration_events WHERE kind = '{kind}'"))
}

async fn booted_lineage(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            halted_lineage(c);
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

#[test]
fn a_finished_hand_back_is_read_only_for_the_successor_it_names() {
    let conn = crate::testing::mem();
    put(&conn, "pred", None, RECOVERED, json!({ "deadSuccessorId": "other", "oldStillLive": true }));
    let events = for_session(&conn, "pred").unwrap();
    assert!(recovered_for(&events, "other"));
    assert!(!recovered_for(&events, "fresh"), "another successor's recovery is not this one's");
    assert!(!recovered_for(&[], "fresh"));
}

#[test]
fn the_resolved_marker_is_filed_only_for_the_halted_successor_and_only_once() {
    let conn = crate::testing::mem();
    halted_lineage(&conn);
    assert!(!file_resolved_if_halted(&conn, "pred", "other", &resolved_event()).unwrap(), "a different successor is not the halted one");
    assert_eq!(kinds(&conn, RESOLVED), 0);
    assert!(file_resolved_if_halted(&conn, "pred", "fresh", &resolved_event()).unwrap());
    assert!(
        !file_resolved_if_halted(&conn, "pred", "fresh", &resolved_event()).unwrap(),
        "the marker settles the halt: a second filing is refused"
    );
    assert_eq!(kinds(&conn, RESOLVED), 1);
}

#[test]
fn a_reclaim_cuts_the_link_retires_the_successor_and_files_one_marker() {
    let conn = crate::testing::mem();
    halted_lineage(&conn);
    assert_eq!(claim_reclaim(&conn, "pred", "fresh", "why").unwrap(), Claim::Claimed);
    assert_eq!(session_column(&conn, "fresh", "recycled_from"), None);
    assert_eq!(session_column(&conn, "fresh", "resumability").as_deref(), Some("dead"));
    assert_eq!(session_column(&conn, "fresh", "last_error").as_deref(), Some("why"));
    assert!(session_column(&conn, "fresh", "archived_at").is_some());
    assert_eq!(claim_reclaim(&conn, "pred", "fresh", "again").unwrap(), Claim::AlreadyRetired);
    assert_eq!(kinds(&conn, RETIRED), 1, "a second reclaim files no second marker");
    assert!(!file_resolved_if_halted(&conn, "pred", "fresh", &resolved_event()).unwrap(), "the link is cut: nothing is left to resolve");
}

/// The crash window of decision b9cb561b: the settle marker leaves in the transaction that retires the successor, never before or after it. A retirement
/// that cannot commit leaves the marker (the boot's settle reconcile owns the pair); a retirement that commits leaves the RETIRED key and no marker.
#[test]
fn the_settle_marker_leaves_in_the_transaction_that_retires_the_successor() {
    let marker = |conn: &Connection| session_column(conn, "pred", "recycle_settle_pending_for");
    let conn = crate::testing::mem();
    halted_lineage(&conn);
    conn.execute("UPDATE sessions SET recycle_settle_pending_for = 'fresh' WHERE id = 'pred'", []).unwrap();
    conn.execute_batch("CREATE TRIGGER no_retire BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_successor_retired' BEGIN SELECT RAISE(ABORT, 'forced'); END;")
        .unwrap();
    assert!(claim_reclaim(&conn, "pred", "fresh", "why").is_err());
    assert_eq!(marker(&conn).as_deref(), Some("fresh"), "the retirement did not commit, so the marker stays");
    assert_eq!(session_column(&conn, "fresh", "recycled_from").as_deref(), Some("pred"), "and nothing else moved");
    conn.execute_batch("DROP TRIGGER no_retire").unwrap();
    assert_eq!(claim_reclaim(&conn, "pred", "fresh", "why").unwrap(), Claim::Claimed);
    assert_eq!((marker(&conn), kinds(&conn, RETIRED)), (None, 1), "the retirement and the marker's clear commit together");
}

/// No successor row means no retirement and no retired key, so the marker that names the pair stays: the boot's settle reconcile keeps the lineage.
#[test]
fn a_claim_for_a_successor_with_no_row_retires_nothing_and_keeps_the_marker() {
    let conn = crate::testing::mem();
    halted_lineage(&conn);
    conn.execute("UPDATE sessions SET recycle_settle_pending_for = 'ghost' WHERE id = 'pred'", []).unwrap();
    assert_eq!(claim_reclaim(&conn, "pred", "ghost", "why").unwrap(), Claim::Claimed);
    assert_eq!(
        session_column(&conn, "pred", "recycle_settle_pending_for").as_deref(),
        Some("ghost"),
        "nothing was retired, so nothing is owned elsewhere"
    );
    assert_eq!(kinds(&conn, RETIRED), 0);
}

#[test]
fn a_claim_clears_only_the_marker_naming_its_own_successor() {
    let conn = crate::testing::mem();
    halted_lineage(&conn);
    conn.execute("UPDATE sessions SET recycle_settle_pending_for = 'another' WHERE id = 'pred'", []).unwrap();
    assert_eq!(claim_reclaim(&conn, "pred", "fresh", "why").unwrap(), Claim::Claimed);
    assert_eq!(session_column(&conn, "pred", "recycle_settle_pending_for").as_deref(), Some("another"));
}

#[test]
fn a_resolved_lineage_is_never_reclaimed() {
    let conn = crate::testing::mem();
    halted_lineage(&conn);
    assert!(file_resolved_if_halted(&conn, "pred", "fresh", &resolved_event()).unwrap());
    assert_eq!(claim_reclaim(&conn, "pred", "fresh", "why").unwrap(), Claim::Resolved);
    assert_eq!(
        (session_column(&conn, "fresh", "recycled_from").as_deref(), session_column(&conn, "fresh", "archived_at")),
        (Some("pred"), None)
    );
    assert_eq!(kinds(&conn, RETIRED), 0);
}

#[test]
fn the_settled_read_names_the_way_a_lineage_settled_and_writes_nothing() {
    let conn = crate::testing::mem();
    halted_lineage(&conn);
    assert_eq!(settled_state(&conn, "pred", "fresh").unwrap(), None, "an open halt is not settled");
    put(&conn, "pred", Some("fresh"), RETIRED, json!({ "predecessorId": "pred" }));
    assert_eq!(settled_state(&conn, "pred", "fresh").unwrap(), Some(Claim::AlreadyRetired));
    put(&conn, "fresh", Some("pred"), RESOLVED, json!({ "successorId": "fresh", "gen": 2 }));
    assert_eq!(settled_state(&conn, "pred", "fresh").unwrap(), Some(Claim::Resolved), "a resolved marker is read first");
    assert_eq!(kinds(&conn, RETIRED), 1, "reading wrote no marker");
}

#[test]
fn a_resolved_marker_for_another_successor_does_not_stop_a_reclaim() {
    let conn = crate::testing::mem();
    halted_lineage(&conn);
    put(&conn, "older", Some("pred"), RESOLVED, json!({ "successorId": "older", "gen": 1 }));
    assert_eq!(claim_reclaim(&conn, "pred", "fresh", "why").unwrap(), Claim::Claimed);
}

/// The settlement race, as TS cannot have it: the reattempt's resolve and the watch's reclaim released together. Exactly one wins, and the row says so.
#[tokio::test]
async fn a_reattempt_and_a_watch_released_together_settle_the_lineage_exactly_one_way() {
    for _ in 0..8 {
        let (store, _home) = booted_lineage("settle-race").await;
        let results = released_together(2, |i, barrier| {
            let store = store.clone();
            async move {
                barrier.wait().await;
                if i == 0 {
                    (store.recycle_file_resolved_if_halted("pred".into(), "fresh".into(), resolved_event()).await.unwrap(), None)
                } else {
                    (false, Some(store.recycle_claim_reclaim("pred".into(), "fresh".into(), "why".into()).await.unwrap()))
                }
            }
        })
        .await;
        let resolved = results[0].0;
        let claimed = results[1].1 == Some(Claim::Claimed);
        assert!(resolved != claimed, "exactly one path settles the lineage: resolved={resolved} claimed={claimed}");
        let (link, retired, markers) =
            store.call(|c| Ok((session_column(c, "fresh", "recycled_from"), kinds(c, RETIRED), kinds(c, RESOLVED)))).await.unwrap();
        assert_eq!((link.is_some(), retired, markers), (resolved, i64::from(claimed), i64::from(resolved)));
    }
}

/// The control: the same two paths with the guard read in one job and the write in another (the TS shape under a job queue) BOTH win.
#[tokio::test]
async fn the_guard_split_from_its_write_lets_both_paths_settle_the_same_lineage() {
    let (store, _home) = booted_lineage("settle-split").await;
    let results = released_together(2, |i, barrier| {
        let store = store.clone();
        async move {
            let still_halted = store.session_halted_successor("pred".into()).await.unwrap().is_some();
            barrier.wait().await;
            if !still_halted {
                return false;
            }
            if i == 0 {
                store.event_append(resolved_event()).await.unwrap();
            } else {
                store
                    .call(|c| {
                        c.execute("UPDATE sessions SET recycled_from = NULL WHERE id = 'fresh'", [])?;
                        Ok(())
                    })
                    .await
                    .unwrap();
            }
            true
        }
    })
    .await;
    assert_eq!(results, [true, true], "both read 'halted' before either wrote: the split guard cannot exclude them");
}

#[test]
fn an_alert_resolution_is_filed_only_while_an_alert_of_any_reason_is_open() {
    let conn = crate::testing::mem();
    halted_lineage(&conn);
    let resolved = || EventInput { kind: "recycle_fleet_resolved".into(), detail: json!({ "successorId": "fresh" }), ..resolved_event() };
    assert_eq!(file_if_alert_open(&conn, "pred", "fresh", &resolved()).unwrap(), None);
    put(&conn, "pred", None, "recycle_fleet_unresolved", json!({ "deadSuccessorId": "fresh", "reason": "timeout", "halted": true }));
    assert!(file_if_alert_open(&conn, "pred", "fresh", &resolved()).unwrap().is_some(), "a halted alert is closed too (decision db4b778c)");
    assert_eq!(file_if_alert_open(&conn, "pred", "fresh", &resolved()).unwrap(), None, "the resolution closed it");
    assert_eq!(kinds(&conn, "recycle_fleet_resolved"), 1);
}

#[test]
fn a_blocked_note_is_deduped_per_channel_and_the_dead_one_stamps_the_banner() {
    let conn = crate::testing::mem();
    halted_lineage(&conn);
    conn.execute("UPDATE sessions SET archived_at = '2026-01-01T00:00:00.000Z' WHERE id = 'pred'", []).unwrap();
    let live = note_blocked(&conn, "pred", "fresh", 2, &Channel::Live("nudge")).unwrap();
    assert_eq!((live, kinds(&conn, "session_message_queued")), (Blocked { banner_confirmed: false, filed: true }, 1));
    assert_eq!(
        note_blocked(&conn, "pred", "fresh", 2, &Channel::Live("nudge")).unwrap(),
        Blocked { banner_confirmed: false, filed: false }
    );
    assert_eq!(session_column(&conn, "pred", "last_error"), None, "the live channel stamps no banner");
    let dead = note_blocked(&conn, "pred", "fresh", 2, &Channel::Dead("banner")).unwrap();
    assert_eq!(dead, Blocked { banner_confirmed: true, filed: true }, "the live note did not suppress the dead channel");
    assert_eq!(
        (session_column(&conn, "pred", "last_error").as_deref(), session_column(&conn, "pred", "archived_at")),
        (Some("banner"), None)
    );
    assert_eq!(
        note_blocked(&conn, "pred", "fresh", 2, &Channel::Dead("banner")).unwrap(),
        Blocked { banner_confirmed: true, filed: false }
    );
    assert_eq!(kinds(&conn, BLOCKED), 2);
    assert!(
        note_blocked(&conn, "pred", "other", 2, &Channel::Live("nudge")).unwrap().filed,
        "another blocked successor is its own episode"
    );
}

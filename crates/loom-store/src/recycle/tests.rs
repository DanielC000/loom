use serde_json::json;

use super::*;
use crate::testing::{booted, count, insert_row, mem, released_together, sample_session, seed_session, session_column};

fn child(conn: &Connection, id: &str, parent: &str, state: &str) {
    seed_session(conn, id, &[("parent_session_id", parent), ("process_state", state)]);
}

fn parent_of(conn: &Connection, id: &str) -> Option<String> {
    session_column(conn, id, "parent_session_id")
}

fn sorted(mut ids: Vec<String>) -> Vec<String> {
    ids.sort();
    ids
}

/// A trigger that fails any write of `column` matching `when`, to fail a transaction at its last statement.
fn fail_writes(conn: &Connection, column: &str, when: &str) {
    conn.execute_batch(&format!(
        "CREATE TRIGGER forced_{column} BEFORE UPDATE OF {column} ON sessions WHEN {when} BEGIN SELECT RAISE(ABORT, 'forced'); END"
    ))
    .unwrap();
}

/// A row of `table` owned by `owner` through `column`, with the foreign keys its table requires.
fn insert_owned(conn: &Connection, table: &str, id: &str, column: &str, owner: &str) {
    let mut set = vec![("id", id), (column, owner)];
    match table {
        "questions" => set.push(("project_id", "p")),
        "webhook_endpoints" => set.push(("path", id)),
        "poll_jobs" => {
            if count(conn, "SELECT count(*) FROM connections WHERE id = 'c'") == 0 {
                insert_row(conn, "connections", &[("id", "c")]);
            }
            set.push(("connection_id", "c"));
        }
        _ => {}
    }
    insert_row(conn, table, &set);
}

fn successor(id: &str, predecessor: &str) -> Session {
    Session { recycled_from: Some(predecessor.into()), ..sample_session(id) }
}

#[test]
fn the_live_reparent_moves_only_live_children_and_the_boot_one_moves_every_state() {
    let conn = mem();
    for id in ["old", "new", "other"] {
        seed_session(&conn, id, &[]);
    }
    child(&conn, "live", "old", "live");
    child(&conn, "gone", "old", "exited");
    child(&conn, "elsewhere", "other", "live");
    assert_eq!(reparent_live_workers(&conn, "old", "new").unwrap(), ["live"]);
    assert_eq!(parent_of(&conn, "live").as_deref(), Some("new"));
    assert_eq!(parent_of(&conn, "gone").as_deref(), Some("old"));
    assert_eq!(parent_of(&conn, "elsewhere").as_deref(), Some("other"));
    assert!(reparent_live_workers(&conn, "old", "new").unwrap().is_empty());
    assert_eq!(reparent_all_children(&conn, "old", "new").unwrap(), ["gone"]);
    assert_eq!(parent_of(&conn, "gone").as_deref(), Some("new"));
}

#[test]
fn a_single_worker_is_relinked_whatever_its_state() {
    let conn = mem();
    seed_session(&conn, "m", &[]);
    child(&conn, "w", "stale", "exited");
    assert!(relink_worker_to_manager(&conn, "w", "m").unwrap());
    assert_eq!(parent_of(&conn, "w").as_deref(), Some("m"));
    assert!(!relink_worker_to_manager(&conn, "missing", "m").unwrap());
}

#[test]
fn each_reparent_moves_its_own_table_and_column_and_the_questions_filer_never_moves() {
    type Move = fn(&Connection, &str, &str) -> Result<usize, StoreError>;
    let conn = mem();
    for id in ["old", "new", "other"] {
        seed_session(&conn, id, &[]);
    }
    let cases: [(&str, &str, Move); 5] = [
        ("wakes", "session_id", reparent_wakes),
        ("questions", "session_id", reparent_questions),
        ("event_triggers", "target_session_id", reparent_event_trigger_targets),
        ("poll_jobs", "session_id", reparent_poll_job_targets),
        ("webhook_endpoints", "target_session_id", reparent_webhook_targets),
    ];
    for (table, column, step) in cases {
        for (id, target) in [("a", "old"), ("b", "old"), ("c", "other")] {
            insert_owned(&conn, table, &format!("{table}-{id}"), column, target);
        }
        assert_eq!(step(&conn, "old", "new").unwrap(), 2, "{table}");
        let at = |target: &str| count(&conn, &format!("SELECT count(*) FROM {table} WHERE {column} = '{target}'"));
        assert_eq!((at("new"), at("old"), at("other")), (2, 0, 1), "{table}");
    }
    insert_row(&conn, "questions", &[("id", "filed"), ("session_id", "old"), ("filed_by_session_id", "old"), ("project_id", "p")]);
    reparent_questions(&conn, "old", "new").unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM questions WHERE id = 'filed' AND session_id = 'new' AND filed_by_session_id = 'old'"), 1);
}

#[test]
fn the_successor_is_the_newest_with_rowid_breaking_a_same_millisecond_tie() {
    let conn = mem();
    seed_session(&conn, "pred", &[]);
    assert!(!has_successor(&conn, "pred").unwrap() && get_successor(&conn, "pred").unwrap().is_none());
    let linked = |id: &str, created: &str| seed_session(&conn, id, &[("recycled_from", "pred"), ("created_at", created)]);
    linked("older", "2026-01-01T00:00:00.000Z");
    linked("tie-first", "2026-01-02T00:00:00.000Z");
    linked("tie-second", "2026-01-02T00:00:00.000Z");
    assert!(has_successor(&conn, "pred").unwrap());
    assert_eq!(get_successor(&conn, "pred").unwrap().unwrap().id, "tie-second");
}

#[test]
fn the_successor_and_its_settle_marker_land_together_and_clear_separately() {
    let conn = mem();
    seed_session(&conn, "pred", &[]);
    insert_recycle_successor(&conn, &successor("fresh", "pred"), "pred").unwrap();
    assert_eq!(get_successor(&conn, "pred").unwrap().unwrap().id, "fresh");
    assert_eq!(list_recycle_settle_pending(&conn).unwrap(), [PendingLineage { predecessor_id: "pred".into(), fresh_id: "fresh".into() }]);
    assert!(clear_recycle_settle_pending(&conn, "pred").unwrap());
    assert!(list_recycle_settle_pending(&conn).unwrap().is_empty());
    assert!(!clear_recycle_settle_pending(&conn, "missing").unwrap());
}

#[test]
fn a_marker_write_that_fails_rolls_the_successor_back() {
    let conn = mem();
    seed_session(&conn, "pred", &[]);
    fail_writes(&conn, "recycle_settle_pending_for", "NEW.recycle_settle_pending_for IS NOT NULL");
    assert!(insert_recycle_successor(&conn, &successor("fresh", "pred"), "pred").is_err());
    assert_eq!(count(&conn, "SELECT count(*) FROM sessions WHERE id = 'fresh'"), 0, "no linked successor without its marker");
    assert!(list_recycle_settle_pending(&conn).unwrap().is_empty());
}

fn settle_pending() -> Connection {
    let conn = mem();
    seed_session(&conn, "pred", &[("recycle_settle_pending_for", "fresh")]);
    conn
}

#[test]
fn the_settle_event_and_the_marker_clear_land_together() {
    let conn = settle_pending();
    finish_recycle_settle_pending(&conn, "pred", &finishing_event()).unwrap();
    assert!(list_recycle_settle_pending(&conn).unwrap().is_empty());
    assert_eq!(count(&conn, "SELECT count(*) FROM orchestration_events WHERE kind = 'halted_recycle_completed'"), 1);
}

#[test]
fn a_failed_settle_marker_clear_leaves_no_event() {
    let conn = settle_pending();
    fail_writes(&conn, "recycle_settle_pending_for", "NEW.recycle_settle_pending_for IS NULL");
    assert!(finish_recycle_settle_pending(&conn, "pred", &finishing_event()).is_err());
    assert_eq!(count(&conn, "SELECT count(*) FROM orchestration_events WHERE kind = 'halted_recycle_completed'"), 0);
    assert_eq!(list_recycle_settle_pending(&conn).unwrap().len(), 1, "the marker still owes the completion");
}

fn seed_predecessor(conn: &Connection) -> Result<(), StoreError> {
    seed_session(conn, "pred", &[]);
    Ok(())
}

#[tokio::test]
async fn the_insert_split_from_its_marker_exposes_a_link_with_no_marker_which_the_one_closure_never_does() {
    let observe = |store: &Store| {
        let store = store.clone();
        async move { (store.session_has_successor("pred".into()).await.unwrap(), store.recycle_list_settle_pending().await.unwrap().is_empty()) }
    };
    let (store, _home) = booted("recycle-single").await;
    store.call(seed_predecessor).await.unwrap();
    assert_eq!(observe(&store).await, (false, true));
    store.session_insert_recycle_successor(successor("fresh", "pred"), "pred".into()).await.unwrap();
    assert_eq!(observe(&store).await, (true, false), "one closure: a reader sees the link with its marker");

    let (split, _home) = booted("recycle-split").await;
    split.call(seed_predecessor).await.unwrap();
    split.call(|c| insert_session(c, &successor("fresh", "pred"))).await.unwrap();
    assert_eq!(observe(&split).await, (true, true), "split: between the two calls a reader, or a crash, sees a link with no marker");
}

struct Halted {
    conn: Connection,
}

fn halted() -> Halted {
    let conn = mem();
    seed_session(&conn, "pred", &[]);
    seed_session(&conn, "fresh", &[("recycled_from", "pred"), ("pending_owner_msg_excerpt", "ask"), ("pending_owner_msg_count", "2")]);
    child(&conn, "k1", "fresh", "live");
    child(&conn, "k2", "fresh", "exited");
    for (table, column) in [
        ("wakes", "session_id"),
        ("event_triggers", "target_session_id"),
        ("poll_jobs", "session_id"),
        ("webhook_endpoints", "target_session_id"),
    ] {
        insert_owned(&conn, table, &format!("{table}-1"), column, "fresh");
    }
    insert_row(&conn, "questions", &[("id", "q"), ("session_id", "fresh"), ("filed_by_session_id", "fresh"), ("project_id", "p")]);
    Halted { conn }
}

fn owner(h: &Halted, table: &str, column: &str) -> Option<String> {
    h.conn.query_row(&format!("SELECT {column} FROM {table} LIMIT 1"), [], |r| r.get(0)).unwrap()
}

#[test]
fn a_halted_recycle_moves_everything_back_unlinks_the_successor_and_stamps_its_marker() {
    let h = halted();
    let moved = reparent_halted_recycle_lineage(&h.conn, "fresh", "pred").unwrap();
    assert_eq!((moved.link_cut, moved.owner_message_moved), (true, true));
    assert_eq!((sorted(moved.children), moved.questions_moved), (vec!["k1".to_owned(), "k2".to_owned()], 1));
    assert_eq!(session_column(&h.conn, "fresh", "recycled_from"), None);
    assert_eq!((parent_of(&h.conn, "k1").as_deref(), parent_of(&h.conn, "k2").as_deref()), (Some("pred"), Some("pred")));
    for (table, column) in [
        ("wakes", "session_id"),
        ("event_triggers", "target_session_id"),
        ("poll_jobs", "session_id"),
        ("webhook_endpoints", "target_session_id"),
        ("questions", "session_id"),
    ] {
        assert_eq!(owner(&h, table, column).as_deref(), Some("pred"), "{table}");
    }
    assert_eq!(owner(&h, "questions", "filed_by_session_id").as_deref(), Some("fresh"));
    assert_eq!(session_column(&h.conn, "pred", "pending_owner_msg_excerpt").as_deref(), Some("ask"));
    assert_eq!(session_column(&h.conn, "fresh", "pending_owner_msg_excerpt"), None);
    assert_eq!(list_halted_recycle_pending(&h.conn).unwrap(), [PendingLineage { predecessor_id: "pred".into(), fresh_id: "fresh".into() }]);
    assert!(clear_halted_recycle_pending(&h.conn, "pred").unwrap());
    assert!(list_halted_recycle_pending(&h.conn).unwrap().is_empty());
}

#[test]
fn a_second_halted_reparent_after_a_crash_moves_nothing_and_keeps_the_marker() {
    let h = halted();
    reparent_halted_recycle_lineage(&h.conn, "fresh", "pred").unwrap();
    let again = reparent_halted_recycle_lineage(&h.conn, "fresh", "pred").unwrap();
    assert_eq!((again.children, again.questions_moved, again.link_cut, again.owner_message_moved), (vec![], 0, false, false));
    assert_eq!(session_column(&h.conn, "pred", "halted_recycle_pending_for").as_deref(), Some("fresh"));
}

#[test]
fn the_successor_link_is_cut_only_while_it_still_names_the_predecessor() {
    let h = halted();
    seed_session(&h.conn, "newer", &[]);
    h.conn.execute("UPDATE sessions SET recycled_from = 'newer' WHERE id = 'fresh'", []).unwrap();
    assert!(!reparent_halted_recycle_lineage(&h.conn, "fresh", "pred").unwrap().link_cut);
    assert_eq!(session_column(&h.conn, "fresh", "recycled_from").as_deref(), Some("newer"));
}

#[test]
fn a_failed_marker_write_rolls_the_whole_halted_reparent_back() {
    let h = halted();
    fail_writes(&h.conn, "halted_recycle_pending_for", "NEW.halted_recycle_pending_for IS NOT NULL");
    assert!(reparent_halted_recycle_lineage(&h.conn, "fresh", "pred").is_err());
    assert_eq!(session_column(&h.conn, "fresh", "recycled_from").as_deref(), Some("pred"));
    assert_eq!(parent_of(&h.conn, "k1").as_deref(), Some("fresh"));
    assert_eq!(owner(&h, "questions", "session_id").as_deref(), Some("fresh"));
    assert_eq!(owner(&h, "wakes", "session_id").as_deref(), Some("fresh"));
    assert_eq!(session_column(&h.conn, "fresh", "pending_owner_msg_excerpt").as_deref(), Some("ask"));
    assert_eq!(session_column(&h.conn, "pred", "pending_owner_msg_excerpt"), None);
}

fn finishing_event() -> EventInput {
    EventInput {
        manager_session_id: "mgr".into(),
        kind: "halted_recycle_completed".into(),
        detail: json!({"deadSuccessorId": "fresh"}),
        ..Default::default()
    }
}

#[test]
fn the_completion_event_and_the_marker_clear_land_together() {
    let h = halted();
    reparent_halted_recycle_lineage(&h.conn, "fresh", "pred").unwrap();
    finish_halted_recycle_pending(&h.conn, "pred", &finishing_event()).unwrap();
    assert!(list_halted_recycle_pending(&h.conn).unwrap().is_empty());
    let events = crate::event_reads::for_manager(&h.conn, "mgr").unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].detail, Some(json!({"deadSuccessorId": "fresh"})));
}

#[test]
fn a_failed_marker_clear_leaves_no_completion_event() {
    let h = halted();
    reparent_halted_recycle_lineage(&h.conn, "fresh", "pred").unwrap();
    fail_writes(&h.conn, "halted_recycle_pending_for", "NEW.halted_recycle_pending_for IS NULL");
    assert!(finish_halted_recycle_pending(&h.conn, "pred", &finishing_event()).is_err());
    assert_eq!(count(&h.conn, "SELECT count(*) FROM orchestration_events WHERE kind = 'halted_recycle_completed'"), 0);
    assert_eq!(list_halted_recycle_pending(&h.conn).unwrap().len(), 1, "the marker still owes the completion");
}

#[tokio::test]
async fn the_event_split_from_the_marker_clear_leaves_an_event_with_the_marker_still_set() {
    let (store, _home) = booted("finish-split").await;
    store
        .call(|c| {
            seed_session(c, "pred", &[("halted_recycle_pending_for", "fresh")]);
            fail_writes(c, "halted_recycle_pending_for", "NEW.halted_recycle_pending_for IS NULL");
            Ok(())
        })
        .await
        .unwrap();
    store.call(|c| append(c, &finishing_event().as_new()).map(|_| ())).await.unwrap();
    assert!(store.recycle_clear_halted_pending("pred".into()).await.is_err());
    let events =
        store.call(|c| Ok(count(c, "SELECT count(*) FROM orchestration_events WHERE kind = 'halted_recycle_completed'"))).await.unwrap();
    assert_eq!((events, store.recycle_list_halted_pending().await.unwrap().len()), (1, 1), "the retry would file the event a second time");
    assert!(store.recycle_finish_halted_pending("pred".into(), finishing_event()).await.is_err());
    let events =
        store.call(|c| Ok(count(c, "SELECT count(*) FROM orchestration_events WHERE kind = 'halted_recycle_completed'"))).await.unwrap();
    assert_eq!(events, 1, "the one-closure finish adds none when it fails");
}

const CHILDREN: usize = 5;

async fn manager_with_children(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            seed_session(c, "old", &[]);
            seed_session(c, "new", &[]);
            (0..CHILDREN).for_each(|i| child(c, &format!("k{i}"), "old", "live"));
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

#[tokio::test]
async fn racing_reparents_of_one_manager_report_every_child_to_exactly_one_caller() {
    let (store, _home) = manager_with_children("reparent-race").await;
    let reported = released_together(6, |_, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            store.session_reparent_all_children("old".into(), "new".into()).await.unwrap()
        }
    })
    .await;
    let all: Vec<String> = reported.iter().flatten().cloned().collect();
    assert_eq!(all.len(), CHILDREN, "each child is reported once");
    assert_eq!(sorted(all), (0..CHILDREN).map(|i| format!("k{i}")).collect::<Vec<_>>());
    assert_eq!(reported.iter().filter(|r| !r.is_empty()).count(), 1, "exactly one winner");
}

#[tokio::test]
async fn a_reparent_split_into_a_read_and_an_update_reports_every_child_to_every_caller() {
    let (store, _home) = manager_with_children("reparent-split").await;
    let reported = released_together(6, |_, gate| {
        let store = store.clone();
        async move {
            let ids = store
                .call(|c| query_all(c, "SELECT id FROM sessions WHERE parent_session_id = 'old'", [], |r| r.get::<_, String>(0)))
                .await
                .unwrap();
            gate.wait().await;
            store
                .call(|c| Ok(c.execute("UPDATE sessions SET parent_session_id = 'new' WHERE parent_session_id = 'old'", [])?))
                .await
                .unwrap();
            ids
        }
    })
    .await;
    assert_eq!(reported.iter().map(Vec::len).sum::<usize>(), 6 * CHILDREN, "every racer claimed all of them");
}

#[tokio::test]
async fn a_halted_reparent_never_overwrites_a_link_re_pointed_at_the_same_time() {
    let (store, _home) = booted("halted-race").await;
    store
        .call(|c| {
            seed_session(c, "pred", &[]);
            seed_session(c, "newer", &[]);
            seed_session(c, "fresh", &[("recycled_from", "pred")]);
            Ok(())
        })
        .await
        .unwrap();
    released_together(2, |i, gate| {
        let store = store.clone();
        async move {
            gate.wait().await;
            if i == 0 {
                store.recycle_reparent_halted_lineage("fresh".into(), "pred".into()).await.unwrap();
            } else {
                store.call(|c| Ok(c.execute("UPDATE sessions SET recycled_from = 'newer' WHERE id = 'fresh'", [])?)).await.unwrap();
            }
        }
    })
    .await;
    let link = store.call(|c| Ok(session_column(c, "fresh", "recycled_from"))).await.unwrap();
    assert_eq!(link.as_deref(), Some("newer"), "whichever ran first, the re-pointed link survives");
}

#[tokio::test]
async fn a_halted_reparent_split_into_a_link_read_and_a_cut_clobbers_a_re_pointed_link() {
    let (store, _home) = booted("halted-split").await;
    store
        .call(|c| {
            seed_session(c, "pred", &[]);
            seed_session(c, "newer", &[]);
            seed_session(c, "fresh", &[("recycled_from", "pred")]);
            Ok(())
        })
        .await
        .unwrap();
    let link = store.call(|c| Ok(session_column(c, "fresh", "recycled_from"))).await.unwrap();
    store.call(|c| Ok(c.execute("UPDATE sessions SET recycled_from = 'newer' WHERE id = 'fresh'", [])?)).await.unwrap();
    if link.as_deref() == Some("pred") {
        store.call(|c| Ok(c.execute("UPDATE sessions SET recycled_from = NULL WHERE id = 'fresh'", [])?)).await.unwrap();
    }
    let after = store.call(|c| Ok(session_column(c, "fresh", "recycled_from"))).await.unwrap();
    assert_eq!(after, None, "the re-pointed link is lost to a decision made on a stale read");
}

#[test]
fn only_live_scheduler_spawned_managers_and_live_auditors_are_counted() {
    let conn = mem();
    for (id, role, scheduled, state) in [
        ("m1", "manager", "1", "live"),
        ("m2", "manager", "0", "live"),
        ("m3", "manager", "1", "exited"),
        ("a1", "auditor", "0", "live"),
        ("a2", "workspace-auditor", "0", "live"),
        ("a3", "auditor", "0", "exited"),
        ("w", "worker", "0", "live"),
    ] {
        seed_session(&conn, id, &[("role", role), ("scheduled_spawn", scheduled), ("process_state", state)]);
    }
    assert_eq!((count_live_scheduled_managers(&conn).unwrap(), count_live_auditors(&conn).unwrap()), (1, 2));
}

use super::*;
use crate::testing::{insert_agent_row, insert_project, insert_row, mem, seed_session};

fn ids(rows: Vec<Session>) -> Vec<String> {
    rows.into_iter().map(|s| s.id).collect()
}

#[test]
fn a_session_is_read_by_its_id_whether_or_not_it_is_archived() {
    let conn = mem();
    seed_session(&conn, "live", &[]);
    seed_session(&conn, "gone", &[("archived_at", "t")]);
    assert_eq!(get(&conn, "live").unwrap().map(|s| s.id), Some("live".to_owned()));
    assert_eq!(get(&conn, "gone").unwrap().and_then(|s| s.archived_at), Some("t".to_owned()));
    assert!(get(&conn, "missing").unwrap().is_none());
}

#[test]
fn a_managers_workers_are_its_unarchived_children_in_creation_order() {
    let conn = mem();
    seed_session(&conn, "b", &[("parent_session_id", "m"), ("created_at", "2")]);
    seed_session(&conn, "a", &[("parent_session_id", "m"), ("created_at", "1")]);
    seed_session(&conn, "gone", &[("parent_session_id", "m"), ("archived_at", "t")]);
    seed_session(&conn, "other", &[("parent_session_id", "n")]);
    assert_eq!(ids(workers(&conn, "m").unwrap()), ["a", "b"]);
}

#[test]
fn the_children_include_archived_ones_unlike_the_rail_feed() {
    let conn = mem();
    seed_session(&conn, "b", &[("parent_session_id", "m"), ("created_at", "2")]);
    seed_session(&conn, "gone", &[("parent_session_id", "m"), ("archived_at", "t"), ("created_at", "1")]);
    seed_session(&conn, "other", &[("parent_session_id", "n")]);
    assert_eq!(ids(children(&conn, "m").unwrap()), ["gone", "b"]);
}

#[test]
fn each_live_set_holds_only_its_own_role_and_only_live_rows() {
    let conn = mem();
    for (id, role, state) in [
        ("m1", "manager", "live"),
        ("m-dead", "manager", "exited"),
        ("p1", "platform", "live"),
        ("c1", "assistant", "live"),
        ("w1", "worker", "live"),
    ] {
        seed_session(&conn, id, &[("role", role), ("process_state", state)]);
    }
    assert_eq!(ids(live_of_role(&conn, "manager").unwrap()), ["m1"]);
    assert_eq!(ids(live_of_role(&conn, "platform").unwrap()), ["p1"]);
    assert_eq!(ids(live_of_role(&conn, "assistant").unwrap()), ["c1"]);
}

#[test]
fn live_managers_in_a_project_do_not_cross_projects() {
    let conn = mem();
    seed_session(&conn, "mine", &[("role", "manager"), ("process_state", "live")]);
    insert_project(&conn, "q");
    insert_agent_row(&conn, "q", "qa");
    insert_row(
        &conn,
        "sessions",
        &[("id", "theirs"), ("project_id", "q"), ("agent_id", "qa"), ("role", "manager"), ("process_state", "live")],
    );
    assert_eq!(ids(live_managers_in_project(&conn, "p").unwrap()), ["mine"]);
}

#[test]
fn an_agents_live_session_is_the_newest_live_one_or_none() {
    let conn = mem();
    seed_session(&conn, "old", &[("process_state", "live"), ("created_at", "1")]);
    seed_session(&conn, "new", &[("process_state", "live"), ("created_at", "2")]);
    seed_session(&conn, "dead", &[("process_state", "exited"), ("created_at", "3")]);
    assert_eq!(live_for_agent(&conn, "a").unwrap().unwrap().id, "new");
    assert!(live_for_agent(&conn, "nobody").unwrap().is_none());
}

#[test]
fn the_worker_scan_holds_every_unarchived_worker_in_any_state_and_no_other_role() {
    let conn = mem();
    for (id, role, state, archived) in [
        ("live", "worker", "live", None),
        ("exited", "worker", "exited", None),
        ("archived", "worker", "live", Some("t")),
        ("mgr", "manager", "live", None),
        ("plain", "plain", "live", None),
    ] {
        let mut columns = vec![("role", role), ("process_state", state)];
        columns.extend(archived.map(|stamp| ("archived_at", stamp)));
        seed_session(&conn, id, &columns);
    }
    let mut found = ids(listed(&conn, WORKERS).unwrap());
    found.sort();
    assert_eq!(found, ["exited", "live"], "the worker scan must hold exactly the unarchived workers");
}

#[test]
fn the_scan_lists_exclude_archived_and_orphan_rows_and_list_the_newest_activity_first() {
    let conn = mem();
    conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    seed_session(&conn, "old", &[("role", "manager"), ("process_state", "live"), ("last_activity", "1")]);
    seed_session(&conn, "new", &[("role", "manager"), ("process_state", "starting"), ("last_activity", "2")]);
    seed_session(&conn, "archived-manager", &[("role", "manager"), ("process_state", "live"), ("archived_at", "t")]);
    seed_session(&conn, "exited-manager", &[("role", "manager"), ("process_state", "exited")]);
    insert_row(
        &conn,
        "sessions",
        &[("id", "orphan-manager"), ("project_id", "p"), ("agent_id", "no-such-agent"), ("role", "manager"), ("process_state", "live")],
    );
    seed_session(&conn, "lead", &[("role", "platform"), ("process_state", "exited")]);
    seed_session(&conn, "archived-lead", &[("role", "platform"), ("archived_at", "t")]);
    insert_row(&conn, "sessions", &[("id", "orphan-lead"), ("project_id", "no-such-project"), ("agent_id", "a"), ("role", "platform")]);
    assert_eq!(ids(listed(&conn, MANAGERS_LIVE_OR_STARTING).unwrap()), ["new", "old"]);
    assert_eq!(ids(listed(&conn, PLATFORM).unwrap()), ["lead"]);
}

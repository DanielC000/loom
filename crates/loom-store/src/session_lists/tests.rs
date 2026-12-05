use super::*;
use crate::testing::{insert_agent_row, insert_project, insert_row, mem, seed_session};

fn ids(rows: Vec<Session>) -> Vec<String> {
    rows.into_iter().map(|s| s.id).collect()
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

use super::*;
use crate::testing::{insert_agent_row, insert_project, insert_row, mem, seed_session};

fn platform(conn: &Connection, id: &str, set: &[(&str, &str)]) {
    let mut columns = vec![("role", "platform")];
    columns.extend_from_slice(set);
    seed_session(conn, id, &columns);
}

fn sorted(mut cwds: Vec<String>) -> Vec<String> {
    cwds.sort();
    cwds
}

#[test]
fn a_live_platform_session_counts() {
    let conn = mem();
    platform(&conn, "live", &[("cwd", "/lead"), ("process_state", "live"), ("resumability", "resumable")]);
    assert_eq!(cwds_for_project_role(&conn, "p", "platform").unwrap(), ["/lead"]);
}

#[test]
fn an_exited_but_resumable_session_still_counts() {
    let conn = mem();
    platform(&conn, "gone", &[("cwd", "/old"), ("process_state", "exited"), ("resumability", "resumable")]);
    platform(&conn, "unknown", &[("cwd", "/maybe"), ("process_state", "exited")]);
    assert_eq!(sorted(cwds_for_project_role(&conn, "p", "platform").unwrap()), ["/maybe", "/old"]);
}

#[test]
fn an_archived_session_does_not_count() {
    let conn = mem();
    platform(&conn, "kept", &[("cwd", "/kept")]);
    platform(&conn, "archived", &[("cwd", "/archived"), ("archived_at", "2026-01-01T00:00:00.000Z")]);
    assert_eq!(cwds_for_project_role(&conn, "p", "platform").unwrap(), ["/kept"]);
}

#[test]
fn a_proven_dead_session_does_not_count() {
    let conn = mem();
    platform(&conn, "kept", &[("cwd", "/kept")]);
    platform(&conn, "dead", &[("cwd", "/dead"), ("resumability", "dead")]);
    assert_eq!(cwds_for_project_role(&conn, "p", "platform").unwrap(), ["/kept"]);
}

#[test]
fn another_role_or_another_project_does_not_count() {
    let conn = mem();
    platform(&conn, "mine", &[("cwd", "/mine")]);
    seed_session(&conn, "worker", &[("role", "worker"), ("cwd", "/worker")]);
    insert_project(&conn, "q");
    insert_agent_row(&conn, "q", "qa");
    insert_row(&conn, "sessions", &[("id", "theirs"), ("project_id", "q"), ("agent_id", "qa"), ("role", "platform"), ("cwd", "/theirs")]);
    assert_eq!(cwds_for_project_role(&conn, "p", "platform").unwrap(), ["/mine"]);
    assert_eq!(cwds_for_project_role(&conn, "q", "platform").unwrap(), ["/theirs"]);
}

#[test]
fn the_same_cwd_is_listed_once() {
    let conn = mem();
    platform(&conn, "a1", &[("cwd", "/same")]);
    platform(&conn, "a2", &[("cwd", "/same")]);
    platform(&conn, "a3", &[("cwd", "/other")]);
    assert_eq!(sorted(cwds_for_project_role(&conn, "p", "platform").unwrap()), ["/other", "/same"]);
}

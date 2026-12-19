use rusqlite::Connection;
use serde_json::json;

use crate::events::{append, NewEvent};
use crate::meta;
use crate::session_exit::{record_exit, SpawnFailureWrite};
use crate::testing::{count, mem, seed_session, session_column};
use crate::time::iso_now;

const NO_EVENT: &str = "CREATE TRIGGER no_event BEFORE INSERT ON orchestration_events BEGIN SELECT RAISE(ABORT, 'no'); END;";
const NO_ARCHIVE_STAMP: &str = "CREATE TRIGGER no_stamp BEFORE UPDATE OF archived_at ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;";

fn db() -> Connection {
    let conn = mem();
    conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    conn
}

fn live(conn: &Connection, id: &str, role: &str, parent: Option<&str>) {
    let mut set = vec![("role", role), ("process_state", "live"), ("busy", "1")];
    if let Some(parent) = parent {
        set.push(("parent_session_id", parent));
    }
    seed_session(conn, id, &set);
}

fn child(conn: &Connection, id: &str, parent: &str, set: &[(&str, &str)]) {
    let mut columns = vec![("role", "worker"), ("parent_session_id", parent)];
    columns.extend_from_slice(set);
    seed_session(conn, id, &columns);
}

fn failure() -> SpawnFailureWrite {
    SpawnFailureWrite {
        last_error: "spawn failed".into(),
        code: Some(1),
        elapsed_ms: 5000,
        free_mem_bytes: None,
        possible_conpty_timeout: false,
    }
}

fn exit_and_archived(conn: &Connection, id: &str) -> (Option<String>, bool) {
    record_exit(conn, id, None).unwrap();
    (session_column(conn, id, "process_state"), session_column(conn, id, "archived_at").is_some())
}

fn event(conn: &Connection, kind: &str, session: &str) {
    append(conn, &NewEvent { manager_session_id: "mgr", kind, worker_session_id: Some(session), ..NewEvent::default() }).unwrap();
}

fn kinds(conn: &Connection) -> Vec<String> {
    let mut stmt = conn.prepare("SELECT kind FROM orchestration_events ORDER BY seq").unwrap();
    stmt.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
}

/// The whole banner, written out here and not built by the code under test.
fn banner(role: &str, workers: usize, id: &str) -> String {
    format!(
        "[loom:orphaned-fleet] This {role} exited while {workers} worker(s)/child session(s) were still live — they are now parentless. Resume this \
         session (it will re-adopt them), or start a manager for this project and have the Platform Lead (session_adopt_orphaned_workers) or the \
         owner (POST /api/sessions/{id}/adopt-orphaned-workers) hand them to it. Loom did NOT auto-archive so this stays visible."
    )
}

#[test]
fn a_worker_is_archived_by_its_exit_at_the_time_of_the_exit() {
    let conn = db();
    live(&conn, "w1", "worker", Some("mgr"));
    let before = iso_now();
    assert_eq!(exit_and_archived(&conn, "w1"), (Some("exited".into()), true));
    let stamp = session_column(&conn, "w1", "archived_at").unwrap();
    assert!(stamp >= before && stamp <= iso_now(), "archived_at {stamp} is not the exit's own time (from {before})");
}

#[test]
fn the_exit_drops_the_sessions_board_read_snapshots_and_no_other_sessions() {
    let conn = db();
    live(&conn, "w1", "worker", Some("mgr"));
    meta::set(&conn, "board_read:w1:t1", "x").unwrap();
    meta::set(&conn, "board_read:w2:t1", "y").unwrap();
    exit_and_archived(&conn, "w1");
    assert_eq!((meta::get(&conn, "board_read:w1:t1").unwrap(), meta::get(&conn, "board_read:w2:t1").unwrap()), (None, Some("y".into())));
}

#[test]
fn a_session_with_no_role_is_archived_by_its_exit() {
    let conn = db();
    seed_session(&conn, "plain", &[("process_state", "live")]);
    assert_eq!(exit_and_archived(&conn, "plain"), (Some("exited".into()), true));
}

#[test]
fn a_run_session_is_exited_and_never_archived() {
    let conn = db();
    live(&conn, "r1", "run", None);
    assert_eq!(exit_and_archived(&conn, "r1"), (Some("exited".into()), false));
}

#[test]
fn a_session_the_store_does_not_hold_archives_nothing() {
    let conn = db();
    record_exit(&conn, "shell", None).unwrap();
    assert_eq!(count(&conn, "SELECT count(*) FROM sessions"), 0);
}

#[test]
fn a_manager_or_platform_with_no_live_worker_is_archived() {
    let conn = db();
    for role in ["manager", "platform"] {
        live(&conn, role, role, None);
        assert_eq!(exit_and_archived(&conn, role), (Some("exited".into()), true), "{role}");
    }
}

/// Workers that are exited, starting or already archived do not hold the manager on the rail: only a `live` one does.
#[test]
fn a_manager_whose_workers_are_all_exited_starting_or_archived_is_archived() {
    let conn = db();
    live(&conn, "m1", "manager", None);
    child(&conn, "w1", "m1", &[("process_state", "exited")]);
    child(&conn, "w2", "m1", &[("process_state", "live"), ("archived_at", "2026-01-01T00:00:00.000Z")]);
    child(&conn, "w3", "m1", &[("process_state", "starting")]);
    assert_eq!(exit_and_archived(&conn, "m1"), (Some("exited".into()), true));
}

/// The child need not be a worker: any live child session holds the manager.
#[test]
fn a_live_child_of_any_role_keeps_the_manager_on_the_rail() {
    let conn = db();
    live(&conn, "m1", "manager", None);
    seed_session(&conn, "c1", &[("role", "manager"), ("parent_session_id", "m1"), ("process_state", "live")]);
    assert_eq!(exit_and_archived(&conn, "m1"), (Some("exited".into()), false));
}

#[test]
fn a_manager_or_platform_with_live_workers_stays_on_the_rail_with_an_event_and_the_whole_banner() {
    let conn = db();
    for (role, parent) in [("manager", None), ("platform", Some("lead"))] {
        live(&conn, role, role, parent);
        let (w1, w2, w3) = (format!("{role}-w1"), format!("{role}-w2"), format!("{role}-w3"));
        // Ids, insertion order and creation times all differ, so only the creation order can produce the list below.
        child(&conn, &w2, role, &[("process_state", "live"), ("created_at", "2026-01-01T00:00:03.000Z")]);
        child(&conn, &w3, role, &[("process_state", "live"), ("created_at", "2026-01-01T00:00:01.000Z")]);
        child(&conn, &w1, role, &[("process_state", "live"), ("created_at", "2026-01-01T00:00:02.000Z")]);
        assert_eq!(exit_and_archived(&conn, role), (Some("exited".into()), false), "{role}");
        let (manager, worker, detail): (String, String, String) = conn
            .query_row(
                "SELECT manager_session_id, worker_session_id, detail_json FROM orchestration_events
                 WHERE kind = 'manager_exited_with_live_workers' AND worker_session_id = ?",
                [role],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((manager.as_str(), worker.as_str()), (parent.unwrap_or(role), role));
        let detail: serde_json::Value = serde_json::from_str(&detail).unwrap();
        assert_eq!(detail, json!({"count": 3, "workerIds": [w3, w1, w2], "projectId": "p"}), "{role}");
        assert_eq!(session_column(&conn, role, "last_error"), Some(banner(role, 3, role)));
    }
}

/// The reference writes the spawn failure first and archives last (`onPtyExit`, index.ts:685, then `archiveOnExit`, index.ts:717): the banner is the
/// final `lastError`. This one assertion fails for an archive that runs before the failure write.
#[test]
fn a_kept_visible_manager_whose_spawn_failed_ends_with_the_whole_banner() {
    let conn = db();
    live(&conn, "m1", "manager", Some("lead"));
    child(&conn, "w1", "m1", &[("process_state", "live")]);
    record_exit(&conn, "m1", Some(&failure())).unwrap();
    assert_eq!(session_column(&conn, "m1", "last_error"), Some(banner("manager", 1, "m1")));
    assert_eq!(session_column(&conn, "m1", "process_state").as_deref(), Some("exited"));
}

/// The same order seen through the events alone: a swap of the two events alone, with the banner still last, fails here and nowhere else.
#[test]
fn a_kept_visible_manager_whose_spawn_failed_files_the_failure_event_before_the_orphaned_fleet_event() {
    let conn = db();
    live(&conn, "m1", "manager", Some("lead"));
    child(&conn, "w1", "m1", &[("process_state", "live")]);
    record_exit(&conn, "m1", Some(&failure())).unwrap();
    assert_eq!(kinds(&conn), ["spawn_failed_no_pid", "manager_exited_with_live_workers"]);
}

#[test]
fn an_archived_session_whose_spawn_failed_keeps_the_failure_and_is_archived() {
    let conn = db();
    live(&conn, "w1", "worker", Some("mgr"));
    record_exit(&conn, "w1", Some(&failure())).unwrap();
    assert_eq!(session_column(&conn, "w1", "last_error").as_deref(), Some("spawn failed"));
    assert!(session_column(&conn, "w1", "archived_at").is_some());
    assert_eq!(kinds(&conn), ["spawn_failed_no_pid"]);
}

/// An archive that fails undoes itself alone: the exit row and the failure stay, and none of the event, banner or archive stamp does.
#[test]
fn a_failed_event_write_leaves_the_manager_exited_with_no_event_and_no_banner() {
    let conn = db();
    live(&conn, "m1", "manager", None);
    child(&conn, "w1", "m1", &[("process_state", "live")]);
    conn.execute_batch(NO_EVENT).unwrap();
    assert!(record_exit(&conn, "m1", None).is_ok(), "the archive's failure must not fail the exit write");
    assert_eq!(session_column(&conn, "m1", "process_state").as_deref(), Some("exited"));
    assert_eq!((session_column(&conn, "m1", "last_error"), session_column(&conn, "m1", "archived_at")), (None, None));
    assert_eq!(count(&conn, "SELECT count(*) FROM orchestration_events"), 0);
}

#[test]
fn a_failed_archive_stamp_leaves_the_worker_exited_and_the_spawn_failure_written() {
    let conn = db();
    live(&conn, "w1", "worker", Some("mgr"));
    conn.execute_batch(NO_ARCHIVE_STAMP).unwrap();
    assert!(record_exit(&conn, "w1", Some(&failure())).is_ok(), "the archive's failure must not fail the exit write");
    assert_eq!(session_column(&conn, "w1", "process_state").as_deref(), Some("exited"));
    assert_eq!(session_column(&conn, "w1", "busy").as_deref(), Some("0"));
    assert_eq!(session_column(&conn, "w1", "last_error").as_deref(), Some("spawn failed"));
    assert_eq!(session_column(&conn, "w1", "archived_at"), None);
    assert_eq!(kinds(&conn), ["spawn_failed_no_pid"]);
}

/// A failure AFTER the archive's first write undoes that write too: the event is filed before the banner, so a refused banner must take the event
/// with it, and the exit row and the failure write stay.
#[test]
fn a_refused_banner_leaves_no_orphaned_fleet_event_and_the_manager_exited() {
    let conn = db();
    live(&conn, "m1", "manager", None);
    child(&conn, "w1", "m1", &[("process_state", "live")]);
    conn.execute_batch(
        "CREATE TRIGGER no_banner BEFORE UPDATE OF last_error ON sessions WHEN NEW.last_error LIKE '[loom:orphaned-fleet]%'
         BEGIN SELECT RAISE(ABORT, 'no'); END;",
    )
    .unwrap();
    assert!(record_exit(&conn, "m1", Some(&failure())).is_ok(), "the archive's failure must not fail the exit write");
    assert_eq!(session_column(&conn, "m1", "process_state").as_deref(), Some("exited"));
    assert_eq!(session_column(&conn, "m1", "last_error").as_deref(), Some("spawn failed"));
    assert_eq!(session_column(&conn, "m1", "archived_at"), None);
    assert_eq!(kinds(&conn), ["spawn_failed_no_pid"], "the savepoint takes the first archive write with it");
}

/// The stamp is the archive's first write and the board-read purge its second: a refused purge unstamps the row and keeps the snapshot.
#[test]
fn a_refused_board_read_purge_leaves_the_worker_unarchived_and_its_board_read() {
    let conn = db();
    live(&conn, "w1", "worker", Some("mgr"));
    meta::set(&conn, "board_read:w1:t1", "x").unwrap();
    conn.execute_batch("CREATE TRIGGER no_purge BEFORE DELETE ON app_meta BEGIN SELECT RAISE(ABORT, 'no'); END;").unwrap();
    assert!(record_exit(&conn, "w1", None).is_ok(), "the archive's failure must not fail the exit write");
    assert_eq!(session_column(&conn, "w1", "process_state").as_deref(), Some("exited"));
    // The stamp is the discriminating check: only the rollback undoes it. The board read survives whatever the rollback does (the trigger refuses
    // the delete), so that assertion is a precondition and cannot fail.
    assert_eq!(session_column(&conn, "w1", "archived_at"), None);
    assert_eq!(meta::get(&conn, "board_read:w1:t1").unwrap().as_deref(), Some("x"));
}

#[test]
fn a_parked_worker_stays_on_its_managers_rail_and_an_unparked_one_is_archived() {
    let conn = db();
    live(&conn, "w1", "worker", Some("mgr"));
    event(&conn, "worker_parked", "w1");
    assert_eq!(exit_and_archived(&conn, "w1"), (Some("exited".into()), false));
    live(&conn, "w2", "worker", Some("mgr"));
    event(&conn, "worker_parked", "w2");
    event(&conn, "worker_unparked", "w2");
    assert_eq!(exit_and_archived(&conn, "w2"), (Some("exited".into()), true));
}

/// The parked exception is the worker role's alone: a role-less session with a park event on its own id is still archived.
#[test]
fn only_a_worker_is_kept_by_a_park() {
    let conn = db();
    seed_session(&conn, "plain", &[("process_state", "live")]);
    event(&conn, "worker_parked", "plain");
    assert_eq!(exit_and_archived(&conn, "plain"), (Some("exited".into()), true));
}

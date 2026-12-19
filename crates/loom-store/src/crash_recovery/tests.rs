use super::*;
use crate::testing::{mem, seed_session};

const ROLES: [&str; 3] = ["manager", "worker", "platform"];

fn episode_is_open(events: &[OrchestrationEvent]) -> bool {
    open_episode(events).is_some()
}

fn db() -> Connection {
    let conn = mem();
    conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    conn
}

/// The filing alone, in a transaction of its own (the production filing rides with the exit row: `session_exit`'s tests).
fn record_exit(conn: &Connection, id: &str, intended: bool, roles: &[&str]) -> Result<ExitFiled, StoreError> {
    let filing = CrashFiling { intended, roles: roles.iter().map(|role| (*role).to_owned()).collect() };
    in_tx(conn, |tx| file_exit(tx, id, &filing))
}

fn seed(conn: &Connection, id: &str, extra: &[(&str, &str)]) {
    let defaults = [("role", "worker"), ("engine_session_id", "eng"), ("resumability", "resumable"), ("process_state", "exited")];
    let mut set: Vec<(&str, &str)> = defaults.into_iter().filter(|(name, _)| !extra.iter().any(|(own, _)| own == name)).collect();
    set.extend_from_slice(extra);
    seed_session(conn, id, &set);
}

fn kinds(conn: &Connection, id: &str) -> Vec<String> {
    events_of(conn, id).unwrap().into_iter().map(|e| e.kind).collect()
}

fn input(kind: &str, id: &str) -> EventInput {
    EventInput { manager_session_id: id.to_owned(), kind: kind.to_owned(), worker_session_id: Some(id.to_owned()), ..EventInput::default() }
}

#[test]
fn an_unexpected_death_of_a_resumable_session_files_session_died_under_its_parent() {
    let conn = db();
    seed(&conn, "w", &[("parent_session_id", "m")]);
    assert_eq!(record_exit(&conn, "w", false, &ROLES).unwrap(), ExitFiled::Died);
    let events = events_of(&conn, "w").unwrap();
    assert_eq!((events[0].kind.as_str(), events[0].manager_session_id.as_str()), ("session_died", "m"));
}

#[test]
fn a_death_that_could_not_be_resumed_or_is_not_a_recoverable_role_files_nothing() {
    let conn = db();
    seed(&conn, "plain", &[("role", "auditor")]);
    seed(&conn, "dead", &[("resumability", "dead")]);
    seed(&conn, "noengine", &[("engine_session_id", "")]);
    for id in ["plain", "dead", "noengine", "ghost"] {
        assert_eq!(record_exit(&conn, id, false, &ROLES).unwrap(), ExitFiled::Nothing, "{id}");
        assert!(kinds(&conn, id).is_empty(), "{id}");
    }
}

#[test]
fn a_session_recycled_away_files_no_death() {
    let conn = db();
    seed(&conn, "pred", &[("role", "manager"), ("gen", "1")]);
    seed(&conn, "fresh", &[("role", "manager"), ("gen", "2"), ("recycled_from", "pred")]);
    assert_eq!(record_exit(&conn, "pred", false, &ROLES).unwrap(), ExitFiled::Nothing);
}

#[test]
fn an_intended_stop_with_no_open_episode_files_nothing() {
    let conn = db();
    seed(&conn, "w", &[]);
    assert_eq!(record_exit(&conn, "w", true, &ROLES).unwrap(), ExitFiled::Nothing);
    record_exit(&conn, "w", false, &ROLES).unwrap();
    record_exit(&conn, "w", true, &ROLES).unwrap();
    assert_eq!(record_exit(&conn, "w", true, &ROLES).unwrap(), ExitFiled::Nothing, "the episode is already closed");
    assert_eq!(kinds(&conn, "w"), ["session_died", "session_recovered"]);
}

#[test]
fn an_intended_stop_closes_the_open_episode_and_a_later_death_opens_a_new_one() {
    let conn = db();
    seed(&conn, "w", &[]);
    record_exit(&conn, "w", false, &ROLES).unwrap();
    append(&conn, &input("session_resume_attempt", "w").as_new()).unwrap();
    assert_eq!(record_exit(&conn, "w", true, &ROLES).unwrap(), ExitFiled::EpisodeClosed);
    let closed = events_of(&conn, "w").unwrap();
    assert_eq!(
        closed.last().and_then(|e| e.detail.clone()),
        Some(json!({ "afterAttempts": 1, "reason": SESSION_RECOVERED_REASON_INTENDED_STOP })),
        "the TS payload: the attempts of the episode and the shared reason"
    );
    assert!(!episode_is_open(&closed));
    assert_eq!(record_exit(&conn, "w", false, &ROLES).unwrap(), ExitFiled::Died);
    assert!(episode_is_open(&events_of(&conn, "w").unwrap()), "a genuine crash after the stop opens a new episode");
}

#[test]
fn an_undelivered_report_is_filed_for_a_resumable_manager_unless_it_is_parked_or_gone() {
    let conn = db();
    seed(&conn, "m", &[("role", "manager")]);
    seed(&conn, "parked", &[("role", "manager"), ("rate_limited_until", "2999-01-01T00:00:00.000Z")]);
    seed(&conn, "lapsed", &[("role", "manager"), ("rate_limited_until", "2000-01-01T00:00:00.000Z")]);
    assert!(record_undelivered_report(&conn, "m", "w1", Some("t1"), &ROLES).unwrap());
    assert!(!record_undelivered_report(&conn, "parked", "w1", None, &ROLES).unwrap(), "a parked manager belongs to the rate-limit watcher");
    assert!(record_undelivered_report(&conn, "lapsed", "w1", None, &ROLES).unwrap());
    assert!(!record_undelivered_report(&conn, "ghost", "w1", None, &ROLES).unwrap());
    let filed = &events_of(&conn, "m").unwrap()[0];
    assert_eq!(filed.kind, "worker_report_undelivered");
    assert_eq!(filed.detail.as_ref().map(|d| d["reportingWorker"].clone()), Some(json!("w1")));
}

#[test]
fn session_recovered_is_refused_when_a_trigger_was_filed_after_the_read_or_the_row_is_no_longer_live() {
    let conn = db();
    seed(&conn, "w", &[("process_state", "live"), ("last_error", "banner")]);
    record_exit(&conn, "w", false, &ROLES).unwrap();
    let read_at = last_seq_of(&conn, "w").unwrap();
    record_exit(&conn, "w", false, &ROLES).unwrap();
    assert!(!file_recovered(&conn, &input("session_recovered", "w"), read_at).unwrap(), "a death landed between the read and the write");
    assert_eq!(kinds(&conn, "w"), ["session_died", "session_died"]);
    let now = last_seq_of(&conn, "w").unwrap();
    conn.execute("UPDATE sessions SET process_state = 'exited' WHERE id = 'w'", []).unwrap();
    assert!(!file_recovered(&conn, &input("session_recovered", "w"), now).unwrap(), "the row went down meanwhile");
    conn.execute("UPDATE sessions SET process_state = 'live' WHERE id = 'w'", []).unwrap();
    assert!(file_recovered(&conn, &input("session_recovered", "w"), now).unwrap());
    let banner: Option<String> = conn.query_row("SELECT last_error FROM sessions WHERE id = 'w'", [], |r| r.get(0)).unwrap();
    assert_eq!(banner, None, "the banner clears in the same transaction");
}

/// The predicate, exactly: filed only while the row still says the state the read saw AND no event for the session is newer than the read's last `seq`.
#[test]
fn an_attempt_is_refused_when_the_row_changed_or_any_event_is_newer_than_the_read_and_filed_otherwise() {
    let conn = db();
    seed(&conn, "w", &[]);
    record_exit(&conn, "w", false, &ROLES).unwrap();
    let read_at = last_seq_of(&conn, "w").unwrap();
    conn.execute("UPDATE sessions SET process_state = 'live' WHERE id = 'w'", []).unwrap();
    assert!(
        !file_attempt(&conn, &input("session_resume_attempt", "w"), read_at, "exited").unwrap(),
        "a human resumed it: the row is no longer exited"
    );
    conn.execute("UPDATE sessions SET process_state = 'exited' WHERE id = 'w'", []).unwrap();
    append(&conn, &input("session_resumed_by_a_human", "w").as_new()).unwrap();
    assert!(
        !file_attempt(&conn, &input("session_resume_attempt", "w"), read_at, "exited").unwrap(),
        "a resume and a stop left a newer event behind"
    );
    assert_eq!(kinds(&conn, "w"), ["session_died", "session_resumed_by_a_human"]);
    let now = last_seq_of(&conn, "w").unwrap();
    assert!(file_attempt(&conn, &input("session_resume_attempt", "w"), now, "exited").unwrap());
    assert_eq!(kinds(&conn, "w").last().map(String::as_str), Some("session_resume_attempt"));
}

#[test]
fn the_abandoned_event_and_its_banner_are_one_write() {
    let conn = db();
    seed(&conn, "w", &[]);
    file_abandoned(&conn, &input("session_recovery_abandoned", "w"), "gave up").unwrap();
    let banner: Option<String> = conn.query_row("SELECT last_error FROM sessions WHERE id = 'w'", [], |r| r.get(0)).unwrap();
    assert_eq!((kinds(&conn, "w"), banner.as_deref()), (vec!["session_recovery_abandoned".to_owned()], Some("gave up")));
}

fn attempt(conn: &Connection, id: &str) -> i64 {
    append(conn, &input("session_resume_attempt", id).as_new()).unwrap()
}

/// The take-back removes the newest attempt of THIS worker that is newer than the read, and nothing else: not an older attempt, not another kind of
/// event filed later for the same worker, not another worker's attempt.
#[test]
fn unfiling_an_attempt_removes_only_the_newest_attempt_of_that_worker_after_the_read() {
    let conn = db();
    seed(&conn, "w", &[]);
    seed(&conn, "other", &[]);
    let old = attempt(&conn, "w");
    let read_at = last_seq_of(&conn, "w").unwrap();
    attempt(&conn, "w");
    append(&conn, &input("worker_retired", "w").as_new()).unwrap();
    attempt(&conn, "other");

    assert!(unfile_attempt(&conn, "w", read_at).unwrap());

    assert_eq!(
        kinds(&conn, "w"),
        ["session_resume_attempt", "worker_retired"],
        "the one newest attempt is gone, the retirement after it stays"
    );
    assert_eq!(kinds(&conn, "other"), ["session_resume_attempt"], "another worker's attempt is untouched");
    assert!(old <= read_at, "the older attempt is below the read");
    assert!(!unfile_attempt(&conn, "w", read_at).unwrap(), "the attempt at or below the read's seq is never taken back");
    assert_eq!(kinds(&conn, "w").len(), 2);
}

/// A worker the kill refused is retired in one transaction and its open crash episode is closed as an intended stop, so no later tick counts it.
#[test]
fn retiring_a_killed_worker_files_the_retirement_and_closes_its_open_episode_once() {
    let conn = db();
    seed(&conn, "w", &[("parent_session_id", "m")]);
    seed(&conn, "plain", &[("role", "auditor")]);
    record_exit(&conn, "w", false, &ROLES).unwrap();
    attempt(&conn, "w");

    assert!(retire_killed(&conn, "w", "kill_all_workers").unwrap());

    assert_eq!(kinds(&conn, "w"), ["session_died", "session_resume_attempt", "worker_retired", "session_recovered"]);
    let events = events_of(&conn, "w").unwrap();
    assert_eq!(events[3].detail, Some(json!({ "afterAttempts": 1, "reason": "intended-stop" })));
    assert!(!episode_is_open(&events));
    assert!(retire_killed(&conn, "w", "kill_all_workers").unwrap());
    assert_eq!(
        kinds(&conn, "w").iter().filter(|kind| *kind == "session_recovered").count(),
        1,
        "an episode that is already closed is not closed twice"
    );
    assert!(!retire_killed(&conn, "plain", "kill_all_workers").unwrap(), "a session that is not a worker is left alone");
    assert!(kinds(&conn, "plain").is_empty());
    assert!(!retire_killed(&conn, "ghost", "kill_all_workers").unwrap());
}

fn banner(conn: &Connection, id: &str) -> Option<String> {
    conn.query_row("SELECT last_error FROM sessions WHERE id = ?", [id], |r| r.get(0)).unwrap()
}

fn recovered(conn: &Connection, id: &str) -> Vec<OrchestrationEvent> {
    events_of(conn, id).unwrap().into_iter().filter(|e| e.kind == "session_recovered").collect()
}

#[test]
fn an_intended_stop_clears_a_crash_loop_banner_and_only_that() {
    let conn = db();
    seed(&conn, "w", &[("last_error", "[loom:crash-loop] w died 3x")]);
    seed(&conn, "other", &[("last_error", "some other failure")]);
    for id in ["w", "other"] {
        record_exit(&conn, id, false, &ROLES).unwrap();
        assert_eq!(record_exit(&conn, id, true, &ROLES).unwrap(), ExitFiled::EpisodeClosed);
    }
    assert_eq!(banner(&conn, "w"), None, "the closed episode leaves no crash-loop banner");
    assert_eq!(
        banner(&conn, "other").as_deref(),
        Some("some other failure"),
        "a banner that is not the crash-loop one is not ours to clear"
    );
}

#[test]
fn an_intended_stop_counts_only_the_attempts_after_the_last_recovery() {
    let conn = db();
    seed(&conn, "w", &[]);
    record_exit(&conn, "w", false, &ROLES).unwrap();
    attempt(&conn, "w");
    attempt(&conn, "w");
    append(&conn, &input("session_recovered", "w").as_new()).unwrap();
    record_exit(&conn, "w", false, &ROLES).unwrap();
    attempt(&conn, "w");
    record_exit(&conn, "w", true, &ROLES).unwrap();
    let closed = recovered(&conn, "w");
    assert_eq!(
        closed.last().and_then(|e| e.detail.as_ref()).map(|d| d["afterAttempts"].clone()),
        Some(json!(1)),
        "the earlier episode's two do not count"
    );
}

#[test]
fn an_intended_stop_of_a_role_the_watcher_does_not_recover_files_nothing() {
    let conn = db();
    seed(&conn, "plain", &[("role", "auditor")]);
    append(&conn, &input("session_died", "plain").as_new()).unwrap();
    assert_eq!(record_exit(&conn, "plain", true, &ROLES).unwrap(), ExitFiled::Nothing);
    assert!(recovered(&conn, "plain").is_empty());
}

/// A genuine crash after the marker opens a fresh episode that the cap counts from there: the marker is a reset, not a pardon.
#[test]
fn a_genuine_crash_after_the_marker_is_a_new_episode_counted_from_the_marker() {
    let conn = db();
    seed(&conn, "w", &[]);
    record_exit(&conn, "w", false, &ROLES).unwrap();
    attempt(&conn, "w");
    record_exit(&conn, "w", true, &ROLES).unwrap();
    assert_eq!(record_exit(&conn, "w", false, &ROLES).unwrap(), ExitFiled::Died);
    let events = events_of(&conn, "w").unwrap();
    assert!(episode_is_open(&events));
    let episode = &events[events.iter().rposition(|e| e.kind == "session_recovered").unwrap() + 1..];
    assert_eq!(episode.iter().filter(|e| e.kind == "session_resume_attempt").count(), 0, "the new episode starts at zero attempts");
    record_exit(&conn, "w", true, &ROLES).unwrap();
    assert_eq!(recovered(&conn, "w").len(), 2, "and it is closed by its own stop");
}

/// Three events that all carry the same `ts`: the open-episode test reads the log's position, never the time.
#[test]
fn the_open_episode_test_reads_position_when_every_event_has_the_same_ts() {
    let conn = db();
    seed(&conn, "w", &[]);
    let tie = || conn.execute("UPDATE orchestration_events SET ts = '2026-01-01T00:00:00.000Z'", []).unwrap();
    record_exit(&conn, "w", false, &ROLES).unwrap();
    record_exit(&conn, "w", true, &ROLES).unwrap();
    tie();
    assert!(!episode_is_open(&events_of(&conn, "w").unwrap()), "the marker after the death is closed though the times tie");
    record_exit(&conn, "w", false, &ROLES).unwrap();
    tie();
    assert!(episode_is_open(&events_of(&conn, "w").unwrap()), "the death after the marker is open though the times tie");
    assert_eq!(record_exit(&conn, "w", true, &ROLES).unwrap(), ExitFiled::EpisodeClosed);
    assert_eq!(kinds(&conn, "w"), ["session_died", "session_recovered", "session_died", "session_recovered"]);
}

#[test]
fn closing_the_episode_of_a_stopped_dead_manager_files_one_marker_under_itself_and_clears_the_banner() {
    let conn = db();
    seed(&conn, "m", &[("role", "manager"), ("last_error", "[loom:crash-loop] manager m died 3x")]);
    seed(&conn, "plain", &[("role", "auditor")]);
    record_exit(&conn, "m", false, &ROLES).unwrap();
    attempt(&conn, "m");
    let roles: Vec<String> = ROLES.iter().map(|r| (*r).to_owned()).collect();
    assert!(close_episode_of(&conn, "m", &roles).unwrap());
    assert!(!close_episode_of(&conn, "m", &roles).unwrap(), "idempotent: the episode is closed");
    assert!(!close_episode_of(&conn, "plain", &roles).unwrap());
    assert!(!close_episode_of(&conn, "ghost", &roles).unwrap());
    let closed = recovered(&conn, "m");
    assert_eq!(closed.len(), 1);
    assert_eq!((closed[0].manager_session_id.as_str(), closed[0].worker_session_id.as_deref()), ("m", Some("m")));
    assert_eq!(banner(&conn, "m"), None);
}

fn wake_count(conn: &Connection, id: &str) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM wakes WHERE session_id = ?", [id], |r| r.get(0)).unwrap()
}

fn put_wake(conn: &Connection, id: &str, session: &str) {
    let wake = crate::wakes::WakeRow {
        id: id.to_owned(),
        session_id: session.to_owned(),
        wake_at: "2999-01-01T00:00:00.000Z".to_owned(),
        note: String::new(),
        created_at: "2026-12-01T00:00:00.000Z".to_owned(),
        route: None,
    };
    crate::wakes::insert(conn, &wake).unwrap();
}

#[test]
fn retiring_a_worker_cancels_every_wake_and_stamps_the_count_into_the_event() {
    let conn = db();
    seed(&conn, "w", &[]);
    put_wake(&conn, "a", "w");
    put_wake(&conn, "b", "w");
    assert!(retire_killed(&conn, "w", "human_stop").unwrap());
    assert_eq!(wake_count(&conn, "w"), 0);
    let retired = &events_of(&conn, "w").unwrap()[0];
    assert_eq!(
        (retired.kind.as_str(), retired.detail.clone()),
        ("worker_retired", Some(json!({ "reason": "human_stop", "cancelledWakes": 2 })))
    );
}

/// The retirement is fail-closed: a close that cannot be filed rolls the wakes and the retirement back with it.
#[test]
fn a_retirement_whose_episode_close_cannot_be_filed_cancels_nothing_and_files_nothing() {
    let conn = db();
    seed(&conn, "w", &[]);
    record_exit(&conn, "w", false, &ROLES).unwrap();
    put_wake(&conn, "a", "w");
    conn.execute_batch("CREATE TRIGGER no_close BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'session_recovered' BEGIN SELECT RAISE(ABORT, 'no'); END").unwrap();
    assert!(retire_killed(&conn, "w", "human_stop").is_err());
    assert_eq!(wake_count(&conn, "w"), 1, "the wake is still there");
    assert_eq!(kinds(&conn, "w"), ["session_died"], "no retirement either");
}

#[test]
fn a_retirement_whose_event_cannot_be_filed_cancels_no_wake() {
    let conn = db();
    seed(&conn, "w", &[]);
    put_wake(&conn, "a", "w");
    conn.execute_batch("CREATE TRIGGER no_retire BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'worker_retired' BEGIN SELECT RAISE(ABORT, 'no'); END").unwrap();
    assert!(retire_killed(&conn, "w", "human_stop").is_err());
    assert_eq!(wake_count(&conn, "w"), 1);
}

#[test]
fn retiring_a_dead_worker_with_no_open_episode_files_only_the_retirement() {
    let conn = db();
    seed(&conn, "w", &[("parent_session_id", "m")]);
    assert!(retire_killed(&conn, "w", "human_stop").unwrap());
    assert_eq!(kinds(&conn, "w"), ["worker_retired"]);
}

#[test]
fn a_read_returns_the_session_its_events_in_log_order_and_the_last_seq() {
    let conn = db();
    seed(&conn, "w", &[]);
    record_exit(&conn, "w", false, &ROLES).unwrap();
    let read = read(&conn, "w").unwrap().unwrap();
    assert_eq!((read.events.len(), read.last_seq > 0, read.session.id.as_str()), (1, true, "w"));
    assert!(super::read(&conn, "ghost").unwrap().is_none());
}

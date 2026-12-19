//! The rows a session's end writes, in ONE transaction: the exit row and the busy clear, the spawn failure, the archive-on-exit decision (`exit_archive`).
//!
//! TS: `SessionService.onPtyExit` (service.ts:10190-10212) writes the exit row (`setProcessState` "exited", `setBusy` false), then `setLastError`,
//! then the `spawn_failed_no_pid` event, and `onExit` then runs `archiveOnExit` (index.ts:717), as separate writes. No reader can see the states
//! between them (the TS daemon is one thread and the writes are synchronous), and here one closure on the DB thread is one atomic write, in the same
//! order, so a reader never sees an exited, still-busy row.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde_json::json;

use crate::crash_recovery::{file_exit_isolated, CrashFiling, ExitFiled};
use crate::events::{append, NewEvent};
use crate::exit_archive::archive_on_exit_isolated;
use crate::repo::{best_effort, changed, flag, in_tx};
use crate::session_lifecycle::{write_inbox_column, LifecycleWrite};
use crate::session_limits;
use crate::time::iso_now;
use crate::{Store, StoreError};

/// What a spawn that exited with no pid ever reported leaves behind: the session's `lastError` and the audit event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnFailureWrite {
    pub last_error: String,
    pub code: Option<u32>,
    pub elapsed_ms: u64,
    pub free_mem_bytes: Option<u64>,
    pub possible_conpty_timeout: bool,
}

/// The exit row and the busy clear, then the spawn failure when the spawn never reported a pid, then the archive decision LAST, as the reference
/// orders them (`onPtyExit`, then `archiveOnExit`): a kept-visible manager's banner is the final `lastError`, and its event follows the failure's.
pub(crate) fn record_exit(conn: &Connection, id: &str, failure: Option<&SpawnFailureWrite>) -> Result<LifecycleWrite, StoreError> {
    in_tx(conn, |tx| write_exit_rows(tx, id, failure))
}

fn write_exit_rows(tx: &Connection, id: &str, failure: Option<&SpawnFailureWrite>) -> Result<LifecycleWrite, StoreError> {
    let state = write_inbox_column(
        tx,
        id,
        "process_state",
        "exited",
        "UPDATE sessions SET process_state = ?1, last_activity = ?2 WHERE id = ?3",
        &[&"exited", &iso_now(), &id],
    )?;
    changed(tx, "UPDATE sessions SET busy = ?, last_activity = ? WHERE id = ?", rusqlite::params![flag(false), iso_now(), id])?;
    clear_usage_limit_episode(tx, id)?;
    if let Some(failure) = failure {
        write_spawn_failure(tx, id, failure)?;
    }
    archive_on_exit_isolated(tx, id)?;
    Ok(state)
}

/// An exited session can never auto-resume: a park still ahead would keep showing it rate-limited, its bail marker would keep offering a retry, and a
/// later resume of the same id must start a fresh episode, never inherit the re-cap streak of the one that just ended (TS `onExit`). Only the park
/// columns are written: a crash-loop `lastError` must survive.
fn clear_usage_limit_episode(tx: &Connection, id: &str) -> Result<(), StoreError> {
    session_limits::clear_rate_limit(tx, id)?;
    session_limits::clear_loop_breaker_state(tx, id)?;
    session_limits::set_rate_limit_bailed_at(tx, id, None)?;
    Ok(())
}

/// The exit rows and the crash filing in ONE transaction, the filing last. A reader (the watcher) can never see the session exited while the episode
/// an intended stop closes is still open, nor an exited row whose `session_died` is not yet filed. The filing is isolated: its failure undoes only itself.
fn record_exit_filing(
    conn: &Connection,
    id: &str,
    failure: Option<&SpawnFailureWrite>,
    filing: &CrashFiling,
) -> Result<(LifecycleWrite, ExitFiled), StoreError> {
    in_tx(conn, |tx| Ok((write_exit_rows(tx, id, failure)?, file_exit_isolated(tx, id, filing)?)))
}

/// The `lastError`, then the event, each best-effort in its own savepoint, as the reference writes each in its own `try/catch` (service.ts:10198-10225):
/// a refused one is logged and undone alone, and never rolls back the exit row or skips the archive.
fn write_spawn_failure(conn: &Connection, id: &str, failure: &SpawnFailureWrite) -> Result<(), StoreError> {
    best_effort(conn, "exit_last_error", &format!("the spawn failure's lastError of {id} was not written"), |conn| {
        conn.execute(
            "UPDATE sessions SET last_error = @error, last_activity = @now WHERE id = @id",
            named_params! {"@error": failure.last_error, "@now": iso_now(), "@id": id},
        )?;
        Ok(())
    })?;
    best_effort(conn, "exit_spawn_event", &format!("the spawn_failed_no_pid event of {id} was not written"), |conn| {
        write_spawn_failure_event(conn, id, failure)
    })
}

/// The event's manager is the session's parent, else the session itself, as in the reference; its worker and task come from the row.
fn write_spawn_failure_event(conn: &Connection, id: &str, failure: &SpawnFailureWrite) -> Result<(), StoreError> {
    let row: Option<(Option<String>, Option<String>)> =
        conn.query_row("SELECT parent_session_id, task_id FROM sessions WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let (parent, task) = row.unwrap_or((None, None));
    append(
        conn,
        &NewEvent {
            manager_session_id: parent.as_deref().unwrap_or(id),
            worker_session_id: Some(id),
            task_id: task.as_deref(),
            kind: "spawn_failed_no_pid",
            detail: json!({
                "code": failure.code,
                "elapsedMs": failure.elapsed_ms,
                "freeMemBytes": failure.free_mem_bytes,
                "possibleConptyTimeout": failure.possible_conpty_timeout,
            }),
        },
    )?;
    Ok(())
}

impl Store {
    /// Marks the session exited and not busy (a hard stop fires no Stop hook, so busy would otherwise never clear), files the spawn failure when
    /// the spawn exited with no pid, and archives the session or keeps it visible. A session the store does not hold is no error: a shell terminal
    /// has no row.
    pub async fn session_record_exit(&self, id: String, failure: Option<SpawnFailureWrite>) -> Result<LifecycleWrite, StoreError> {
        self.call(move |conn| record_exit(conn, &id, failure.as_ref())).await
    }

    /// [`Store::session_record_exit`] plus the crash filing of the exit, in the same transaction: see [`ExitFiled`].
    pub async fn session_record_exit_filing(
        &self,
        id: String,
        failure: Option<SpawnFailureWrite>,
        filing: CrashFiling,
    ) -> Result<(LifecycleWrite, ExitFiled), StoreError> {
        self.call(move |conn| record_exit_filing(conn, &id, failure.as_ref(), &filing)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{count, mem, seed_session, session_column};

    const NO_BUSY_WRITE: &str = "CREATE TRIGGER no_busy BEFORE UPDATE OF busy ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;";
    const NO_LAST_ERROR: &str = "CREATE TRIGGER no_error BEFORE UPDATE OF last_error ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;";
    const NO_EVENT: &str = "CREATE TRIGGER no_event BEFORE INSERT ON orchestration_events BEGIN SELECT RAISE(ABORT, 'no'); END;";

    fn failure() -> SpawnFailureWrite {
        SpawnFailureWrite {
            last_error: "spawn failed".into(),
            code: Some(1),
            elapsed_ms: 5000,
            free_mem_bytes: Some(3_145_728),
            possible_conpty_timeout: true,
        }
    }

    #[test]
    fn an_exit_row_marks_the_session_exited_and_not_busy() {
        let conn = mem();
        seed_session(&conn, "s1", &[("process_state", "live"), ("busy", "1")]);
        let write = record_exit(&conn, "s1", None).unwrap();
        assert!(write.row_found && write.inbox_changed);
        assert_eq!(session_column(&conn, "s1", "process_state").as_deref(), Some("exited"));
        assert_eq!(session_column(&conn, "s1", "busy").as_deref(), Some("0"));
    }

    /// An exited session keeps no usage-limit episode: no park, no deadline, no bail marker and no re-cap streak, and its `lastError` survives.
    #[test]
    fn an_exit_clears_the_usage_limit_episode_and_keeps_the_last_error() {
        let conn = mem();
        seed_session(
            &conn,
            "s1",
            &[
                ("process_state", "live"),
                ("rate_limited_until", "2999-01-01T00:00:00.000Z"),
                ("rate_limit_deadline", "2999-01-01T06:00:00.000Z"),
                ("rate_limit_bailed_at", "2026-01-01T00:00:00.000Z"),
                ("rate_limit_loop_last_cap_at", "2026-01-01T00:00:00.000Z"),
                ("rate_limit_loop_recap_count", "2"),
                ("last_error", "crash loop"),
            ],
        );
        record_exit(&conn, "s1", None).unwrap();
        for column in ["rate_limited_until", "rate_limit_deadline", "rate_limit_bailed_at", "rate_limit_loop_last_cap_at"] {
            assert_eq!(session_column(&conn, "s1", column), None, "{column}");
        }
        assert_eq!(session_column(&conn, "s1", "rate_limit_loop_recap_count").as_deref(), Some("0"));
        assert_eq!(session_column(&conn, "s1", "last_error").as_deref(), Some("crash loop"));
    }

    /// The two columns commit together: a write that cannot clear busy leaves the process state as it was, never an exited row that is still busy.
    #[test]
    fn the_exit_row_and_the_busy_clear_commit_in_one_transaction() {
        let conn = mem();
        seed_session(&conn, "s1", &[("process_state", "live"), ("busy", "1")]);
        conn.execute_batch(NO_BUSY_WRITE).unwrap();
        assert!(record_exit(&conn, "s1", None).is_err());
        assert_eq!(session_column(&conn, "s1", "process_state").as_deref(), Some("live"));
        assert_eq!(session_column(&conn, "s1", "busy").as_deref(), Some("1"));
    }

    const NO_DEATH_EVENT: &str =
        "CREATE TRIGGER no_death BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'session_died' BEGIN SELECT RAISE(ABORT, 'no'); END;";

    fn filing(intended: bool) -> CrashFiling {
        CrashFiling { intended, roles: vec!["worker".to_owned()] }
    }

    fn live_worker(conn: &Connection) {
        seed_session(
            conn,
            "w1",
            &[("role", "worker"), ("engine_session_id", "eng"), ("resumability", "resumable"), ("process_state", "live"), ("busy", "1")],
        );
    }

    fn kinds(conn: &Connection) -> Vec<String> {
        let mut statement = conn.prepare("SELECT kind FROM orchestration_events ORDER BY seq").unwrap();
        statement.query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
    }

    #[test]
    fn an_unexpected_exit_files_its_death_in_the_transaction_of_the_exit_row() {
        let conn = mem();
        live_worker(&conn);
        let (write, filed) = record_exit_filing(&conn, "w1", None, &filing(false)).unwrap();
        assert!(write.row_found);
        assert_eq!((filed, kinds(&conn)), (ExitFiled::Died, vec!["session_died".to_owned()]));
        assert_eq!(session_column(&conn, "w1", "process_state").as_deref(), Some("exited"));
    }

    #[test]
    fn an_intended_stop_closes_the_open_episode_in_the_transaction_of_the_exit_row() {
        let conn = mem();
        live_worker(&conn);
        record_exit_filing(&conn, "w1", None, &filing(false)).unwrap();
        conn.execute_batch("UPDATE sessions SET process_state = 'live' WHERE id = 'w1'").unwrap();
        let (_, filed) = record_exit_filing(&conn, "w1", None, &filing(true)).unwrap();
        assert_eq!((filed, kinds(&conn)), (ExitFiled::EpisodeClosed, vec!["session_died".to_owned(), "session_recovered".to_owned()]));
    }

    /// TS files an unexpected exit after the exit row and swallows a failure of the filing (index.ts:755): a dead session is never left marked live.
    #[test]
    fn a_filing_that_fails_is_undone_alone_and_the_exit_row_still_commits() {
        let conn = mem();
        live_worker(&conn);
        conn.execute_batch(NO_DEATH_EVENT).unwrap();
        let (_, filed) = record_exit_filing(&conn, "w1", None, &filing(false)).unwrap();
        assert_eq!((filed, kinds(&conn)), (ExitFiled::Nothing, Vec::<String>::new()));
        assert_eq!(session_column(&conn, "w1", "process_state").as_deref(), Some("exited"), "the exit row stays");
        assert_eq!(session_column(&conn, "w1", "busy").as_deref(), Some("0"));
    }

    /// The other direction: a refused exit row files nothing (a death is never recorded for a row that still says live).
    #[test]
    fn an_exit_row_that_fails_files_no_death() {
        let conn = mem();
        live_worker(&conn);
        conn.execute_batch(NO_BUSY_WRITE).unwrap();
        assert!(record_exit_filing(&conn, "w1", None, &filing(false)).is_err());
        assert_eq!(
            (kinds(&conn), session_column(&conn, "w1", "process_state").as_deref().map(str::to_owned)),
            (Vec::new(), Some("live".to_owned()))
        );
    }

    #[test]
    fn an_exit_row_for_a_session_the_store_does_not_hold_is_no_error() {
        let conn = mem();
        let write = record_exit(&conn, "shell", None).unwrap();
        assert!(!write.row_found && !write.inbox_changed);
    }

    #[test]
    fn a_spawn_failure_sets_the_last_error_and_files_the_event_under_the_parent() {
        let conn = mem();
        seed_session(&conn, "mgr", &[]);
        seed_session(&conn, "w1", &[("parent_session_id", "mgr")]);
        record_exit(&conn, "w1", Some(&failure())).unwrap();
        assert_eq!(session_column(&conn, "w1", "last_error").as_deref(), Some("spawn failed"));
        let (manager, worker, detail): (String, String, String) = conn
            .query_row(
                "SELECT manager_session_id, worker_session_id, detail_json FROM orchestration_events WHERE kind = 'spawn_failed_no_pid'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((manager.as_str(), worker.as_str()), ("mgr", "w1"));
        let detail: serde_json::Value = serde_json::from_str(&detail).unwrap();
        assert_eq!(detail["code"], 1);
        assert_eq!(detail["elapsedMs"], 5000);
        assert_eq!(detail["freeMemBytes"], 3_145_728);
        assert_eq!(detail["possibleConptyTimeout"], true);
    }

    #[test]
    fn a_session_with_no_parent_is_its_own_manager_and_an_unknown_memory_is_null() {
        let conn = mem();
        seed_session(&conn, "solo", &[]);
        record_exit(&conn, "solo", Some(&SpawnFailureWrite { code: None, free_mem_bytes: None, ..failure() })).unwrap();
        let (manager, detail): (String, String) = conn
            .query_row("SELECT manager_session_id, detail_json FROM orchestration_events WHERE kind = 'spawn_failed_no_pid'", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(manager, "solo");
        let detail: serde_json::Value = serde_json::from_str(&detail).unwrap();
        assert!(detail["code"].is_null() && detail["freeMemBytes"].is_null());
    }

    /// The reference writes the `lastError` and the event each in its own `try/catch` (service.ts:10198-10225): a refused event rolls back neither
    /// the exit row, the busy clear, the `lastError` nor the archive.
    #[test]
    fn a_refused_spawn_failure_event_leaves_the_exit_row_the_last_error_and_the_archive() {
        let conn = mem();
        seed_session(&conn, "w1", &[("role", "worker"), ("process_state", "live"), ("busy", "1")]);
        conn.execute_batch(NO_EVENT).unwrap();
        assert!(record_exit(&conn, "w1", Some(&failure())).is_ok(), "a refused event must not fail the exit write");
        assert_eq!(session_column(&conn, "w1", "process_state").as_deref(), Some("exited"));
        assert_eq!(session_column(&conn, "w1", "busy").as_deref(), Some("0"));
        assert_eq!(session_column(&conn, "w1", "last_error").as_deref(), Some("spawn failed"));
        assert!(session_column(&conn, "w1", "archived_at").is_some(), "the archive still ran");
        assert_eq!(count(&conn, "SELECT count(*) FROM orchestration_events"), 0);
    }

    /// And the other way: a refused `lastError` leaves the event, the exit row and the archive.
    #[test]
    fn a_refused_last_error_leaves_the_event_the_exit_row_and_the_archive() {
        let conn = mem();
        seed_session(&conn, "w1", &[("role", "worker"), ("process_state", "live"), ("busy", "1")]);
        conn.execute_batch(NO_LAST_ERROR).unwrap();
        assert!(record_exit(&conn, "w1", Some(&failure())).is_ok(), "a refused lastError must not fail the exit write");
        assert_eq!(session_column(&conn, "w1", "process_state").as_deref(), Some("exited"));
        assert_eq!(session_column(&conn, "w1", "busy").as_deref(), Some("0"));
        assert_eq!(session_column(&conn, "w1", "last_error"), None);
        assert!(session_column(&conn, "w1", "archived_at").is_some(), "the archive still ran");
        assert_eq!(count(&conn, "SELECT count(*) FROM orchestration_events WHERE kind = 'spawn_failed_no_pid'"), 1);
    }
}

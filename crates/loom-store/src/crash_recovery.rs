//! The store halves of crash recovery: what the exit recorder files when a session dies, what the watcher reads and what it files back. Each write that
//! must not be torn is one transaction. TS: `recordUnexpectedExit`, `recordUndeliveredReport` (orchestration/crash-recovery-watcher.ts:206-255), and the
//! tick's own appends (:398-597).
//! @decision 8d661ee4 — a race is closed by the log's `seq`, never by a rowid (reused after a delete) or by `ts` text (a clock can step): the watcher reads
//! a session's row and events in one call and files `session_recovered` only when no trigger newer than that read exists and the row is still live.

use loom_contract::event::OrchestrationEvent;
use loom_contract::event_kinds::SESSION_RECOVERED_REASON_INTENDED_STOP;
use loom_contract::session::Session;
use rusqlite::Connection;
use serde_json::{json, Value};

use crate::event_reads::query_events;
use crate::events::{append, NewEvent};
use crate::iso_now;
use crate::lineage::superseded_by_recycle;
use crate::repo::in_tx;
use crate::session_lists::get;
use crate::session_write::set_last_error;
use crate::{EventInput, Store, StoreError};

/// The events that open a recovery episode (TS `listWorkerSessionIdsWithEventKind`'s two kinds).
pub const CRASH_TRIGGERS: [&str; 2] = ["session_died", "worker_report_undelivered"];

/// A session and its events as the subject, read together, in the order they were logged.
#[derive(Debug, Clone)]
pub struct CrashRead {
    pub session: Session,
    pub events: Vec<OrchestrationEvent>,
    /// The highest `seq` among `events`; a trigger above it was filed after this read.
    pub last_seq: i64,
}

/// What the exit recorder did with one exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitFiled {
    /// Nothing: the session is not a recoverable one, or never resumable, or was recycled away, or an intended stop met no open episode.
    Nothing,
    /// `session_died` was filed: the death was unexpected.
    Died,
    /// An intended stop ended an open episode: `session_recovered` was filed with the intended-stop reason.
    EpisodeClosed,
}

fn events_of(conn: &Connection, id: &str) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(conn, "WHERE worker_session_id = ? ORDER BY seq, rowid", [id])
}

fn last_seq_of(conn: &Connection, id: &str) -> Result<i64, StoreError> {
    Ok(conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM orchestration_events WHERE worker_session_id = ?", [id], |r| r.get(0))?)
}

fn read(conn: &Connection, id: &str) -> Result<Option<CrashRead>, StoreError> {
    let Some(session) = get(conn, id)? else { return Ok(None) };
    Ok(Some(CrashRead { events: events_of(conn, id)?, last_seq: last_seq_of(conn, id)?, session }))
}

fn trigger_after(conn: &Connection, id: &str, seq: i64) -> Result<bool, StoreError> {
    let found = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM orchestration_events WHERE worker_session_id = ? AND seq > ? AND kind IN (?, ?))",
        rusqlite::params![id, seq, CRASH_TRIGGERS[0], CRASH_TRIGGERS[1]],
        |r| r.get::<_, bool>(0),
    )?;
    Ok(found)
}

/// The open episode of a session's log, in log order: the events after the last `session_recovered`, when the latest trigger has no `session_recovered`
/// after it. Position, never `ts` (@decision bcdea586). `None` when there is no trigger or the latest one is already closed.
pub fn open_episode(events: &[OrchestrationEvent]) -> Option<&[OrchestrationEvent]> {
    let trigger = events.iter().rposition(|e| CRASH_TRIGGERS.contains(&e.kind.as_str()))?;
    let recovered = events.iter().rposition(|e| e.kind == "session_recovered");
    if recovered.is_some_and(|recovered| recovered > trigger) {
        return None;
    }
    Some(&events[recovered.map_or(0, |recovered| recovered + 1)..])
}

fn manager_of(session: &Session) -> String {
    session.parent_session_id.clone().unwrap_or_else(|| session.id.clone())
}

fn file(conn: &Connection, session: &Session, kind: &str, detail: Value) -> Result<(), StoreError> {
    let manager = manager_of(session);
    append(
        conn,
        &NewEvent { manager_session_id: &manager, kind, detail, worker_session_id: Some(&session.id), task_id: session.task_id.as_deref() },
    )?;
    Ok(())
}

fn has_role<R: AsRef<str>>(session: &Session, roles: &[R]) -> bool {
    session.role.as_deref().is_some_and(|role| roles.iter().any(|allowed| allowed.as_ref() == role))
}

fn resumable<R: AsRef<str>>(session: &Session, roles: &[R]) -> bool {
    has_role(session, roles) && session.engine_session_id.as_deref().is_some_and(|id| !id.is_empty()) && session.resumability != "dead"
}

/// The one close of an intended stop (TS `recordIntendedStop`), shared by the exit recorder and both durable stop paths. A session of a recoverable role
/// whose episode is open gets one `session_recovered {afterAttempts, reason}` and its crash-loop banner cleared; anything else files nothing, so a second
/// call is a no-op. `afterAttempts` counts the attempts after the last `session_recovered` by POSITION (TS compares `ts`), as the tick does.
/// @decision 586507f1 — the close is conditional on an open episode and is never filed for an unexpected exit: a genuine second crash files a fresh
/// `session_died` after the marker and the cap counts from there.
fn close_open_episode<R: AsRef<str>>(conn: &Connection, session: &Session, roles: &[R]) -> Result<bool, StoreError> {
    if !has_role(session, roles) {
        return Ok(false);
    }
    let events = events_of(conn, &session.id)?;
    let Some(episode) = open_episode(&events) else { return Ok(false) };
    let attempts = episode.iter().filter(|e| e.kind == "session_resume_attempt").count();
    file(conn, session, "session_recovered", json!({ "afterAttempts": attempts, "reason": SESSION_RECOVERED_REASON_INTENDED_STOP }))?;
    if session.last_error.as_deref().is_some_and(|banner| banner.starts_with("[loom:crash-loop]")) {
        set_last_error(conn, &session.id, None)?;
    }
    Ok(true)
}

/// What the exit recorder files for crash recovery, in the transaction of the exit row itself.
#[derive(Debug, Clone)]
pub struct CrashFiling {
    /// The daemon asked for this stop (or is stopping): it is no death, and it closes an open episode.
    pub intended: bool,
    /// The recoverable roles.
    pub roles: Vec<String>,
}

/// The filing itself, inside the caller's transaction, AFTER the exit row is written.
fn file_exit(conn: &Connection, id: &str, filing: &CrashFiling) -> Result<ExitFiled, StoreError> {
    let Some(session) = get(conn, id)? else { return Ok(ExitFiled::Nothing) };
    if filing.intended {
        return Ok(if close_open_episode(conn, &session, &filing.roles)? { ExitFiled::EpisodeClosed } else { ExitFiled::Nothing });
    }
    if !resumable(&session, &filing.roles) || superseded_by_recycle(conn, id)? {
        return Ok(ExitFiled::Nothing);
    }
    file(conn, &session, "session_died", json!({ "role": session.role }))?;
    Ok(ExitFiled::Died)
}

/// [`file_exit`] in a savepoint of the caller's transaction: a filing that fails is logged and undone alone, and the exit row it rides with still
/// commits. TS records an unexpected exit AFTER the exit row is written and swallows its failure (index.ts:755), so a session that is dead is never
/// left marked live by a refused filing. Only a failure of the savepoint statements themselves is an error.
pub(crate) fn file_exit_isolated(conn: &Connection, id: &str, filing: &CrashFiling) -> Result<ExitFiled, StoreError> {
    conn.execute_batch("SAVEPOINT crash_filing")?;
    match file_exit(conn, id, filing) {
        Ok(filed) => {
            conn.execute_batch("RELEASE crash_filing")?;
            Ok(filed)
        }
        Err(error) => {
            tracing::error!(%error, "[crash-recovery-watcher] the exit of {id} could not be filed for recovery");
            conn.execute_batch("ROLLBACK TO crash_filing; RELEASE crash_filing")?;
            Ok(ExitFiled::Nothing)
        }
    }
}

fn record_undelivered_report(
    conn: &Connection,
    manager_id: &str,
    reporting_worker: &str,
    task_id: Option<&str>,
    roles: &[&str],
) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        let Some(manager) = get(tx, manager_id)? else { return Ok(false) };
        if !resumable(&manager, roles) || superseded_by_recycle(tx, manager_id)? {
            return Ok(false);
        }
        if manager.rate_limited_until.as_deref().is_some_and(|until| until > iso_now().as_str()) {
            return Ok(false);
        }
        let detail = json!({ "role": manager.role, "reportingWorker": reporting_worker, "taskId": task_id });
        let manager_session = manager_of(&manager);
        append(
            tx,
            &NewEvent {
                manager_session_id: &manager_session,
                kind: CRASH_TRIGGERS[1],
                detail,
                worker_session_id: Some(&manager.id),
                task_id,
            },
        )?;
        Ok(true)
    })
}

fn file_recovered(conn: &Connection, event: &EventInput, last_seq: i64) -> Result<bool, StoreError> {
    let Some(id) = event.worker_session_id.as_deref() else { return Ok(false) };
    in_tx(conn, |tx| {
        let live = get(tx, id)?.is_some_and(|session| session.process_state == "live");
        if !live || trigger_after(tx, id, last_seq)? {
            return Ok(false);
        }
        append(tx, &event.as_new())?;
        set_last_error(tx, id, None)?;
        Ok(true)
    })
}

fn event_after(conn: &Connection, id: &str, seq: i64) -> Result<bool, StoreError> {
    let found = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM orchestration_events WHERE worker_session_id = ? AND seq > ?)",
        rusqlite::params![id, seq],
        |r| r.get::<_, bool>(0),
    )?;
    Ok(found)
}

/// The attempt-time counterpart of [`file_recovered`]'s guard. Files `event` (the attempt that precedes a resume) only if BOTH hold: the session's row
/// still says `expected_state`, the state the read saw, AND no event for the session has a `seq` above `last_seq`, the highest the read saw. Any other
/// answer means someone (a human resume and stop, a second death) acted on the session after the read, and the judgement no longer describes it.
fn file_attempt(conn: &Connection, event: &EventInput, last_seq: i64, expected_state: &str) -> Result<bool, StoreError> {
    let Some(id) = event.worker_session_id.as_deref() else { return Ok(false) };
    in_tx(conn, |tx| {
        let unchanged = get(tx, id)?.is_some_and(|session| session.process_state == expected_state);
        if !unchanged || event_after(tx, id, last_seq)? {
            return Ok(false);
        }
        append(tx, &event.as_new())?;
        Ok(true)
    })
}

fn file_abandoned(conn: &Connection, event: &EventInput, banner: &str) -> Result<(), StoreError> {
    let Some(id) = event.worker_session_id.as_deref() else { return Ok(()) };
    in_tx(conn, |tx| {
        append(tx, &event.as_new())?;
        set_last_error(tx, id, Some(banner))?;
        Ok(())
    })
}

/// The one producer of `worker_retired`, in ONE transaction (@decision 2f667dc3, 586507f1): the worker's wakes are cancelled, `worker_retired` is filed and an
/// open crash episode is closed as an intended stop, so the watcher never counts a retired worker's later attempts into a false give-up. Used by the human
/// stop, the kill-all walk (live and parked workers) and a start the kill-all refused. A session that is not a worker is left alone. Returns whether a
/// worker was retired.
fn retire_killed(conn: &Connection, id: &str, reason: &str) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        let Some(session) = get(tx, id)? else { return Ok(false) };
        if session.role.as_deref() != Some("worker") {
            return Ok(false);
        }
        let cancelled = crate::wakes::cancel_for_session(tx, id)?;
        let manager = session.parent_session_id.clone().unwrap_or_default();
        let detail = json!({ "reason": reason, "cancelledWakes": cancelled });
        append(
            tx,
            &NewEvent {
                manager_session_id: &manager,
                kind: "worker_retired",
                detail,
                worker_session_id: Some(id),
                task_id: session.task_id.as_deref(),
            },
        )?;
        close_open_episode(tx, &session, &["worker"])?;
        Ok(true)
    })
}

/// The durable stop intent for a session that is not retired (a manager, the Lead): closes its open episode, one transaction. `false` when nothing was open.
fn close_episode_of(conn: &Connection, id: &str, roles: &[String]) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        let Some(session) = get(tx, id)? else { return Ok(false) };
        close_open_episode(tx, &session, roles)
    })
}

/// Deletes the newest `session_resume_attempt` of the session with a `seq` above `last_seq`.
fn unfile_attempt(conn: &Connection, id: &str, last_seq: i64) -> Result<bool, StoreError> {
    let removed = conn.execute(
        "DELETE FROM orchestration_events WHERE seq = (SELECT MAX(seq) FROM orchestration_events \
         WHERE worker_session_id = ?1 AND kind = 'session_resume_attempt' AND seq > ?2)",
        rusqlite::params![id, last_seq],
    )?;
    Ok(removed > 0)
}

impl Store {
    /// [`retire_killed`] for a session id: the retirement of a worker (any caller) and the close of its open crash episode in one transaction.
    pub async fn worker_retire_killed(&self, session_id: String, reason: String) -> Result<bool, StoreError> {
        self.call(move |conn| retire_killed(conn, &session_id, &reason)).await
    }

    /// [`close_episode_of`] for a session id: a stop of a session that is not a worker.
    pub async fn session_close_episode(&self, session_id: String, roles: Vec<String>) -> Result<bool, StoreError> {
        self.call(move |conn| close_episode_of(conn, &session_id, &roles)).await
    }

    /// A session and its events in one read, so a decision made on them cannot straddle a write; `None` when the session is gone.
    pub async fn crash_read(&self, session_id: String) -> Result<Option<CrashRead>, StoreError> {
        self.call(move |conn| read(conn, &session_id)).await
    }

    /// TS `recordUndeliveredReport`: whether a `worker_report_undelivered` trigger was filed for the manager.
    pub async fn crash_record_undelivered_report(
        &self,
        manager_id: String,
        reporting_worker: String,
        task_id: Option<String>,
        roles: Vec<String>,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| {
            record_undelivered_report(
                conn,
                &manager_id,
                &reporting_worker,
                task_id.as_deref(),
                &roles.iter().map(String::as_str).collect::<Vec<_>>(),
            )
        })
        .await
    }

    /// Files `session_recovered` and clears the banner in one transaction, unless the session is no longer live or a trigger newer than `last_seq`
    /// exists. Returns whether it was filed.
    pub async fn crash_file_recovered(&self, event: EventInput, last_seq: i64) -> Result<bool, StoreError> {
        self.call(move |conn| file_recovered(conn, &event, last_seq)).await
    }

    /// Files the attempt event of a resume only if the session still says `expected_state` and no event for it is newer than `last_seq` (see
    /// [`file_attempt`]). Returns whether it was filed; `false` means the resume must not go ahead.
    pub async fn crash_file_attempt(&self, event: EventInput, last_seq: i64, expected_state: String) -> Result<bool, StoreError> {
        self.call(move |conn| file_attempt(conn, &event, last_seq, &expected_state)).await
    }

    /// Takes back the newest attempt event of the session filed after `last_seq`: a resume that never began (the pause or a kill-all refused it at its
    /// claim) is not a crash the cap should count. Returns whether one was removed.
    pub async fn crash_unfile_attempt(&self, session_id: String, last_seq: i64) -> Result<bool, StoreError> {
        self.call(move |conn| unfile_attempt(conn, &session_id, last_seq)).await
    }

    /// Files `session_recovery_abandoned` and sets the banner in one transaction.
    pub async fn crash_file_abandoned(&self, event: EventInput, banner: String) -> Result<(), StoreError> {
        self.call(move |conn| file_abandoned(conn, &event, &banner)).await
    }
}

#[cfg(test)]
mod tests;

//! What an exiting session leaves on the rails: archived, or kept visible with a banner.
//!
//! TS: `SessionService.archiveOnExit` (service.ts:21054-21091), called from `onExit` (index.ts:717) after the exit row and the spawn-failure write
//! (`onPtyExit`, index.ts:685), for every row whose role is not `run`. It is the LAST step of the exit write here, in a savepoint inside the exit
//! row's transaction: a reader never sees an exited session that is neither archived nor bannered, and an archive that fails rolls back only
//! itself (TS commits the exit row first, so a throw in `archiveOnExit` leaves the row exited and unarchived).
//! @decision 6cd3ce9e — a manager/platform that exits with live workers is NOT archived: it stays visible and resumable with an orphaned-fleet
//! event and banner. @decision e6277d9c — a parked worker is NOT archived: it stays on its manager's rail.

use rusqlite::Connection;
use serde_json::json;

use crate::events::{append, NewEvent};
use crate::repo::best_effort;
use crate::session_archive::archive_row;
use crate::session_lists::{self, workers};
use crate::session_parked::is_worker_parked;
use crate::session_write::set_last_error;
use crate::time::iso_now;
use crate::StoreError;

#[cfg(test)]
mod tests;

/// Runs [`archive_on_exit`] best-effort in its own savepoint: a failure (also one AFTER a first archive write) undoes the whole archive (no event,
/// banner, stamp or purge survives) and the exit transaction carries on.
pub(crate) fn archive_on_exit_isolated(conn: &Connection, id: &str) -> Result<(), StoreError> {
    let what = format!("the archive on exit of {id} failed; the session stays exited and unarchived");
    best_effort(conn, "exit_archive", &what, |conn| archive_on_exit(conn, id))
}

/// A session the store does not hold, and a `run` session (finalized and collected by its own exit), are left alone.
fn archive_on_exit(conn: &Connection, id: &str) -> Result<(), StoreError> {
    let Some(session) = session_lists::get(conn, id)? else { return Ok(()) };
    match session.role.as_deref() {
        Some("run") => return Ok(()),
        Some(role @ ("manager" | "platform")) => {
            let live: Vec<String> = workers(conn, id)?.into_iter().filter(|w| w.process_state == "live").map(|w| w.id).collect();
            if !live.is_empty() {
                return keep_visible(conn, id, role, session.parent_session_id.as_deref(), &live);
            }
        }
        Some("worker") if is_worker_parked(conn, id)? => return Ok(()),
        _ => {}
    }
    archive_row(conn, id, &iso_now())?;
    Ok(())
}

/// The event is filed with the exited session as its subject and its own parent (else itself) as the manager, as `session_died` is, so the
/// session's own event feed finds it whatever its role.
fn keep_visible(conn: &Connection, id: &str, role: &str, parent: Option<&str>, live: &[String]) -> Result<(), StoreError> {
    append(
        conn,
        &NewEvent {
            manager_session_id: parent.unwrap_or(id),
            worker_session_id: Some(id),
            task_id: None,
            kind: "manager_exited_with_live_workers",
            detail: json!({"count": live.len(), "workerIds": live}),
        },
    )?;
    let banner = format!(
        "[loom:orphaned-fleet] This {role} exited while {} worker(s)/child session(s) were still live — they are now parentless. Resume this session \
         (it will re-adopt them), or start a manager for this project and have the Platform Lead (session_adopt_orphaned_workers) or the owner \
         (POST /api/sessions/{id}/adopt-orphaned-workers) hand them to it. Loom did NOT auto-archive so this stays visible.",
        live.len()
    );
    set_last_error(conn, id, Some(&banner))?;
    Ok(())
}

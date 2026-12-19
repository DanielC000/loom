//! A recycled seat's lineage: the successor link, the durable markers that survive a restart, and moving what the old
//! session owned onto the new one.
//!
//! TS: db.ts 8958 to 9189 (`reparentLiveWorkers` to `finishHaltedRecyclePending`, `countLiveScheduledManagers`,
//! `countLiveAuditors`). The TS `notifySessionChanged` and `notifyQuestionsChanged` calls are the caller's: a move returns
//! the ids it moved and a question count, and the caller emits after the write.
//!
//! Two durable markers make a recycle recoverable: `recycle_settle_pending_for` on the predecessor, set in the same
//! transaction as the successor row (decision 08c81809), and `halted_recycle_pending_for`, set in the same transaction as
//! the reparent of a halted recycle and cleared with its completion event (decision 54434e27). Setting either any later
//! leaves a crash-sized gap in which nothing durable says the lineage still owes its completion.

use loom_contract::session::Session;
use rusqlite::{Connection, OptionalExtension};

use crate::events::{append, EventInput};
use crate::repo::{changed, exists, in_tx, query_all};
use crate::session_lifecycle::insert_session;
use crate::session_nudge::move_pending_owner_message;
use crate::session_parked::is_worker_parked;
use crate::{sessions, Store, StoreError};

/// A predecessor still carrying a marker, and the successor the marker names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingLineage {
    pub predecessor_id: String,
    pub fresh_id: String,
}

/// What a halted-recycle reparent moved, for the caller's refreshes: the children (session-changed for each), how many
/// questions (the inbox is refreshed when above zero), whether the successor's link was cut and whether an open owner
/// message moved (session-changed for the successor and the predecessor).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HaltedReparent {
    pub children: Vec<String>,
    pub questions_moved: usize,
    pub link_cut: bool,
    pub owner_message_moved: bool,
}

/// Moves the sessions parented to `old` onto `new` and returns their ids. Read and update are one transaction's worth of
/// work, so two callers can never both be told they moved the same child.
fn move_children(conn: &Connection, old: &str, new: &str, live_only: bool) -> Result<Vec<String>, StoreError> {
    let live = if live_only { " AND process_state = 'live'" } else { "" };
    let ids = query_all(conn, &format!("SELECT id FROM sessions WHERE parent_session_id = ?{live}"), [old], |r| r.get(0))?;
    conn.execute(&format!("UPDATE sessions SET parent_session_id = ? WHERE parent_session_id = ?{live}"), [new, old])?;
    Ok(ids)
}

/// The workers still live across a recycle, so the fleet survives the handoff, and the PARKED ones (exited by design, still the manager's; decision
/// e6277d9c). `parent_session_id` is then a routing target, not provenance (card af87a9ff); `event_reads::dispatcher_session_ids` is the historical read.
pub(crate) fn reparent_live_workers(conn: &Connection, old_manager_id: &str, new_manager_id: &str) -> Result<Vec<String>, StoreError> {
    in_tx(conn, |tx| {
        let candidates = query_all(
            tx,
            "SELECT id, process_state FROM sessions WHERE parent_session_id = ? AND (process_state = 'live' OR (role = 'worker' AND archived_at IS NULL))",
            [old_manager_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )?;
        let mut moved = Vec::new();
        for (id, state) in candidates {
            if state == "live" || is_worker_parked(tx, &id)? {
                tx.execute("UPDATE sessions SET parent_session_id = ? WHERE id = ?", [new_manager_id, id.as_str()])?;
                moved.push(id);
            }
        }
        Ok(moved)
    })
}

/// Every child, whatever its state: the boot reconcile, where nothing is live yet and a crash-recovery pass may already
/// have flipped every session to exited (decision 08c81809).
pub(crate) fn reparent_all_children(conn: &Connection, old_manager_id: &str, new_manager_id: &str) -> Result<Vec<String>, StoreError> {
    in_tx(conn, |tx| move_children(tx, old_manager_id, new_manager_id, false))
}

/// Repairs one worker's stale parent on demand. The caller has verified ownership; this checks nothing.
pub(crate) fn relink_worker_to_manager(conn: &Connection, worker_id: &str, new_manager_id: &str) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET parent_session_id = ? WHERE id = ?", [new_manager_id, worker_id])
}

/// `table.column` is only ever one of the literals below, never caller text.
fn move_rows(conn: &Connection, table: &str, column: &str, old: &str, new: &str) -> Result<usize, StoreError> {
    Ok(conn.execute(&format!("UPDATE {table} SET {column} = ? WHERE {column} = ?"), [new, old])?)
}

/// The successor inherits the scheduled nudges, so a due wake cannot zombie the retired session.
pub(crate) fn reparent_wakes(conn: &Connection, old: &str, new: &str) -> Result<usize, StoreError> {
    move_rows(conn, "wakes", "session_id", old, new)
}

/// Every state, unconditionally, and ONLY `session_id`: `filed_by_session_id` is the filer and never moves (decision 8701bdbb).
pub(crate) fn reparent_questions(conn: &Connection, old: &str, new: &str) -> Result<usize, StoreError> {
    move_rows(conn, "questions", "session_id", old, new)
}

/// A wake-mode trigger's fixed target; without this it resumes the predecessor forever and `resume()` refuses that (card df9d1c71).
pub(crate) fn reparent_event_trigger_targets(conn: &Connection, old: &str, new: &str) -> Result<usize, StoreError> {
    move_rows(conn, "event_triggers", "target_session_id", old, new)
}

/// `poll_jobs` predates the other two and never adopted their column name.
pub(crate) fn reparent_poll_job_targets(conn: &Connection, old: &str, new: &str) -> Result<usize, StoreError> {
    move_rows(conn, "poll_jobs", "session_id", old, new)
}

pub(crate) fn reparent_webhook_targets(conn: &Connection, old: &str, new: &str) -> Result<usize, StoreError> {
    move_rows(conn, "webhook_endpoints", "target_session_id", old, new)
}

/// True once a successor row points back at the session: `resume()` refuses a superseded session from every path.
pub(crate) fn has_successor(conn: &Connection, session_id: &str) -> Result<bool, StoreError> {
    exists(conn, "SELECT 1 FROM sessions WHERE recycled_from = ? LIMIT 1", [session_id])
}

/// The successor row. "Newest wins" with `rowid` as the total-order tiebreak (two minted in one millisecond), as defense in
/// depth for a lineage that forked before the service's `hasSuccessor` guards existed.
pub(crate) fn get_successor(conn: &Connection, session_id: &str) -> Result<Option<Session>, StoreError> {
    Ok(sessions::query(conn, "recycled_from = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", [session_id])?.into_iter().next())
}

/// Inserts the successor and stamps the settle marker on the predecessor in one transaction. The service's `hasSuccessor`
/// guard is what keeps a lineage from forking; this does not check it.
pub(crate) fn insert_recycle_successor(conn: &Connection, fresh: &Session, predecessor_id: &str) -> Result<(), StoreError> {
    in_tx(conn, |tx| {
        insert_session(tx, fresh)?;
        tx.execute("UPDATE sessions SET recycle_settle_pending_for = ? WHERE id = ?", [fresh.id.as_str(), predecessor_id])?;
        Ok(())
    })
}

const CLEAR_SETTLE: &str = "UPDATE sessions SET recycle_settle_pending_for = NULL WHERE id = ?";

/// A no-op when already clear. Called only after every step that can throw has succeeded (decision 08c81809).
pub(crate) fn clear_recycle_settle_pending(conn: &Connection, predecessor_id: &str) -> Result<bool, StoreError> {
    changed(conn, CLEAR_SETTLE, [predecessor_id])
}

/// The settle twin of `finish_halted_recycle_pending`: the completion event and the marker clear in one transaction, so a failed clear leaves no event
/// for the next boot's retry to file a second time.
pub(crate) fn finish_recycle_settle_pending(conn: &Connection, predecessor_id: &str, event: &EventInput) -> Result<(), StoreError> {
    append_and_clear(conn, CLEAR_SETTLE, predecessor_id, event)
}

fn append_and_clear(conn: &Connection, clear_sql: &str, predecessor_id: &str, event: &EventInput) -> Result<(), StoreError> {
    in_tx(conn, |tx| {
        append(tx, &event.as_new())?;
        tx.execute(clear_sql, [predecessor_id])?;
        Ok(())
    })
}

fn pending(conn: &Connection, column: &str) -> Result<Vec<PendingLineage>, StoreError> {
    query_all(conn, &format!("SELECT id, {column} FROM sessions WHERE {column} IS NOT NULL"), [], |r| {
        Ok(PendingLineage { predecessor_id: r.get(0)?, fresh_id: r.get(1)? })
    })
}

/// Read once at boot, before either boot-resume path computes its set. Rare: zero or one row.
pub(crate) fn list_recycle_settle_pending(conn: &Connection) -> Result<Vec<PendingLineage>, StoreError> {
    pending(conn, "recycle_settle_pending_for")
}

/// Undoes a halted recycle's link and moves everything back onto the predecessor, and stamps the halted marker, in one
/// transaction (decision 54434e27). The link is cut only if it still names this predecessor. Idempotent: a boot-reconcile
/// continuation after a crash moves zero rows the second time.
pub(crate) fn reparent_halted_recycle_lineage(
    conn: &Connection,
    fresh_id: &str,
    predecessor_id: &str,
) -> Result<HaltedReparent, StoreError> {
    in_tx(conn, |tx| {
        let link: Option<Option<String>> =
            tx.query_row("SELECT recycled_from FROM sessions WHERE id = ?", [fresh_id], |r| r.get(0)).optional()?;
        let link_cut = link.flatten().as_deref() == Some(predecessor_id);
        if link_cut {
            tx.execute("UPDATE sessions SET recycled_from = NULL WHERE id = ?", [fresh_id])?;
        }
        let children = move_children(tx, fresh_id, predecessor_id, false)?;
        reparent_wakes(tx, fresh_id, predecessor_id)?;
        let questions_moved = reparent_questions(tx, fresh_id, predecessor_id)?;
        reparent_event_trigger_targets(tx, fresh_id, predecessor_id)?;
        reparent_poll_job_targets(tx, fresh_id, predecessor_id)?;
        reparent_webhook_targets(tx, fresh_id, predecessor_id)?;
        let owner_message_moved = move_pending_owner_message(tx, fresh_id, predecessor_id)?;
        tx.execute("UPDATE sessions SET halted_recycle_pending_for = ? WHERE id = ?", [fresh_id, predecessor_id])?;
        Ok(HaltedReparent { children, questions_moved, link_cut, owner_message_moved })
    })
}

const CLEAR_HALTED: &str = "UPDATE sessions SET halted_recycle_pending_for = NULL WHERE id = ?";

/// Called only as the last step of a lineage's completion, never on a throw (decision 54434e27).
pub(crate) fn clear_halted_recycle_pending(conn: &Connection, predecessor_id: &str) -> Result<bool, StoreError> {
    changed(conn, CLEAR_HALTED, [predecessor_id])
}

/// Read once at boot, before the event-kind-driven discovery loop: once the reparent has nulled `recycled_from`,
/// `has_successor` reads false and that loop can no longer find this lineage.
pub(crate) fn list_halted_recycle_pending(conn: &Connection) -> Result<Vec<PendingLineage>, StoreError> {
    pending(conn, "halted_recycle_pending_for")
}

/// Appends the completion event and clears the marker in one transaction: two statements used to leave a committed event
/// with the marker still set, duplicating it on retry. The caller clears the marker alone when an event for this
/// (predecessor, successor) pair already exists.
pub(crate) fn finish_halted_recycle_pending(conn: &Connection, predecessor_id: &str, event: &EventInput) -> Result<(), StoreError> {
    append_and_clear(conn, CLEAR_HALTED, predecessor_id, event)
}

/// Live managers a scheduler spawned: its own manager-cap gate. A standing manager (`scheduled_spawn = 0`) shares the role
/// but never counts, or a standing fleet would starve every cadence (card 53edd8d5).
pub(crate) fn count_live_scheduled_managers(conn: &Connection) -> Result<i64, StoreError> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM sessions WHERE role = 'manager' AND scheduled_spawn = 1 AND process_state = 'live'",
        [],
        |r| r.get(0),
    )?)
}

pub(crate) fn count_live_auditors(conn: &Connection) -> Result<i64, StoreError> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM sessions WHERE role IN ('auditor', 'workspace-auditor') AND process_state = 'live'",
        [],
        |r| r.get(0),
    )?)
}

/// What a session still owns, by id, for the halt event's stranded lists (TS `listWakesForSession`, `listQuestionsForSession`).
fn owned_ids(conn: &Connection, table: &str, order: &str, session_id: &str) -> Result<Vec<String>, StoreError> {
    query_all(conn, &format!("SELECT id FROM {table} WHERE session_id = ? ORDER BY {order}"), [session_id], |r| r.get(0))
}

impl Store {
    pub async fn wake_ids_for_session(&self, session_id: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| owned_ids(conn, "wakes", "wake_at", &session_id)).await
    }

    pub async fn question_ids_for_session(&self, session_id: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| owned_ids(conn, "questions", "created_at DESC", &session_id)).await
    }

    pub async fn session_reparent_live_workers(&self, old_manager_id: String, new_manager_id: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| reparent_live_workers(conn, &old_manager_id, &new_manager_id)).await
    }

    pub async fn session_reparent_all_children(&self, old_manager_id: String, new_manager_id: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| reparent_all_children(conn, &old_manager_id, &new_manager_id)).await
    }

    pub async fn session_relink_worker_to_manager(&self, worker_id: String, new_manager_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| relink_worker_to_manager(conn, &worker_id, &new_manager_id)).await
    }

    pub async fn recycle_reparent_wakes(&self, old: String, new: String) -> Result<usize, StoreError> {
        self.call(move |conn| reparent_wakes(conn, &old, &new)).await
    }

    pub async fn recycle_reparent_questions(&self, old: String, new: String) -> Result<usize, StoreError> {
        self.call(move |conn| reparent_questions(conn, &old, &new)).await
    }

    pub async fn recycle_reparent_event_trigger_targets(&self, old: String, new: String) -> Result<usize, StoreError> {
        self.call(move |conn| reparent_event_trigger_targets(conn, &old, &new)).await
    }

    pub async fn recycle_reparent_poll_job_targets(&self, old: String, new: String) -> Result<usize, StoreError> {
        self.call(move |conn| reparent_poll_job_targets(conn, &old, &new)).await
    }

    pub async fn recycle_reparent_webhook_targets(&self, old: String, new: String) -> Result<usize, StoreError> {
        self.call(move |conn| reparent_webhook_targets(conn, &old, &new)).await
    }

    pub async fn session_has_successor(&self, session_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| has_successor(conn, &session_id)).await
    }

    /// True when a successor other than `except_id` points back at the session: a later recycle superseded it, whatever became of `except_id`.
    /// The `id != ?` exclusion is defensive: every writer of a retirement cuts `except_id`'s link first, so it is never linked here. It only keeps a pair whose own
    /// successor was re-linked by hand from superseding itself.
    pub async fn session_has_successor_other_than(&self, session_id: String, except_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| exists(conn, "SELECT 1 FROM sessions WHERE recycled_from = ? AND id != ? LIMIT 1", [session_id, except_id]))
            .await
    }

    pub async fn session_successor(&self, session_id: String) -> Result<Option<Session>, StoreError> {
        self.call(move |conn| get_successor(conn, &session_id)).await
    }

    pub async fn session_insert_recycle_successor(&self, fresh: Session, predecessor_id: String) -> Result<(), StoreError> {
        self.call(move |conn| insert_recycle_successor(conn, &fresh, &predecessor_id)).await
    }

    pub async fn recycle_clear_settle_pending(&self, predecessor_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| clear_recycle_settle_pending(conn, &predecessor_id)).await
    }

    pub async fn recycle_finish_settle_pending(&self, predecessor_id: String, event: EventInput) -> Result<(), StoreError> {
        self.call(move |conn| finish_recycle_settle_pending(conn, &predecessor_id, &event)).await
    }

    pub async fn recycle_list_settle_pending(&self) -> Result<Vec<PendingLineage>, StoreError> {
        self.call(list_recycle_settle_pending).await
    }

    pub async fn recycle_reparent_halted_lineage(&self, fresh_id: String, predecessor_id: String) -> Result<HaltedReparent, StoreError> {
        self.call(move |conn| reparent_halted_recycle_lineage(conn, &fresh_id, &predecessor_id)).await
    }

    pub async fn recycle_clear_halted_pending(&self, predecessor_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| clear_halted_recycle_pending(conn, &predecessor_id)).await
    }

    pub async fn recycle_list_halted_pending(&self) -> Result<Vec<PendingLineage>, StoreError> {
        self.call(list_halted_recycle_pending).await
    }

    pub async fn recycle_finish_halted_pending(&self, predecessor_id: String, event: EventInput) -> Result<(), StoreError> {
        self.call(move |conn| finish_halted_recycle_pending(conn, &predecessor_id, &event)).await
    }

    pub async fn count_live_scheduled_managers(&self) -> Result<i64, StoreError> {
        self.call(count_live_scheduled_managers).await
    }

    pub async fn count_live_auditors(&self) -> Result<i64, StoreError> {
        self.call(count_live_auditors).await
    }
}

#[cfg(test)]
mod tests;

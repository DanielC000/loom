//! The watchdog state kept on a session row: idle nudges, context-recycle nudges and the open pending-owner-message
//! episode.
//!
//! TS: `getIdleNudgeState` to `resetIdleNudgeState`, `getPendingOwnerMessage` to `mergePendingOwnerMessage` and
//! `getContextNudgeState` to `recordContextNudge` (db.ts 8553 to 8700). A setter that notifies in TS returns whether it
//! changed a row (see `session_write.rs`). The counters and first-wins columns are one SQL statement each, so concurrent
//! callers never lose an update; the two episode moves read and write inside one transaction.

use rusqlite::{params, Connection, OptionalExtension};

use crate::repo::{changed, in_tx};
use crate::time::millis_from_iso;
use crate::{Store, StoreError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdleNudgeState {
    pub policy: String,
    pub snooze_until: Option<String>,
    pub last_idle_nudge_at: Option<String>,
    pub unanswered: i64,
    pub idle_disposition_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextNudgeState {
    pub policy: String,
    pub last_context_nudge_at: Option<String>,
    pub unanswered: i64,
}

/// The owner message that has not been handled yet: the FIRST one's excerpt and time, and how many have landed since.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingOwnerMessage {
    pub excerpt: String,
    pub at: Option<String>,
    pub count: i64,
}

pub(crate) fn idle_nudge_state(conn: &Connection, id: &str) -> Result<Option<IdleNudgeState>, StoreError> {
    Ok(conn
        .query_row(
            "SELECT idle_nudge_policy, idle_nudge_snooze_until, last_idle_nudge_at, idle_nudge_unanswered, idle_disposition_at
             FROM sessions WHERE id = ?",
            [id],
            |r| {
                Ok(IdleNudgeState {
                    policy: r.get::<_, Option<String>>(0)?.unwrap_or_else(|| "watching".into()),
                    snooze_until: r.get(1)?,
                    last_idle_nudge_at: r.get(2)?,
                    unanswered: r.get::<_, Option<i64>>(3)?.unwrap_or(0),
                    idle_disposition_at: r.get(4)?,
                })
            },
        )
        .optional()?)
}

/// `snooze_until` is the silence deadline of a `snoozed` policy; the other policies pass `None`.
pub(crate) fn set_idle_nudge_policy(conn: &Connection, id: &str, policy: &str, snooze_until: Option<&str>) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET idle_nudge_policy = ?, idle_nudge_snooze_until = ? WHERE id = ?", params![policy, snooze_until, id])
}

pub(crate) fn record_idle_nudge(conn: &Connection, id: &str, at: &str) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET last_idle_nudge_at = ?, idle_nudge_unanswered = idle_nudge_unanswered + 1 WHERE id = ?",
        params![at, id],
    )
}

/// The manager's own latest `idle_report` disposition. Deliberately apart from [`record_idle_nudge`]: that pair paces
/// re-nudges and reads as "a nudge was sent", a different fact (card 86c9bdbd).
pub(crate) fn stamp_idle_disposition_at(conn: &Connection, id: &str, at: &str) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET idle_disposition_at = ? WHERE id = ?", params![at, id])
}

pub(crate) fn reset_idle_nudge_state(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET idle_nudge_policy = 'watching', idle_nudge_snooze_until = NULL, idle_nudge_unanswered = 0 WHERE id = ?",
        [id],
    )
}

/// `None` when no episode is open, which is also when the stored excerpt is empty.
pub(crate) fn pending_owner_message(conn: &Connection, id: &str) -> Result<Option<PendingOwnerMessage>, StoreError> {
    let found = conn
        .query_row(
            "SELECT pending_owner_msg_excerpt, pending_owner_msg_at, pending_owner_msg_count FROM sessions WHERE id = ?",
            [id],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<i64>>(2)?)),
        )
        .optional()?;
    Ok(found.and_then(|(excerpt, at, count)| {
        excerpt.filter(|e| !e.is_empty()).map(|excerpt| PendingOwnerMessage { excerpt, at, count: count.unwrap_or(1) })
    }))
}

/// First message wins: an open episode keeps its excerpt and time and only the count grows, so a later "ok" never
/// replaces the real ask. `excerpt` arrives already bounded by the caller and is never logged here.
pub(crate) fn record_pending_owner_message(conn: &Connection, id: &str, excerpt: &str, at: &str) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET
           pending_owner_msg_excerpt = COALESCE(pending_owner_msg_excerpt, ?),
           pending_owner_msg_at = COALESCE(pending_owner_msg_at, ?),
           pending_owner_msg_count = pending_owner_msg_count + 1
         WHERE id = ?",
        params![excerpt, at, id],
    )
}

pub(crate) fn clear_pending_owner_message(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET pending_owner_msg_excerpt = NULL, pending_owner_msg_at = NULL, pending_owner_msg_count = 0 WHERE id = ?",
        [id],
    )
}

fn write_pending_owner_message(conn: &Connection, id: &str, excerpt: &str, at: Option<&str>, count: i64) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET pending_owner_msg_excerpt = ?, pending_owner_msg_at = ?, pending_owner_msg_count = ? WHERE id = ?",
        params![excerpt, at, count, id],
    )
}

/// Moves an open episode from a retiring session to its successor, overwriting whatever the successor held, then clears
/// the source so a reverse move can never read a stale duplicate. True when an episode moved.
pub(crate) fn reparent_pending_owner_message(conn: &Connection, old_id: &str, new_id: &str) -> Result<bool, StoreError> {
    in_tx(conn, |tx| move_pending_owner_message(tx, old_id, new_id))
}

/// [`reparent_pending_owner_message`] for a caller that already holds the transaction.
pub(crate) fn move_pending_owner_message(conn: &Connection, old_id: &str, new_id: &str) -> Result<bool, StoreError> {
    let Some(pending) = pending_owner_message(conn, old_id)? else { return Ok(false) };
    write_pending_owner_message(conn, new_id, &pending.excerpt, pending.at.as_deref(), pending.count)?;
    clear_pending_owner_message(conn, old_id)?;
    Ok(true)
}

/// The merge-aware twin, for adopting an orphan into a LIVE manager that may hold its own episode: keeps the EARLIER
/// episode's excerpt and time and sums the counts, so first-message-wins survives (card 788ed7f4). A time that does not
/// parse never counts as earlier, as with JavaScript's `NaN` comparison. True when an episode moved.
pub(crate) fn merge_pending_owner_message(conn: &Connection, old_id: &str, new_id: &str) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        let Some(pending) = pending_owner_message(tx, old_id)? else { return Ok(false) };
        match pending_owner_message(tx, new_id)? {
            None => {
                write_pending_owner_message(tx, new_id, &pending.excerpt, pending.at.as_deref(), pending.count)?;
            }
            Some(target) => {
                let earlier = |a: &Option<String>| a.as_deref().and_then(millis_from_iso);
                let pending_first = matches!((earlier(&pending.at), earlier(&target.at)), (Some(p), Some(t)) if p < t);
                let keep = if pending_first { &pending } else { &target };
                write_pending_owner_message(tx, new_id, &keep.excerpt, keep.at.as_deref(), pending.count + target.count)?;
            }
        }
        clear_pending_owner_message(tx, old_id)?;
        Ok(true)
    })
}

pub(crate) fn context_nudge_state(conn: &Connection, id: &str) -> Result<Option<ContextNudgeState>, StoreError> {
    Ok(conn
        .query_row("SELECT context_nudge_policy, last_context_nudge_at, context_nudge_unanswered FROM sessions WHERE id = ?", [id], |r| {
            Ok(ContextNudgeState {
                policy: r.get::<_, Option<String>>(0)?.unwrap_or_else(|| "watching".into()),
                last_context_nudge_at: r.get(1)?,
                unanswered: r.get::<_, Option<i64>>(2)?.unwrap_or(0),
            })
        })
        .optional()?)
}

/// `escalated` is the once-per-session gate that stops further nudges.
pub(crate) fn set_context_nudge_policy(conn: &Connection, id: &str, policy: &str) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET context_nudge_policy = ? WHERE id = ?", params![policy, id])
}

pub(crate) fn record_context_nudge(conn: &Connection, id: &str, at: &str) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET last_context_nudge_at = ?, context_nudge_unanswered = context_nudge_unanswered + 1 WHERE id = ?",
        params![at, id],
    )
}

impl Store {
    pub async fn session_idle_nudge_state(&self, id: String) -> Result<Option<IdleNudgeState>, StoreError> {
        self.call(move |conn| idle_nudge_state(conn, &id)).await
    }

    pub async fn session_set_idle_nudge_policy(
        &self,
        id: String,
        policy: String,
        snooze_until: Option<String>,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| set_idle_nudge_policy(conn, &id, &policy, snooze_until.as_deref())).await
    }

    pub async fn session_record_idle_nudge(&self, id: String, at: String) -> Result<bool, StoreError> {
        self.call(move |conn| record_idle_nudge(conn, &id, &at)).await
    }

    pub async fn session_stamp_idle_disposition_at(&self, id: String, at: String) -> Result<bool, StoreError> {
        self.call(move |conn| stamp_idle_disposition_at(conn, &id, &at)).await
    }

    pub async fn session_reset_idle_nudge_state(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| reset_idle_nudge_state(conn, &id)).await
    }

    pub async fn session_pending_owner_message(&self, id: String) -> Result<Option<PendingOwnerMessage>, StoreError> {
        self.call(move |conn| pending_owner_message(conn, &id)).await
    }

    pub async fn session_record_pending_owner_message(&self, id: String, excerpt: String, at: String) -> Result<bool, StoreError> {
        self.call(move |conn| record_pending_owner_message(conn, &id, &excerpt, &at)).await
    }

    pub async fn session_clear_pending_owner_message(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| clear_pending_owner_message(conn, &id)).await
    }

    pub async fn session_reparent_pending_owner_message(&self, old_id: String, new_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| reparent_pending_owner_message(conn, &old_id, &new_id)).await
    }

    pub async fn session_merge_pending_owner_message(&self, old_id: String, new_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| merge_pending_owner_message(conn, &old_id, &new_id)).await
    }

    pub async fn session_context_nudge_state(&self, id: String) -> Result<Option<ContextNudgeState>, StoreError> {
        self.call(move |conn| context_nudge_state(conn, &id)).await
    }

    pub async fn session_set_context_nudge_policy(&self, id: String, policy: String) -> Result<bool, StoreError> {
        self.call(move |conn| set_context_nudge_policy(conn, &id, &policy)).await
    }

    pub async fn session_record_context_nudge(&self, id: String, at: String) -> Result<bool, StoreError> {
        self.call(move |conn| record_context_nudge(conn, &id, &at)).await
    }
}

#[cfg(test)]
mod tests;

//! A session's usage-limit park, its give-up deadline and loop-breaker counters, and the terminal context-exhaustion mark.
//!
//! TS: `setRateLimitedUntil` to `clearRateLimit` and `setContextExhausted`, `clearContextExhaustedOnResume` (db.ts 8425 to
//! 8550). As in `session_write.rs`, a setter that notifies in TS returns whether it changed a row; the loop-breaker
//! bookkeeping never notified and returns nothing.

use loom_contract::iso_date::{iso_from_millis, parse_iso_ms};
use loom_contract::session::Session;
use rusqlite::{params, Connection, OptionalExtension};

use crate::repo::changed;
use crate::time::iso_now;
use crate::{sessions, Store, StoreError};

/// The fixed prefix of every `last_error` the context-exhaustion detectors write: the resume clear keys on it.
const CONTEXT_EXHAUSTED_PREFIX: &str = "Context exhausted";

/// Raw bookkeeping of the re-cap loop breaker, never part of the session row the web sees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoopBreakerState {
    pub last_cap_at: Option<String>,
    pub recap_count: i64,
    pub last_resumed_at: Option<String>,
}

pub(crate) fn set_rate_limited_until(
    conn: &Connection,
    id: &str,
    until: Option<&str>,
    last_error: Option<&str>,
) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET rate_limited_until = ?, last_error = ?, last_activity = ? WHERE id = ?",
        params![until, last_error, iso_now(), id],
    )
}

/// The give-up deadline a park must carry: the episode's first-armed deadline (`existing`, else `candidate`), raised only as far as `until + grace`
/// requires. The watcher keeps a deadline while the resumed turn is busy, so one before `until + grace` bails a park that should have resumed. The
/// candidate is never maxed into an existing deadline: a re-cap does not push the give-up out. No parsable `until` is no floor; a grace that is not
/// finite still floors at `until`. Never earlier than `existing`.
pub fn clamp_rate_limit_deadline(existing: Option<&str>, candidate: &str, until: Option<&str>, grace_ms: f64) -> String {
    let base = existing.unwrap_or(candidate);
    let Some(until_ms) = until.and_then(parse_iso_ms) else { return base.to_owned() };
    let floor = until_ms + if grace_ms.is_finite() { grace_ms } else { 0.0 };
    match parse_iso_ms(base) {
        Some(base_ms) if floor > base_ms => iso_from_millis(floor as i64),
        _ => base.to_owned(),
    }
}

/// The one writer of a deadline for a park: read, clamp and write in one call. Returns the stored deadline, `None` for an unknown session.
pub(crate) fn arm_rate_limit_deadline(
    conn: &Connection,
    id: &str,
    candidate: &str,
    until: Option<&str>,
    grace_ms: f64,
) -> Result<Option<String>, StoreError> {
    let Some(existing) = deadline_of(conn, id)? else { return Ok(None) };
    let next = clamp_rate_limit_deadline(existing.as_deref(), candidate, until, grace_ms);
    conn.execute("UPDATE sessions SET rate_limit_deadline = ? WHERE id = ?", params![next, id])?;
    Ok(Some(next))
}

/// The late-resume writer: stores `max(existing, new_deadline)` and never shortens. Returns the stored deadline, `None` for an unknown session AND for a
/// session with no deadline: a NULL deadline means the episode was ended (a human clear lands between the watcher's snapshot and this write), and writing one
/// would re-arm it, so a busy turn the human resumed would then be bailed. @decision 39df0ffa
pub(crate) fn rebase_rate_limit_deadline_on_late_resume(
    conn: &Connection,
    id: &str,
    new_deadline: &str,
) -> Result<Option<String>, StoreError> {
    let Some(Some(existing)) = deadline_of(conn, id)? else { return Ok(None) };
    let later_than_new = parse_iso_ms(&existing).zip(parse_iso_ms(new_deadline)).is_some_and(|(old, new)| old > new);
    let next = if later_than_new { existing } else { new_deadline.to_owned() };
    conn.execute("UPDATE sessions SET rate_limit_deadline = ? WHERE id = ?", params![next, id])?;
    Ok(Some(next))
}

/// The outer `Option` is whether the session exists.
fn deadline_of(conn: &Connection, id: &str) -> Result<Option<Option<String>>, StoreError> {
    Ok(conn.query_row("SELECT rate_limit_deadline FROM sessions WHERE id = ?", [id], |r| r.get(0)).optional()?)
}

pub(crate) fn clear_rate_limit_deadline(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET rate_limit_deadline = NULL WHERE id = ?", [id])
}

/// Ends an episode the watcher saw recover, unless a cap landed since: the deadline is cleared only while no park is set, and the loop-breaker counters
/// only while no park is set AND the cap instant is still the one the watcher read (a cap writes its instant before its park, so the second guard
/// covers the gap between them). A cap's later writes re-arm the deadline, so clearing it in that gap strands nothing. True only when both writes
/// matched, so the caller files a recovery only for an episode it really ended (@decision b9352b96).
pub(crate) fn end_rate_limit_episode(conn: &Connection, id: &str, expected_cap_at: Option<&str>) -> Result<bool, StoreError> {
    let deadline = changed(conn, "UPDATE sessions SET rate_limit_deadline = NULL WHERE id = ? AND rate_limited_until IS NULL", [id])?;
    let breaker = changed(
        conn,
        "UPDATE sessions SET rate_limit_loop_last_cap_at = NULL, rate_limit_loop_recap_count = 0, rate_limit_loop_last_resumed_at = NULL WHERE id = ? AND rate_limited_until IS NULL AND rate_limit_loop_last_cap_at IS ?",
        params![id, expected_cap_at],
    )?;
    Ok(deadline && breaker)
}

pub(crate) fn loop_breaker_state(conn: &Connection, id: &str) -> Result<Option<LoopBreakerState>, StoreError> {
    Ok(conn
        .query_row(
            "SELECT rate_limit_loop_last_cap_at, rate_limit_loop_recap_count, rate_limit_loop_last_resumed_at FROM sessions WHERE id = ?",
            [id],
            |r| Ok(LoopBreakerState { last_cap_at: r.get(0)?, recap_count: r.get(1)?, last_resumed_at: r.get(2)? }),
        )
        .optional()?)
}

pub(crate) fn set_loop_breaker_state(conn: &Connection, id: &str, last_cap_at: Option<&str>, recap_count: i64) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE sessions SET rate_limit_loop_last_cap_at = ?, rate_limit_loop_recap_count = ? WHERE id = ?",
        params![last_cap_at, recap_count, id],
    )?;
    Ok(())
}

/// Touches only the resume stamp: the cap bookkeeping is the loop breaker's own.
pub(crate) fn record_rate_limit_resume(conn: &Connection, id: &str, at: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE sessions SET rate_limit_loop_last_resumed_at = ? WHERE id = ?", params![at, id])?;
    Ok(())
}

pub(crate) fn clear_loop_breaker_state(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE sessions SET rate_limit_loop_last_cap_at = NULL, rate_limit_loop_recap_count = 0, rate_limit_loop_last_resumed_at = NULL WHERE id = ?",
        [id],
    )?;
    Ok(())
}

/// The durable "bailed, needs a human" marker. A bail clears the park but not this; a human clear clears this.
pub(crate) fn set_rate_limit_bailed_at(conn: &Connection, id: &str, at: Option<&str>) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET rate_limit_bailed_at = ? WHERE id = ?", params![at, id])
}

/// Live sessions in an active episode (deadline armed): the resume watcher's work set.
pub(crate) fn rate_limit_episodes(conn: &Connection) -> Result<Vec<Session>, StoreError> {
    sessions::query(conn, "rate_limit_deadline IS NOT NULL AND process_state = 'live'", [])
}

/// Every session parked or durably bailed, live or not: a bail NULLs `rate_limited_until`, so without the second arm a
/// bailed live session would be skipped by the clear-usage-hold cascade.
pub(crate) fn rate_limited(conn: &Connection) -> Result<Vec<Session>, StoreError> {
    sessions::query(conn, "rate_limited_until IS NOT NULL OR rate_limit_bailed_at IS NOT NULL", [])
}

/// A parked session's park handed to its manager-recycle successor, before the successor starts: its start reads the row once, so a park written
/// after the start would not hold it. Copies the resume-at, the give-up deadline, the banner and the cap instant (the watcher compares the account
/// record against it). The loop-breaker counters and the bailed marker are NOT carried: the successor's first cap starts a fresh episode
/// (@decision be7cda6f). A predecessor with no park hands over nothing, and the answer is false.
pub(crate) fn inherit_rate_limit_park(conn: &Connection, predecessor: &str, successor: &str) -> Result<bool, StoreError> {
    type Park = (String, Option<String>, Option<String>, Option<String>);
    let park: Option<Park> = conn
        .query_row(
            "SELECT rate_limited_until, rate_limit_deadline, last_error, rate_limit_loop_last_cap_at FROM sessions WHERE id = ? AND rate_limited_until IS NOT NULL",
            [predecessor],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((until, deadline, last_error, cap_at)) = park else { return Ok(false) };
    changed(
        conn,
        "UPDATE sessions SET rate_limited_until = ?, rate_limit_deadline = ?, last_error = ?, rate_limit_loop_last_cap_at = ? WHERE id = ?",
        params![until, deadline, last_error, cap_at, successor],
    )
}

/// The on-exit clear: touches only the two park columns, so a crash-loop `last_error` survives.
pub(crate) fn clear_rate_limit(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET rate_limited_until = NULL, rate_limit_deadline = NULL WHERE id = ?", [id])
}

pub(crate) fn set_context_exhausted(conn: &Connection, id: &str, at: Option<&str>, last_error: Option<&str>) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET context_exhausted_at = ?, last_error = ?, last_activity = ? WHERE id = ?",
        params![at, last_error, iso_now(), id],
    )
}

/// Clears the mark on the turn's rising edge. Only a marked row is touched, and `last_error` clears only while it still
/// carries the exhaustion prefix, so a later unrelated error survives (decision 66ff7321). One statement, so a
/// concurrent `last_error` write is never read and then overwritten.
pub(crate) fn clear_context_exhausted_on_resume(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET context_exhausted_at = NULL,
           last_error = CASE WHEN last_error LIKE ? THEN NULL ELSE last_error END
         WHERE id = ? AND context_exhausted_at IS NOT NULL",
        params![format!("{CONTEXT_EXHAUSTED_PREFIX}%"), id],
    )
}

impl Store {
    pub async fn session_set_rate_limited_until(
        &self,
        id: String,
        until: Option<String>,
        last_error: Option<String>,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| set_rate_limited_until(conn, &id, until.as_deref(), last_error.as_deref())).await
    }

    /// Arms a park's deadline (see [`clamp_rate_limit_deadline`]); returns the stored one.
    pub async fn session_arm_rate_limit_deadline(
        &self,
        id: String,
        candidate: String,
        until: Option<String>,
        grace_ms: f64,
    ) -> Result<Option<String>, StoreError> {
        self.call(move |conn| arm_rate_limit_deadline(conn, &id, &candidate, until.as_deref(), grace_ms)).await
    }

    /// Gives a late-resumed turn a fresh recovery window; never shortens. Returns the stored deadline.
    pub async fn session_rebase_rate_limit_deadline_on_late_resume(
        &self,
        id: String,
        new_deadline: String,
    ) -> Result<Option<String>, StoreError> {
        self.call(move |conn| rebase_rate_limit_deadline_on_late_resume(conn, &id, &new_deadline)).await
    }

    pub async fn session_clear_rate_limit_deadline(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| clear_rate_limit_deadline(conn, &id)).await
    }

    /// Compare-and-clear of a recovered episode: see [`end_rate_limit_episode`].
    pub async fn session_end_rate_limit_episode(&self, id: String, expected_cap_at: Option<String>) -> Result<bool, StoreError> {
        self.call(move |conn| end_rate_limit_episode(conn, &id, expected_cap_at.as_deref())).await
    }

    pub async fn session_loop_breaker_state(&self, id: String) -> Result<Option<LoopBreakerState>, StoreError> {
        self.call(move |conn| loop_breaker_state(conn, &id)).await
    }

    pub async fn session_set_loop_breaker_state(
        &self,
        id: String,
        last_cap_at: Option<String>,
        recap_count: i64,
    ) -> Result<(), StoreError> {
        self.call(move |conn| set_loop_breaker_state(conn, &id, last_cap_at.as_deref(), recap_count)).await
    }

    pub async fn session_record_rate_limit_resume(&self, id: String, at: String) -> Result<(), StoreError> {
        self.call(move |conn| record_rate_limit_resume(conn, &id, &at)).await
    }

    pub async fn session_clear_loop_breaker_state(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| clear_loop_breaker_state(conn, &id)).await
    }

    pub async fn session_set_rate_limit_bailed_at(&self, id: String, at: Option<String>) -> Result<bool, StoreError> {
        self.call(move |conn| set_rate_limit_bailed_at(conn, &id, at.as_deref())).await
    }

    pub async fn session_rate_limit_episodes(&self) -> Result<Vec<Session>, StoreError> {
        self.call(rate_limit_episodes).await
    }

    pub async fn session_rate_limited(&self) -> Result<Vec<Session>, StoreError> {
        self.call(rate_limited).await
    }

    /// Hands `predecessor`'s park to `successor` (see [`inherit_rate_limit_park`]); false when there was no park or no such successor.
    pub async fn session_inherit_rate_limit_park(&self, predecessor: String, successor: String) -> Result<bool, StoreError> {
        self.call(move |conn| inherit_rate_limit_park(conn, &predecessor, &successor)).await
    }

    pub async fn session_clear_rate_limit(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| clear_rate_limit(conn, &id)).await
    }

    pub async fn session_set_context_exhausted(
        &self,
        id: String,
        at: Option<String>,
        last_error: Option<String>,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| set_context_exhausted(conn, &id, at.as_deref(), last_error.as_deref())).await
    }

    pub async fn session_clear_context_exhausted_on_resume(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| clear_context_exhausted_on_resume(conn, &id)).await
    }
}

#[cfg(test)]
mod tests;

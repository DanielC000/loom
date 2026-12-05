//! A session's usage-limit park, its give-up deadline and loop-breaker counters, and the terminal context-exhaustion mark.
//!
//! TS: `setRateLimitedUntil` to `clearRateLimit` and `setContextExhausted`, `clearContextExhaustedOnResume` (db.ts 8425 to
//! 8550). As in `session_write.rs`, a setter that notifies in TS returns whether it changed a row; the loop-breaker
//! bookkeeping never notified and returns nothing.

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

/// First cap wins: an episode's deadline already set is kept, so re-caps never extend the loop.
pub(crate) fn arm_rate_limit_deadline(conn: &Connection, id: &str, deadline: &str) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET rate_limit_deadline = COALESCE(rate_limit_deadline, ?) WHERE id = ?", params![deadline, id])
}

pub(crate) fn clear_rate_limit_deadline(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET rate_limit_deadline = NULL WHERE id = ?", [id])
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

    pub async fn session_arm_rate_limit_deadline(&self, id: String, deadline: String) -> Result<bool, StoreError> {
        self.call(move |conn| arm_rate_limit_deadline(conn, &id, &deadline)).await
    }

    pub async fn session_clear_rate_limit_deadline(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| clear_rate_limit_deadline(conn, &id)).await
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

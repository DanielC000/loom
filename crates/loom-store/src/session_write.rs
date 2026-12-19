//! The session row's plain writes: error, busy, memory digests, capability surface, lineage, context counters, the
//! boot recovery of stale sessions, and the live-worktree list.
//!
//! TS: `setLastError` to `setOrchestration`, `setContextCounters`, `setContextCountersIfUnchanged`, `incrementTurnSeq`
//! (db.ts 8255 to 8420) and `listLiveWorktreeSessionsInProject` (5371).
//!
//! TS calls `notifySessionChanged` after each of these. The store has no event bus, so a setter returns whether it
//! changed a row and the caller emits only when it did (a TS notify for a row that does not exist was noise).

use std::future::Future;

use loom_contract::maybe::Maybe;
use loom_contract::session::Session;
use rusqlite::{params, Connection};
use serde_json::Value;

use crate::repo::{changed, flag, in_tx, Sets};
use crate::session_limits::clear_context_exhausted_on_resume;
use crate::time::iso_now;
use crate::{sessions, Store, StoreError};

/// What a mid-turn or Stop-hook context reading writes. A reading without a model keeps the stored one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextCounters {
    pub input_tokens: i64,
    pub turns: i64,
    pub model: Option<String>,
}

/// The lineage fields of a session. An absent field is left as stored; `Null` clears.
#[derive(Debug, Clone, Default)]
pub struct Lineage {
    pub role: Maybe<String>,
    pub parent_session_id: Maybe<String>,
    pub task_id: Maybe<String>,
    pub worktree_path: Maybe<String>,
    pub branch: Maybe<String>,
    pub gen: Option<i64>,
    pub recycled_from: Maybe<String>,
}

/// The capability-shaping columns a companion re-pin writes. An absent field is left as stored; `skills: Null` means
/// "deliver all".
#[derive(Debug, Clone, Default)]
pub struct CapabilitySurface {
    pub browser_testing: Option<bool>,
    pub document_conversion: Option<bool>,
    pub capabilities: Option<Vec<Value>>,
    pub restricted_tools: Option<bool>,
    pub no_commit: Option<bool>,
    pub skills: Maybe<Vec<String>>,
    pub connections: Option<Vec<String>>,
    pub vault_write: Option<bool>,
}

pub(crate) fn set_last_error(conn: &Connection, id: &str, last_error: Option<&str>) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET last_error = ?, last_activity = ? WHERE id = ?", params![last_error, iso_now(), id])
}

pub(crate) fn set_busy(conn: &Connection, id: &str, busy: bool) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET busy = ?, last_activity = ? WHERE id = ?", params![flag(busy), iso_now(), id])
}

/// A turn's edge as the actor sees it. The rising edge never touches an exited row, so one that lands late (after the exit row cleared busy)
/// cannot leave an exited session busy, and it clears the context-exhaustion mark as TS `handleBusyEdge` does, in the same transaction: a clear
/// that fails takes the busy write with it, so an edge reported as not written never half-committed. The falling edge is the plain write.
pub(crate) fn set_busy_edge(conn: &Connection, id: &str, busy: bool) -> Result<bool, StoreError> {
    if !busy {
        return set_busy(conn, id, false);
    }
    in_tx(conn, |tx| {
        let rose = changed(
            tx,
            "UPDATE sessions SET busy = 1, last_activity = ? WHERE id = ? AND process_state != 'exited'",
            params![iso_now(), id],
        )?;
        if rose {
            clear_context_exhausted_on_resume(tx, id)?;
        }
        Ok(rose)
    })
}

/// The dedup digests are internal bookkeeping: no `last_activity` bump, and a missing session reads as never delivered.
pub(crate) fn digest(conn: &Connection, id: &str, companion: bool) -> Result<Option<String>, StoreError> {
    let column = digest_column(companion);
    let found = conn.query_row(&format!("SELECT {column} FROM sessions WHERE id = ?"), [id], |r| r.get(0));
    match found {
        Ok(value) => Ok(value),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub(crate) fn set_digest(conn: &Connection, id: &str, companion: bool, digest: Option<&str>) -> Result<(), StoreError> {
    let column = digest_column(companion);
    conn.execute(&format!("UPDATE sessions SET {column} = ? WHERE id = ?"), params![digest, id])?;
    Ok(())
}

fn digest_column(companion: bool) -> &'static str {
    if companion {
        "last_companion_memory_digest"
    } else {
        "last_project_memory_digest"
    }
}

pub(crate) fn set_restricted_tools(conn: &Connection, id: &str, restricted: bool) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET restricted_tools = ?, last_activity = ? WHERE id = ?", params![flag(restricted), iso_now(), id])
}

pub(crate) fn set_companion_lead_mode(conn: &Connection, id: &str, enabled: bool) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET companion_lead_mode = ?, last_activity = ? WHERE id = ?", params![flag(enabled), iso_now(), id])
}

/// Writes only the columns the patch names, and bumps `last_activity` only when it names any.
pub(crate) fn set_capability_surface(conn: &Connection, id: &str, patch: &CapabilitySurface) -> Result<bool, StoreError> {
    let mut sets = Sets::default();
    sets.set_opt("browser_testing", patch.browser_testing.map(flag))
        .set_opt("document_conversion", patch.document_conversion.map(flag))
        .set_opt("restricted_tools", patch.restricted_tools.map(flag))
        .set_opt("no_commit", patch.no_commit.map(flag))
        .set_opt("vault_write", patch.vault_write.map(flag))
        .set_opt("capabilities", patch.capabilities.as_ref().map(serde_json::to_string).transpose()?)
        .set_opt("connections", patch.connections.as_ref().map(serde_json::to_string).transpose()?);
    match &patch.skills {
        Maybe::Absent => {}
        Maybe::Null => {
            sets.set("skills", None::<String>);
        }
        Maybe::Value(skills) => {
            sets.set("skills", serde_json::to_string(skills)?);
        }
    }
    if sets.is_empty() {
        return Ok(false);
    }
    sets.set("last_activity", iso_now());
    Ok(sets.run(conn, "sessions", id)? > 0)
}

pub(crate) fn set_orchestration(conn: &Connection, id: &str, patch: &Lineage) -> Result<bool, StoreError> {
    let mut sets = Sets::default();
    sets.set_maybe("role", patch.role.clone())
        .set_maybe("parent_session_id", patch.parent_session_id.clone())
        .set_maybe("task_id", patch.task_id.clone())
        .set_maybe("worktree_path", patch.worktree_path.clone())
        .set_maybe("branch", patch.branch.clone())
        .set_opt("gen", patch.gen)
        .set_maybe("recycled_from", patch.recycled_from.clone());
    Ok(sets.run(conn, "sessions", id)? > 0)
}

/// Sessions that have an engine id and are not dead.
pub(crate) fn resume_candidates(conn: &Connection) -> Result<Vec<Session>, StoreError> {
    sessions::query(conn, "engine_session_id IS NOT NULL AND resumability != 'dead'", [])
}

/// A project's live sessions that occupy a worktree: the repo-path rebind guard's work set.
pub(crate) fn live_worktree_sessions(conn: &Connection, project_id: &str) -> Result<Vec<Session>, StoreError> {
    sessions::query(conn, "project_id = ? AND process_state = 'live' AND worktree_path IS NOT NULL", [project_id])
}

/// Boot: no pty of a previous run survives, so every `live` or `starting` session becomes `exited` and idle. Returns the
/// rows as they were BEFORE the flip (the caller snapshots and archives each, and tells the web). The read and the flip
/// are one transaction, so a session cannot go live between them and be flipped unreported.
pub(crate) fn recover_stale(conn: &Connection) -> Result<Vec<Session>, StoreError> {
    in_tx(conn, |tx| {
        let stale = sessions::query(tx, "process_state IN ('live','starting')", [])?;
        tx.execute("UPDATE sessions SET process_state = 'exited', busy = 0 WHERE process_state IN ('live','starting')", [])?;
        Ok(stale)
    })
}

pub(crate) fn set_context_counters(conn: &Connection, id: &str, c: &ContextCounters) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET ctx_input_tokens = ?, ctx_turns = ?, model = COALESCE(?, model), ctx_updated_at = ? WHERE id = ?",
        params![c.input_tokens, c.turns, c.model, iso_now(), id],
    )
}

/// The mid-turn sampler's compare-and-set: writes only while the row is still busy and its `ctx_updated_at` is still
/// `expected` (`IS`, so an unmeasured NULL compares equal). One statement, so of any number of samplers holding the same
/// expectation exactly one writes. The Stop hook uses the unconditional [`set_context_counters`] (decision c5b234aa).
pub(crate) fn set_context_counters_if_unchanged(
    conn: &Connection,
    id: &str,
    c: &ContextCounters,
    expected: Option<&str>,
) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE sessions SET ctx_input_tokens = ?, ctx_turns = ?, model = COALESCE(?, model), ctx_updated_at = ?
         WHERE id = ? AND busy = 1 AND ctx_updated_at IS ?",
        params![c.input_tokens, c.turns, c.model, iso_now(), id, expected],
    )
}

pub(crate) fn increment_turn_seq(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    changed(conn, "UPDATE sessions SET turn_seq = turn_seq + 1 WHERE id = ?", [id])
}

impl Store {
    pub async fn session_set_last_error(&self, id: String, last_error: Option<String>) -> Result<bool, StoreError> {
        self.call(move |conn| set_last_error(conn, &id, last_error.as_deref())).await
    }

    /// Queues the turn's edge on the writer now and returns the wait for its commit, so edges submitted one after another run in that order
    /// (see [`Store::submit`]). `Ok(false)` is a row that is gone or already exited.
    pub fn submit_busy_edge(&self, id: String, busy: bool) -> Result<impl Future<Output = Result<bool, StoreError>>, StoreError> {
        self.submit(move |conn| set_busy_edge(conn, &id, busy))
    }

    pub async fn session_memory_digest(&self, id: String, companion: bool) -> Result<Option<String>, StoreError> {
        self.call(move |conn| digest(conn, &id, companion)).await
    }

    pub async fn session_set_memory_digest(&self, id: String, companion: bool, value: Option<String>) -> Result<(), StoreError> {
        self.call(move |conn| set_digest(conn, &id, companion, value.as_deref())).await
    }

    pub async fn session_set_restricted_tools(&self, id: String, restricted: bool) -> Result<bool, StoreError> {
        self.call(move |conn| set_restricted_tools(conn, &id, restricted)).await
    }

    pub async fn session_set_companion_lead_mode(&self, id: String, enabled: bool) -> Result<bool, StoreError> {
        self.call(move |conn| set_companion_lead_mode(conn, &id, enabled)).await
    }

    pub async fn session_set_capability_surface(&self, id: String, patch: CapabilitySurface) -> Result<bool, StoreError> {
        self.call(move |conn| set_capability_surface(conn, &id, &patch)).await
    }

    pub async fn session_set_lineage(&self, id: String, patch: Lineage) -> Result<bool, StoreError> {
        self.call(move |conn| set_orchestration(conn, &id, &patch)).await
    }

    pub async fn session_resume_candidates(&self) -> Result<Vec<Session>, StoreError> {
        self.call(resume_candidates).await
    }

    pub async fn session_live_worktrees_in_project(&self, project_id: String) -> Result<Vec<Session>, StoreError> {
        self.call(move |conn| live_worktree_sessions(conn, &project_id)).await
    }

    /// The sessions that were live or starting, now exited.
    pub async fn session_recover_stale(&self) -> Result<Vec<Session>, StoreError> {
        self.call(recover_stale).await
    }

    pub async fn session_set_context_counters(&self, id: String, counters: ContextCounters) -> Result<bool, StoreError> {
        self.call(move |conn| set_context_counters(conn, &id, &counters)).await
    }

    pub async fn session_set_context_counters_if_unchanged(
        &self,
        id: String,
        counters: ContextCounters,
        expected_updated_at: Option<String>,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| set_context_counters_if_unchanged(conn, &id, &counters, expected_updated_at.as_deref())).await
    }

    pub async fn session_increment_turn_seq(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| increment_turn_seq(conn, &id)).await
    }
}

#[cfg(test)]
mod tests;

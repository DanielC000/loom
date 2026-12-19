//! Interactive-session usage samples: an append-only series of per-interval DELTAS, so every total is a plain SUM.
//!
//! TS: `insertUsageSample`, `pruneUsageSamples`, `getUsageActivitySince`, `usagePersistedTotalsBySession`, `clearUsageSamples`
//! (db.ts 7393, 7588 to 7644). The aggregation over a window is in `session_usage`.

use std::collections::HashMap;

use loom_contract::usage::UsageSample;
use rusqlite::{params, Connection};

use crate::{Store, StoreError};

/// The window of an aggregation: everything at or after `since_iso`, of one project or, with no project or `"all"`, of every project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageWindow {
    pub since_iso: String,
    pub project_id: Option<String>,
}

impl UsageWindow {
    pub(crate) fn scoped_project(&self) -> Option<&str> {
        self.project_id.as_deref().filter(|p| *p != "all")
    }

    /// The `WHERE` text over `time_column` and `project_column`, and its bound values in order.
    pub(crate) fn filter(&self, time_column: &str, project_column: &str) -> (String, Vec<String>) {
        let mut values = vec![self.since_iso.clone()];
        let mut text = format!("{time_column} >= ?1");
        if let Some(project) = self.scoped_project() {
            text.push_str(&format!(" AND {project_column} = ?2"));
            values.push(project.to_owned());
        }
        (text, values)
    }
}

/// What a session's samples hold in total: the sampler's restart-safe baseline.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TokenTotals {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_creation_tokens: i64,
    pub cache_read_tokens: i64,
}

/// A session's billed tokens since an instant. An ACTIVITY signal only, never a context-occupancy estimate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UsageActivity {
    pub total_tokens: i64,
    pub sample_count: i64,
}

pub(crate) fn insert_usage_sample(conn: &Connection, s: &UsageSample) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO session_usage_samples
           (id,session_id,project_id,agent_id,model,ts,input_tokens,output_tokens,cache_creation_tokens,cache_read_tokens,cost_usd,task_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params![
            s.id,
            s.session_id,
            s.project_id,
            s.agent_id,
            s.model,
            s.ts,
            s.input_tokens,
            s.output_tokens,
            s.cache_creation_tokens,
            s.cache_read_tokens,
            s.cost_usd,
            s.task_id
        ],
    )?;
    Ok(())
}

/// Deletes every sample before `before_iso` (`ts < before_iso`) and returns how many.
pub(crate) fn prune_usage_samples(conn: &Connection, before_iso: &str) -> Result<usize, StoreError> {
    Ok(conn.execute("DELETE FROM session_usage_samples WHERE ts < ?", [before_iso])?)
}

/// `None` when no sample has landed since: that is not "idle", the sampler may simply not have ticked yet.
pub(crate) fn get_usage_activity_since(conn: &Connection, session_id: &str, since_iso: &str) -> Result<Option<UsageActivity>, StoreError> {
    let (count, total): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(input_tokens + output_tokens + cache_creation_tokens + cache_read_tokens), 0)
         FROM session_usage_samples WHERE session_id = ? AND ts >= ?",
        [session_id, since_iso],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok((count > 0).then_some(UsageActivity { total_tokens: total, sample_count: count }))
}

pub(crate) fn usage_persisted_totals_by_session(conn: &Connection) -> Result<HashMap<String, TokenTotals>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT session_id, COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
                COALESCE(SUM(cache_creation_tokens), 0), COALESCE(SUM(cache_read_tokens), 0)
         FROM session_usage_samples GROUP BY session_id",
    )?;
    let rows = stmt.query_map([], |r| {
        let totals = TokenTotals {
            input_tokens: r.get(1)?,
            output_tokens: r.get(2)?,
            cache_creation_tokens: r.get(3)?,
            cache_read_tokens: r.get(4)?,
        };
        Ok((r.get::<_, String>(0)?, totals))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Empties the derived table; returns the rows removed.
pub(crate) fn clear_usage_samples(conn: &Connection) -> Result<usize, StoreError> {
    Ok(conn.execute("DELETE FROM session_usage_samples", [])?)
}

impl Store {
    pub async fn usage_sample_insert(&self, sample: UsageSample) -> Result<(), StoreError> {
        self.call(move |conn| insert_usage_sample(conn, &sample)).await
    }

    pub async fn usage_samples_prune(&self, before_iso: String) -> Result<usize, StoreError> {
        self.call(move |conn| prune_usage_samples(conn, &before_iso)).await
    }

    pub async fn usage_activity_since(&self, session_id: String, since_iso: String) -> Result<Option<UsageActivity>, StoreError> {
        self.call(move |conn| get_usage_activity_since(conn, &session_id, &since_iso)).await
    }

    pub async fn usage_persisted_totals(&self) -> Result<HashMap<String, TokenTotals>, StoreError> {
        self.call(usage_persisted_totals_by_session).await
    }

    pub async fn usage_samples_clear(&self) -> Result<usize, StoreError> {
        self.call(clear_usage_samples).await
    }
}

#[cfg(test)]
mod tests;

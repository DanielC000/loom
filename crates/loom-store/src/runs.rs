//! Agent runs: one row per ephemeral endpoint invocation, with the per-key counters the run cap gates read.
//!
//! TS: `insertRun` .. `sumKeySpendSince` (db.ts 7191 to 7309). The `(key_id, idempotency_key)` pair is claimed by the partial
//! unique index `idx_runs_idempotency`, which a failed, timed-out or cancelled run leaves free.

use loom_contract::maybe::Maybe;
use loom_contract::number::JsNumber;
use loom_contract::run::AgentRun;
use rusqlite::{params, Connection, Row};
use serde_json::Value;

use crate::repo::{in_tx, json_or_null, json_text, query_all, Sets};
use crate::time::iso_now;
use crate::{Store, StoreError};

const IN_FLIGHT: &str = "('queued','starting','running')";

#[derive(Debug, thiserror::Error)]
pub enum RunInsertError {
    #[error("a run for this key and idempotency key already exists")]
    IdempotencyConflict,
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// The outcome of [`insert_run_idempotent`]: this call's run was stored, or the pair already had a live run.
#[derive(Debug, Clone, PartialEq)]
pub enum RunClaim {
    Inserted,
    Existing(Box<AgentRun>),
}

/// The terminal states `fail_run` can write (TS `Extract<RunStatus, "failed" | "timed_out" | "cancelled">`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunFailure {
    Failed,
    TimedOut,
    Cancelled,
}

impl RunFailure {
    fn as_str(self) -> &'static str {
        match self {
            Self::Failed => "failed",
            Self::TimedOut => "timed_out",
            Self::Cancelled => "cancelled",
        }
    }
}

/// What `set_run_teardown` changes. An absent field leaves the column; `usage: Some(Value::Null)` and `Maybe::Null` clear it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunTeardown {
    pub usage: Option<Value>,
    pub transcript_ref: Maybe<String>,
}

fn run_from_row(r: &Row<'_>) -> rusqlite::Result<AgentRun> {
    Ok(AgentRun {
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        agent_id: r.get("agent_id")?,
        session_id: r.get("session_id")?,
        key_id: r.get("key_id")?,
        status: r.get("status")?,
        input: json_or_null(r.get("input_json")?),
        schema: json_or_null(r.get("schema_json")?),
        result: json_or_null(r.get("result_json")?),
        usage: json_or_null(r.get("usage_json")?),
        transcript_ref: r.get("transcript_ref")?,
        error: r.get("error")?,
        webhook_url: r.get("webhook_url")?,
        idempotency_key: r.get("idempotency_key")?,
        created_at: r.get("created_at")?,
        started_at: r.get("started_at")?,
        ended_at: r.get("ended_at")?,
    })
}

fn one_run(conn: &Connection, sql: &str, params: impl rusqlite::Params) -> Result<Option<AgentRun>, StoreError> {
    Ok(query_all(conn, sql, params, run_from_row)?.into_iter().next())
}

fn insert_row(conn: &Connection, r: &AgentRun) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO runs
           (id,project_id,agent_id,session_id,key_id,status,input_json,schema_json,result_json,usage_json,transcript_ref,error,webhook_url,idempotency_key,created_at,started_at,ended_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        params![
            r.id,
            r.project_id,
            r.agent_id,
            r.session_id,
            r.key_id,
            r.status,
            r.input.to_string(),
            json_text(&r.schema),
            json_text(&r.result),
            json_text(&r.usage),
            r.transcript_ref,
            r.error,
            r.webhook_url,
            r.idempotency_key,
            r.created_at,
            r.started_at,
            r.ended_at
        ],
    )?;
    Ok(())
}

/// A second live run for a `(key, idempotency key)` pair is refused as `IdempotencyConflict`, so the caller can read the winner.
pub(crate) fn insert_run(conn: &Connection, r: &AgentRun) -> Result<(), RunInsertError> {
    match insert_row(conn, r) {
        Err(rusqlite::Error::SqliteFailure(e, _)) if e.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE => {
            Err(RunInsertError::IdempotencyConflict)
        }
        other => other.map_err(|e| StoreError::from(e).into()),
    }
}

/// The idempotency claim: the lookup and the insert in one transaction, so of any number of callers with the same pair exactly one
/// inserts and the rest read its run. A run without both a key and an idempotency key claims nothing and is inserted.
pub(crate) fn insert_run_idempotent(conn: &Connection, r: &AgentRun) -> Result<RunClaim, StoreError> {
    in_tx(conn, |tx| {
        if let (Some(key), Some(idempotency)) = (&r.key_id, &r.idempotency_key) {
            if let Some(existing) = get_run_by_idempotency(tx, key, idempotency)? {
                return Ok(RunClaim::Existing(Box::new(existing)));
            }
        }
        insert_row(tx, r)?;
        Ok(RunClaim::Inserted)
    })
}

pub(crate) fn get_run(conn: &Connection, id: &str) -> Result<Option<AgentRun>, StoreError> {
    one_run(conn, "SELECT * FROM runs WHERE id = ?", [id])
}

/// A pair whose runs all failed, timed out or were cancelled has no run here, as the unique index leaves it free.
pub(crate) fn get_run_by_idempotency(conn: &Connection, key_id: &str, idempotency_key: &str) -> Result<Option<AgentRun>, StoreError> {
    one_run(
        conn,
        "SELECT * FROM runs WHERE key_id = ? AND idempotency_key = ? AND status NOT IN ('failed','timed_out','cancelled')",
        [key_id, idempotency_key],
    )
}

pub(crate) fn get_run_by_session(conn: &Connection, session_id: &str) -> Result<Option<AgentRun>, StoreError> {
    one_run(conn, "SELECT * FROM runs WHERE session_id = ?", [session_id])
}

pub(crate) fn list_runs(conn: &Connection, project_id: &str) -> Result<Vec<AgentRun>, StoreError> {
    query_all(conn, "SELECT * FROM runs WHERE project_id = ? ORDER BY created_at DESC", [project_id], run_from_row)
}

/// `started_at` is written only when given.
pub(crate) fn set_run_status(conn: &Connection, id: &str, status: &str, started_at: Option<&str>) -> Result<(), StoreError> {
    let mut sets = Sets::default();
    sets.set("status", status.to_owned()).set_opt("started_at", started_at.map(str::to_owned));
    sets.run(conn, "runs", id)?;
    Ok(())
}

/// Stores the result and ends the run as completed, whatever its status was.
pub(crate) fn record_run_result(conn: &Connection, id: &str, result: &Value, ended_at: Option<&str>) -> Result<(), StoreError> {
    let ended_at = ended_at.map_or_else(iso_now, str::to_owned);
    conn.execute(
        "UPDATE runs SET result_json = ?, status = 'completed', ended_at = ? WHERE id = ?",
        params![result.to_string(), ended_at, id],
    )?;
    Ok(())
}

/// Ends the run with a failure status and says whether it did. A completed, timed-out or cancelled run is final and is left
/// alone (`false`); a failed one may be overwritten, so a precise error replaces the generic exit failure.
pub(crate) fn fail_run(conn: &Connection, id: &str, error: &str, status: RunFailure, ended_at: Option<&str>) -> Result<bool, StoreError> {
    let ended_at = ended_at.map_or_else(iso_now, str::to_owned);
    let changed = conn.execute(
        "UPDATE runs SET status = ?, error = ?, ended_at = ? WHERE id = ? AND status NOT IN ('completed','timed_out','cancelled')",
        params![status.as_str(), error, ended_at, id],
    )?;
    Ok(changed > 0)
}

pub(crate) fn set_run_teardown(conn: &Connection, id: &str, patch: &RunTeardown) -> Result<(), StoreError> {
    let mut sets = Sets::default();
    if let Some(usage) = &patch.usage {
        sets.set("usage_json", json_text(usage));
    }
    sets.set_maybe("transcript_ref", patch.transcript_ref.clone());
    sets.run(conn, "runs", id)?;
    Ok(())
}

/// The runs a restart interrupted, oldest first. Runs do not resume.
pub(crate) fn list_interrupted_runs(conn: &Connection) -> Result<Vec<AgentRun>, StoreError> {
    query_all(conn, &format!("SELECT * FROM runs WHERE status IN {IN_FLIGHT} ORDER BY created_at"), [], run_from_row)
}

pub(crate) fn count_in_flight_runs_for_key(conn: &Connection, key_id: &str) -> Result<i64, StoreError> {
    Ok(conn.query_row(&format!("SELECT COUNT(*) FROM runs WHERE key_id = ? AND status IN {IN_FLIGHT}"), [key_id], |r| r.get(0))?)
}

pub(crate) fn list_in_flight_runs_for_key(conn: &Connection, key_id: &str) -> Result<Vec<AgentRun>, StoreError> {
    query_all(conn, &format!("SELECT * FROM runs WHERE key_id = ? AND status IN {IN_FLIGHT} ORDER BY created_at"), [key_id], run_from_row)
}

/// The sum of one field of the retained usage snapshots of a key's runs created at or after `since_iso`; a run without one counts 0.
/// A [`JsNumber`] because the route stores the sum as `observed` in a cap-rejection event, where `JSON.stringify` writes a whole sum as `12`.
fn sum_key_usage_since(conn: &Connection, field: &str, key_id: &str, since_iso: &str) -> Result<JsNumber, StoreError> {
    Ok(JsNumber(conn.query_row(
        &format!(
            "SELECT COALESCE(SUM(json_extract(usage_json, '$.{field}')), 0) FROM runs WHERE key_id = ? AND created_at >= ? AND usage_json IS NOT NULL"
        ),
        [key_id, since_iso],
        |r| r.get(0),
    )?))
}

pub(crate) fn sum_key_tokens_since(conn: &Connection, key_id: &str, since_iso: &str) -> Result<JsNumber, StoreError> {
    sum_key_usage_since(conn, "inputTokens", key_id, since_iso)
}

pub(crate) fn sum_key_spend_since(conn: &Connection, key_id: &str, since_iso: &str) -> Result<JsNumber, StoreError> {
    sum_key_usage_since(conn, "costUsd", key_id, since_iso)
}

impl Store {
    pub async fn run_insert(&self, run: AgentRun) -> Result<(), RunInsertError> {
        self.call(move |conn| Ok(insert_run(conn, &run))).await?
    }

    pub async fn run_insert_idempotent(&self, run: AgentRun) -> Result<RunClaim, StoreError> {
        self.call(move |conn| insert_run_idempotent(conn, &run)).await
    }

    pub async fn run_get(&self, id: String) -> Result<Option<AgentRun>, StoreError> {
        self.call(move |conn| get_run(conn, &id)).await
    }

    pub async fn run_by_idempotency(&self, key_id: String, idempotency_key: String) -> Result<Option<AgentRun>, StoreError> {
        self.call(move |conn| get_run_by_idempotency(conn, &key_id, &idempotency_key)).await
    }

    pub async fn run_by_session(&self, session_id: String) -> Result<Option<AgentRun>, StoreError> {
        self.call(move |conn| get_run_by_session(conn, &session_id)).await
    }

    pub async fn runs_list(&self, project_id: String) -> Result<Vec<AgentRun>, StoreError> {
        self.call(move |conn| list_runs(conn, &project_id)).await
    }

    pub async fn run_set_status(&self, id: String, status: String, started_at: Option<String>) -> Result<(), StoreError> {
        self.call(move |conn| set_run_status(conn, &id, &status, started_at.as_deref())).await
    }

    pub async fn run_record_result(&self, id: String, result: Value, ended_at: Option<String>) -> Result<(), StoreError> {
        self.call(move |conn| record_run_result(conn, &id, &result, ended_at.as_deref())).await
    }

    pub async fn run_fail(&self, id: String, error: String, status: RunFailure, ended_at: Option<String>) -> Result<bool, StoreError> {
        self.call(move |conn| fail_run(conn, &id, &error, status, ended_at.as_deref())).await
    }

    pub async fn run_set_teardown(&self, id: String, patch: RunTeardown) -> Result<(), StoreError> {
        self.call(move |conn| set_run_teardown(conn, &id, &patch)).await
    }

    pub async fn runs_interrupted(&self) -> Result<Vec<AgentRun>, StoreError> {
        self.call(list_interrupted_runs).await
    }

    pub async fn runs_in_flight_count(&self, key_id: String) -> Result<i64, StoreError> {
        self.call(move |conn| count_in_flight_runs_for_key(conn, &key_id)).await
    }

    pub async fn runs_in_flight_list(&self, key_id: String) -> Result<Vec<AgentRun>, StoreError> {
        self.call(move |conn| list_in_flight_runs_for_key(conn, &key_id)).await
    }

    pub async fn run_key_tokens_since(&self, key_id: String, since_iso: String) -> Result<JsNumber, StoreError> {
        self.call(move |conn| sum_key_tokens_since(conn, &key_id, &since_iso)).await
    }

    pub async fn run_key_spend_since(&self, key_id: String, since_iso: String) -> Result<JsNumber, StoreError> {
        self.call(move |conn| sum_key_spend_since(conn, &key_id, &since_iso)).await
    }
}

#[cfg(test)]
mod tests;

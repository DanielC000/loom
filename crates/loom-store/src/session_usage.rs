//! Interactive-session usage history: totals and per-project, per-agent, per-day and per-session breakdowns of the samples in a
//! window, and on request the per-task partition.
//!
//! TS: `aggregateSessionUsage` (db.ts 7439 to 7585). Every sample row is already a per-interval delta, so each figure is a plain SUM.
//! The per-task members split every in-window sample into exactly one of `byTask`, `orchestrationOverhead` and `unattributed`.

use loom_contract::usage::{
    SessionUsage, SessionUsageAgent, SessionUsageDay, SessionUsageProject, SessionUsageSession, SessionUsageTask, SessionUsageTotals,
};
use rusqlite::{params_from_iter, Connection, Row};

use crate::repo::query_all;
use crate::usage_samples::UsageWindow;
use crate::{Store, StoreError};

/// The most sessions `bySession` lists: a long-lived install has far more sessions than projects or agents.
const SESSION_BREAKDOWN_LIMIT: usize = 50;

/// The six sums over table alias `alias`.
fn sums(alias: &str) -> String {
    format!(
        "COUNT(*) AS samples,
      COALESCE(SUM({alias}.input_tokens), 0) AS inputTokens,
      COALESCE(SUM({alias}.output_tokens), 0) AS outputTokens,
      COALESCE(SUM({alias}.cache_creation_tokens), 0) AS cacheCreationTokens,
      COALESCE(SUM({alias}.cache_read_tokens), 0) AS cacheReadTokens,
      COALESCE(SUM({alias}.cost_usd), 0) AS costUsd"
    )
}

/// The six measures starting at column `at`, with the ratio of their own sums.
fn measures(r: &Row<'_>, at: usize) -> rusqlite::Result<SessionUsageTotals> {
    Ok(SessionUsageTotals::new(r.get(at)?, r.get(at + 1)?, r.get(at + 2)?, r.get(at + 3)?, r.get(at + 4)?, r.get(at + 5)?))
}

pub(crate) fn aggregate_session_usage(conn: &Connection, window: &UsageWindow, task_breakdown: bool) -> Result<SessionUsage, StoreError> {
    let (filter, values) = window.filter("s.ts", "s.project_id");
    let bind = || params_from_iter(values.iter());
    let s = sums("s");

    let totals = conn.query_row(&format!("SELECT {s} FROM session_usage_samples s WHERE {filter}"), bind(), |r| measures(r, 0))?;

    let by_project = query_all(
        conn,
        &format!(
            "SELECT s.project_id AS projectId, p.name AS projectName, {s}
             FROM session_usage_samples s LEFT JOIN projects p ON s.project_id = p.id
             WHERE {filter} GROUP BY s.project_id ORDER BY costUsd DESC, samples DESC"
        ),
        bind(),
        |r| Ok(SessionUsageProject { project_id: r.get(0)?, project_name: r.get(1)?, totals: measures(r, 2)? }),
    )?;

    let by_agent = query_all(
        conn,
        &format!(
            "SELECT s.agent_id AS agentId, a.name AS agentName, a.project_id AS projectId, p.name AS projectName, {s}
             FROM session_usage_samples s LEFT JOIN agents a ON s.agent_id = a.id LEFT JOIN projects p ON a.project_id = p.id
             WHERE {filter} GROUP BY s.agent_id ORDER BY costUsd DESC, samples DESC"
        ),
        bind(),
        |r| {
            Ok(SessionUsageAgent {
                agent_id: r.get(0)?,
                agent_name: r.get(1)?,
                project_id: r.get(2)?,
                project_name: r.get(3)?,
                totals: measures(r, 4)?,
            })
        },
    )?;

    let by_day = query_all(
        conn,
        &format!("SELECT substr(s.ts, 1, 10) AS day, {s} FROM session_usage_samples s WHERE {filter} GROUP BY day ORDER BY day ASC"),
        bind(),
        |r| Ok(SessionUsageDay { day: r.get(0)?, totals: measures(r, 1)? }),
    )?;

    let by_session = query_all(
        conn,
        &format!(
            "SELECT s.session_id AS sessionId, ses.role AS role, s.agent_id AS agentId, a.name AS agentName,
                    s.project_id AS projectId, p.name AS projectName, {s}
             FROM session_usage_samples s
             LEFT JOIN sessions ses ON s.session_id = ses.id
             LEFT JOIN agents a ON s.agent_id = a.id
             LEFT JOIN projects p ON s.project_id = p.id
             WHERE {filter} GROUP BY s.session_id ORDER BY costUsd DESC, samples DESC LIMIT {SESSION_BREAKDOWN_LIMIT}"
        ),
        bind(),
        |r| {
            Ok(SessionUsageSession {
                session_id: r.get(0)?,
                role: r.get(1)?,
                agent_id: r.get(2)?,
                agent_name: r.get(3)?,
                project_id: r.get(4)?,
                project_name: r.get(5)?,
                totals: measures(r, 6)?,
            })
        },
    )?;

    let mut usage =
        SessionUsage { totals, by_project, by_agent, by_day, by_session, by_task: None, orchestration_overhead: None, unattributed: None };
    if !task_breakdown {
        return Ok(usage);
    }

    let eff_sums = sums("eff");
    let eff = format!(
        "SELECT s.*, COALESCE(s.task_id, ses.task_id) AS effTaskId, ses.role AS role
         FROM session_usage_samples s LEFT JOIN sessions ses ON s.session_id = ses.id WHERE {filter}"
    );
    usage.by_task = Some(query_all(
        conn,
        &format!(
            "SELECT eff.effTaskId AS taskId, t.title AS taskTitle, t.column_key AS taskColumnKey, {eff_sums}
             FROM ({eff}) eff LEFT JOIN tasks t ON eff.effTaskId = t.id
             WHERE eff.effTaskId IS NOT NULL AND (eff.role IS NULL OR eff.role NOT IN ('manager', 'platform'))
             GROUP BY eff.effTaskId ORDER BY costUsd DESC, samples DESC"
        ),
        bind(),
        |r| Ok(SessionUsageTask { task_id: r.get(0)?, task_title: r.get(1)?, task_column_key: r.get(2)?, totals: measures(r, 3)? }),
    )?);
    usage.orchestration_overhead =
        Some(conn.query_row(&format!("SELECT {eff_sums} FROM ({eff}) eff WHERE eff.role IN ('manager', 'platform')"), bind(), |r| {
            measures(r, 0)
        })?);
    usage.unattributed = Some(conn.query_row(
        &format!("SELECT {eff_sums} FROM ({eff}) eff WHERE eff.effTaskId IS NULL AND (eff.role IS NULL OR eff.role NOT IN ('manager', 'platform'))"),
        bind(),
        |r| measures(r, 0),
    )?);
    Ok(usage)
}

impl Store {
    pub async fn session_usage_aggregate(&self, window: UsageWindow, task_breakdown: bool) -> Result<SessionUsage, StoreError> {
        self.call(move |conn| aggregate_session_usage(conn, &window, task_breakdown)).await
    }
}

#[cfg(test)]
mod tests;

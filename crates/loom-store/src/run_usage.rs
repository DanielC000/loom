//! Run-usage history: totals and per-project and per-agent breakdowns over the usage snapshots retained on `runs`.
//!
//! TS: `aggregateRunUsage` (db.ts 7322 to 7378). A run without a snapshot (in flight, or never recorded) is excluded.

use loom_contract::number::JsNumber;
use loom_contract::usage::{RunUsage, RunUsageAgent, RunUsageProject, RunUsageTotals};
use rusqlite::{params_from_iter, Connection, Row};

use crate::repo::query_all;
use crate::usage_samples::UsageWindow;
use crate::{Store, StoreError};

const SUMS: &str = "COUNT(*) AS runs,
      COALESCE(SUM(json_extract(r.usage_json, '$.inputTokens')), 0) AS inputTokens,
      COALESCE(SUM(json_extract(r.usage_json, '$.outputTokens')), 0) AS outputTokens,
      COALESCE(SUM(json_extract(r.usage_json, '$.cacheCreationTokens')), 0) AS cacheCreationTokens,
      COALESCE(SUM(json_extract(r.usage_json, '$.cacheReadTokens')), 0) AS cacheReadTokens,
      COALESCE(SUM(json_extract(r.usage_json, '$.costUsd')), 0) AS costUsd";

/// The six measures starting at column `at`.
fn measures(r: &Row<'_>, at: usize) -> rusqlite::Result<RunUsageTotals> {
    Ok(RunUsageTotals {
        runs: r.get(at)?,
        input_tokens: JsNumber(r.get(at + 1)?),
        output_tokens: JsNumber(r.get(at + 2)?),
        cache_creation_tokens: JsNumber(r.get(at + 3)?),
        cache_read_tokens: JsNumber(r.get(at + 4)?),
        cost_usd: JsNumber(r.get(at + 5)?),
    })
}

pub(crate) fn aggregate_run_usage(conn: &Connection, window: &UsageWindow) -> Result<RunUsage, StoreError> {
    let (time_and_project, values) = window.filter("r.created_at", "r.project_id");
    let filter = format!("{time_and_project} AND r.usage_json IS NOT NULL");
    let bind = || params_from_iter(values.iter());

    let totals = conn.query_row(&format!("SELECT {SUMS} FROM runs r WHERE {filter}"), bind(), |r| measures(r, 0))?;

    let by_project = query_all(
        conn,
        &format!(
            "SELECT r.project_id AS projectId, p.name AS projectName, {SUMS}
             FROM runs r LEFT JOIN projects p ON r.project_id = p.id
             WHERE {filter} GROUP BY r.project_id ORDER BY costUsd DESC, runs DESC"
        ),
        bind(),
        |r| Ok(RunUsageProject { project_id: r.get(0)?, project_name: r.get(1)?, totals: measures(r, 2)? }),
    )?;

    let by_agent = query_all(
        conn,
        &format!(
            "SELECT r.agent_id AS agentId, a.name AS agentName, a.project_id AS projectId, p.name AS projectName, {SUMS}
             FROM runs r LEFT JOIN agents a ON r.agent_id = a.id LEFT JOIN projects p ON a.project_id = p.id
             WHERE {filter} GROUP BY r.agent_id ORDER BY costUsd DESC, runs DESC"
        ),
        bind(),
        |r| {
            Ok(RunUsageAgent {
                agent_id: r.get(0)?,
                agent_name: r.get(1)?,
                project_id: r.get(2)?,
                project_name: r.get(3)?,
                totals: measures(r, 4)?,
            })
        },
    )?;

    Ok(RunUsage { totals, by_project, by_agent })
}

impl Store {
    pub async fn run_usage_aggregate(&self, window: UsageWindow) -> Result<RunUsage, StoreError> {
        self.call(move |conn| aggregate_run_usage(conn, &window)).await
    }
}

#[cfg(test)]
mod tests;

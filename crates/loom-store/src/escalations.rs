//! Platform escalations and their triage links.
//!
//! TS: `listEscalationsForProject`, `listEscalationsForPlatform`, `findEscalationTriage`, `listEscalationTriageLinks`
//! (db.ts 9477 to 9541). An escalation is a `platform_escalate` event; a triage link is an `escalation_triaged` event
//! written with the ESCALATION's own id as its `task_id` and naming the destination in its detail.

use loom_contract::event::OrchestrationEvent;
use rusqlite::{params, Connection};
use serde_json::Value;

use crate::event_reads::query_events;
use crate::repo::query_all;
use crate::{Store, StoreError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TriageLink {
    pub destination_project_id: String,
    pub destination_task_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TriagedEscalation {
    pub escalation_task_id: String,
    pub column_key: String,
    pub link: TriageLink,
}

/// The escalations a project filed, by origin project rather than manager session, so a recycled successor sees what
/// its predecessor filed. Newest first.
pub(crate) fn for_origin_project(conn: &Connection, origin_project_id: &str) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(
        conn,
        "WHERE kind = 'platform_escalate' AND json_extract(detail_json, '$.originProjectId') = ? ORDER BY ts DESC, rowid DESC",
        [origin_project_id],
    )
}

/// The escalations filed against one Platform home project, whichever project filed them. Newest first.
pub(crate) fn for_platform_project(conn: &Connection, platform_project_id: &str) -> Result<Vec<OrchestrationEvent>, StoreError> {
    query_events(
        conn,
        "WHERE kind = 'platform_escalate' AND json_extract(detail_json, '$.platformProjectId') = ? ORDER BY ts DESC, rowid DESC",
        [platform_project_id],
    )
}

/// A link only when both destination ids are present and non-empty: a link that is not fully there is never asserted.
fn link_of(detail: &Value) -> Option<TriageLink> {
    let id = |key: &str| detail.get(key).and_then(Value::as_str).filter(|v| !v.is_empty()).map(String::from);
    Some(TriageLink { destination_project_id: id("destinationProjectId")?, destination_task_id: id("destinationTaskId")? })
}

/// The latest link recorded for one escalation (`seq` picks the newest if it is ever re-linked). A malformed stored
/// detail is an error, as `JSON.parse` throws.
pub(crate) fn find_triage(conn: &Connection, escalation_task_id: &str) -> Result<Option<TriageLink>, StoreError> {
    let rows = query_all(
        conn,
        "SELECT detail_json FROM orchestration_events WHERE kind = 'escalation_triaged' AND task_id = ? ORDER BY seq DESC LIMIT 1",
        [escalation_task_id],
        |r| r.get::<_, Option<String>>(0),
    )?;
    let Some(detail) = rows.into_iter().next().flatten().filter(|d| !d.is_empty()) else { return Ok(None) };
    Ok(link_of(&serde_json::from_str(&detail)?))
}

/// The latest link of every escalation card on the Platform board, newest link first, in one read. Cards in
/// `terminal_key`'s column are excluded in the query, so `limit` bounds the OPEN population. A row whose detail is
/// malformed or incomplete is skipped.
pub(crate) fn triage_links(
    conn: &Connection,
    platform_project_id: &str,
    terminal_key: Option<&str>,
    limit: i64,
) -> Result<Vec<TriagedEscalation>, StoreError> {
    let rows = query_all(
        conn,
        "SELECT e.task_id, t.column_key, e.detail_json
         FROM orchestration_events e JOIN tasks t ON t.id = e.task_id
         WHERE e.kind = 'escalation_triaged' AND t.project_id = ?1 AND (?2 IS NULL OR t.column_key <> ?2)
           AND e.seq = (SELECT MAX(x.seq) FROM orchestration_events x WHERE x.kind = 'escalation_triaged' AND x.task_id = e.task_id)
         ORDER BY e.seq DESC LIMIT ?3",
        params![platform_project_id, terminal_key, limit],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?)),
    )?;
    Ok(rows
        .into_iter()
        .filter_map(|(escalation_task_id, column_key, detail)| {
            let link = link_of(&serde_json::from_str(&detail?).ok()?)?;
            Some(TriagedEscalation { escalation_task_id, column_key, link })
        })
        .collect())
}

impl Store {
    pub async fn escalations_for_origin_project(&self, origin_project_id: String) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| for_origin_project(conn, &origin_project_id)).await
    }

    pub async fn escalations_for_platform_project(&self, platform_project_id: String) -> Result<Vec<OrchestrationEvent>, StoreError> {
        self.call(move |conn| for_platform_project(conn, &platform_project_id)).await
    }

    pub async fn escalation_find_triage(&self, escalation_task_id: String) -> Result<Option<TriageLink>, StoreError> {
        self.call(move |conn| find_triage(conn, &escalation_task_id)).await
    }

    pub async fn escalation_triage_links(
        &self,
        platform_project_id: String,
        terminal_key: Option<String>,
        limit: i64,
    ) -> Result<Vec<TriagedEscalation>, StoreError> {
        self.call(move |conn| triage_links(conn, &platform_project_id, terminal_key.as_deref(), limit)).await
    }
}

#[cfg(test)]
mod tests;

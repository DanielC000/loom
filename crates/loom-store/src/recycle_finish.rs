//! The hand-backs a reclaim claim retired and nothing finished. A claim commits the retirement before the hand-back's fallible steps, so a stop, a crash or a
//! store fault in between leaves a retired successor whose fleet never came back; the predecessor's `recycle_fleet_recovered` is the completion marker.
//! TS has no such state (its hand-back is one synchronous turn).
//! @decision b9cb561b — the finish is keyed on events alone: a RETIRED marker with no completion, so it needs no new column and no marker of its own.

use loom_contract::event::OrchestrationEvent;
use rusqlite::Connection;
use serde_json::Value;

use crate::recycle_guard::{resolved_for, RECOVERED, RESOLVED, RETIRED};
use crate::repo::query_all;
use crate::{Store, StoreError};

pub(crate) const STRANDED: &str = "recycle_fleet_stranded_across_restart";
pub(crate) const CONSOLIDATED: &str = "recycle_split_lineage_consolidated";
/// The events a predecessor files naming its dead successor once it has nothing left to hand back: the hand-back finished, or the boot found the
/// predecessor unresumable and made that visible instead. A pair nothing can finish any more is closed by no event at all (see [`UNFINISHED`]).
const COMPLETION_KINDS: [&str; 3] = [RECOVERED, STRANDED, CONSOLIDATED];

/// A retired successor whose hand-back is not finished.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unfinished {
    pub predecessor_id: String,
    pub fresh_id: String,
}

/// Whether the lineage needs nothing more: a completion event names this successor, or a reattempt resolved the lineage. The SQL of [`list_unfinished`] is
/// the same predicate over the whole log.
pub fn finished_for(events: &[OrchestrationEvent], fresh_id: &str) -> bool {
    resolved_for(events, fresh_id)
        || events.iter().any(|e| {
            COMPLETION_KINDS.contains(&e.kind.as_str())
                && e.detail.as_ref().and_then(|d| d.get("deadSuccessorId")).and_then(Value::as_str) == Some(fresh_id)
        })
}

/// Every retired successor (of `predecessor` when given) with no completion event, no resolved marker and no pending settle or halted marker naming it
/// (the boot's reconcile owns a marked pair), whose predecessor row still exists and was not superseded by a later recycle (a successor other than the
/// pair's own: nothing can finish it, and no event kind exists to close it without a false alarm, so the state itself closes it). One anti-join over the `RETIRED` rows (`idx_orch_events_kind`), each row
/// probing the predecessor's own events (`idx_orch_events_mgr`) and the successor-keyed resolved marker (`idx_orch_events_worker`): a retirement is filed only
/// by a reclaim, so the outer set is the reclaims ever made, never the whole log.
/// The `n.id != r.worker_session_id` exclusion is defensive: every writer of a retirement cuts the successor's link first, so the pair's own successor is
/// never linked. A superseded pair is owed again the moment the later successor loses its link (reopening is intended: the predecessor owns the fleet again).
fn list_unfinished(conn: &Connection, predecessor: Option<&str>) -> Result<Vec<Unfinished>, StoreError> {
    query_all(conn, UNFINISHED, unfinished_params(predecessor), |r| Ok(Unfinished { predecessor_id: r.get(0)?, fresh_id: r.get(1)? }))
}

const UNFINISHED: &str = "SELECT r.manager_session_id, r.worker_session_id FROM orchestration_events r
     WHERE r.kind = ?1 AND r.worker_session_id IS NOT NULL AND (?2 IS NULL OR r.manager_session_id = ?2)
       AND EXISTS (SELECT 1 FROM sessions p WHERE p.id = r.manager_session_id)
       AND NOT EXISTS (SELECT 1 FROM sessions n WHERE n.recycled_from = r.manager_session_id AND n.id != r.worker_session_id)
       AND NOT EXISTS (SELECT 1 FROM orchestration_events d WHERE d.manager_session_id = r.manager_session_id
                         AND d.kind IN (?3, ?4, ?5) AND json_extract(d.detail_json, '$.deadSuccessorId') = r.worker_session_id)
       AND NOT EXISTS (SELECT 1 FROM orchestration_events s WHERE s.worker_session_id = r.manager_session_id
                         AND s.kind = ?6 AND json_extract(s.detail_json, '$.successorId') = r.worker_session_id)
       AND NOT EXISTS (SELECT 1 FROM sessions m WHERE m.id = r.manager_session_id
                         AND (m.recycle_settle_pending_for = r.worker_session_id OR m.halted_recycle_pending_for = r.worker_session_id))
     ORDER BY r.seq, r.rowid";

fn unfinished_params(predecessor: Option<&str>) -> [Option<&str>; 6] {
    let [a, b, c] = COMPLETION_KINDS;
    [Some(RETIRED), predecessor, Some(a), Some(b), Some(c), Some(RESOLVED)]
}

/// Whether this successor's retirement row was filed at or before `boot_seq` (the log's highest `seq` when the daemon booted). The order of the log is
/// the instant: a wall-clock timestamp can step backwards or forwards between boots and then misplace a retirement on the wrong side of it.
fn retired_by(conn: &Connection, predecessor_id: &str, fresh_id: &str, boot_seq: i64) -> Result<bool, StoreError> {
    let found = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM orchestration_events WHERE kind = ?1 AND manager_session_id = ?2 AND worker_session_id = ?3 AND seq <= ?4)",
        rusqlite::params![RETIRED, predecessor_id, fresh_id, boot_seq],
        |r| r.get::<_, bool>(0),
    )?;
    Ok(found)
}

impl Store {
    pub async fn recycle_retired_by(&self, predecessor_id: String, fresh_id: String, boot_seq: i64) -> Result<bool, StoreError> {
        self.call(move |conn| retired_by(conn, &predecessor_id, &fresh_id, boot_seq)).await
    }

    pub async fn recycle_list_unfinished(&self) -> Result<Vec<Unfinished>, StoreError> {
        self.call(|conn| list_unfinished(conn, None)).await
    }

    pub async fn recycle_unfinished_for(&self, predecessor_id: String) -> Result<Vec<Unfinished>, StoreError> {
        self.call(move |conn| list_unfinished(conn, Some(&predecessor_id))).await
    }
}

#[cfg(test)]
mod tests;

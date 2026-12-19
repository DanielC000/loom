//! The guarded writes of a halted recycle's settlement. Each is ONE store job: the guard read and the write it guards cannot be split by another job,
//! so a manual `recycle_reattempt` and the halted watch can never both settle the same lineage (TS runs both synchronously, which a job queue does not).
//! A lineage is settled one way only: resolved (the link stays, a resolved marker is filed) or reclaimed (the link is cut, the successor is retired).
//! @decision bd882a5e — never split a guard from its write across two store calls: the read would be stale by the time the write runs.

use loom_contract::event::OrchestrationEvent;
use loom_contract::session::Session;
use rusqlite::Connection;
use serde_json::Value;

use crate::event_reads::for_session;
use crate::events::{append, has_worker_event_kind, EventInput, NewEvent};
use crate::lineage::{halted_successor, open_successor_died_alert, open_unresolved_fleet_alert};
use crate::queued_messages::{record_nudge, NewNudge};
use crate::repo::{exists, in_tx};
use crate::session_archive::restore_session;
use crate::session_lifecycle::{retire_recycle_successor, RetirementEvent};
use crate::session_write::set_last_error;
use crate::{Store, StoreError};

pub const RESOLVED: &str = "recycle_ownership_transfer_resolved";
pub const RETIRED: &str = "recycle_successor_retired";
pub const RECOVERED: &str = "recycle_fleet_recovered";
const BLOCKED: &str = "recycle_self_recycle_blocked";

/// Whether a `recycle_ownership_transfer_resolved` for exactly this successor is filed against the predecessor.
pub fn resolved_for(events: &[OrchestrationEvent], fresh_id: &str) -> bool {
    events.iter().any(|e| e.kind == RESOLVED && detail_str(e, "successorId") == Some(fresh_id))
}

/// Whether the hand-back of exactly this dead successor finished: its last step files `recycle_fleet_recovered` naming it.
pub fn recovered_for(events: &[OrchestrationEvent], fresh_id: &str) -> bool {
    events.iter().any(|e| e.kind == RECOVERED && detail_str(e, "deadSuccessorId") == Some(fresh_id))
}

/// Whether a dead-channel note for exactly this blocked successor is already filed, so the banner it stamped still stands on the predecessor.
pub fn banner_on_record(events: &[OrchestrationEvent], blocked_id: &str) -> bool {
    events.iter().any(|e| {
        e.kind == BLOCKED && detail_str(e, "blockedSuccessorId") == Some(blocked_id) && detail_bool(e, "predecessorLive") == Some(false)
    })
}

fn detail_str<'a>(event: &'a OrchestrationEvent, key: &str) -> Option<&'a str> {
    event.detail.as_ref().and_then(|d| d.get(key)).and_then(Value::as_str)
}

fn detail_bool(event: &OrchestrationEvent, key: &str) -> Option<bool> {
    event.detail.as_ref().and_then(|d| d.get(key)).and_then(Value::as_bool)
}

/// What a reclaim claim found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Claim {
    /// The link is cut and the successor is retired: the caller moves the fleet back.
    Claimed,
    /// A manual reattempt already resolved this lineage: the successor owns the fleet.
    Resolved,
    /// A reclaim already retired this successor.
    AlreadyRetired,
}

/// What a blocked self-recycle note did: whether a banner stands on the predecessor, and whether this call filed the event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Blocked {
    pub banner_confirmed: bool,
    pub filed: bool,
}

/// Files the resolved marker only while `fresh_id` is still the predecessor's halted successor and no marker for it exists. False: another path settled the lineage.
fn file_resolved_if_halted(conn: &Connection, predecessor_id: &str, fresh_id: &str, event: &EventInput) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        let halted: Option<Session> = halted_successor(tx, predecessor_id)?;
        if halted.as_ref().map(|s| s.id.as_str()) != Some(fresh_id) {
            return Ok(false);
        }
        append(tx, &event.as_new())?;
        Ok(true)
    })
}

/// The way the lineage is already settled, if it is: a resolved marker (checked first) or a retired successor. Never `Claimed`.
fn settled_state(conn: &Connection, predecessor_id: &str, fresh_id: &str) -> Result<Option<Claim>, StoreError> {
    if resolved_for(&for_session(conn, predecessor_id)?, fresh_id) {
        return Ok(Some(Claim::Resolved));
    }
    Ok(has_worker_event_kind(conn, fresh_id, RETIRED)?.then_some(Claim::AlreadyRetired))
}

/// Cuts the successor's link, stamps why and retires it dead with its marker, unless a reattempt resolved the lineage (decision 5a56bb0a). A successor a
/// reclaim already retired answers `AlreadyRetired` and writes nothing, so the caller can finish a hand-back that failed midway.
fn claim_reclaim(conn: &Connection, predecessor_id: &str, fresh_id: &str, last_error: &str) -> Result<Claim, StoreError> {
    in_tx(conn, |tx| {
        if let Some(settled) = settled_state(tx, predecessor_id, fresh_id)? {
            return Ok(settled);
        }
        // No successor row, no retirement: the marker stays, so the boot's settle reconcile keeps the lineage (decision b9cb561b).
        if !exists(tx, "SELECT 1 FROM sessions WHERE id = ?", [fresh_id])? {
            return Ok(Claim::Claimed);
        }
        // The settle marker of this very pair leaves in the transaction that retires the successor: a marker still set means the retirement did not
        // commit (the boot's settle reconcile owns it), and a retirement without a marker is owned by the hand-back finisher.
        tx.execute(
            "UPDATE sessions SET recycle_settle_pending_for = NULL WHERE id = ? AND recycle_settle_pending_for = ?",
            [predecessor_id, fresh_id],
        )?;
        tx.execute("UPDATE sessions SET recycled_from = NULL WHERE id = ? AND recycled_from = ?", [fresh_id, predecessor_id])?;
        set_last_error(tx, fresh_id, Some(last_error))?;
        let detail = serde_json::json!({ "predecessorId": predecessor_id });
        let marker = RetirementEvent {
            manager_session_id: predecessor_id.to_owned(),
            worker_session_id: fresh_id.to_owned(),
            kind: RETIRED.to_owned(),
            detail,
        };
        retire_recycle_successor(tx, fresh_id, &marker)?;
        Ok(Claim::Claimed)
    })
}

/// Files `event` only while an unresolved fleet alert of any reason names `fresh_id` (decision db4b778c). Returns the alert's time.
fn file_if_alert_open(conn: &Connection, predecessor_id: &str, fresh_id: &str, event: &EventInput) -> Result<Option<String>, StoreError> {
    in_tx(conn, |tx| {
        let events = for_session(tx, predecessor_id)?;
        let Some(alert) = open_unresolved_fleet_alert(&events, fresh_id) else { return Ok(None) };
        let at = alert.ts.clone();
        append(tx, &event.as_new())?;
        Ok(Some(at))
    })
}

/// Files `event` unless an unresolved `successor-died` alert for `fresh_id` already stands: the read and the append are one job, so two paths that find the
/// predecessor gone at once file one alert (decision b9cb561b). False: one already stood.
fn file_died_once(conn: &Connection, predecessor_id: &str, fresh_id: &str, event: &EventInput) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        if open_successor_died_alert(&for_session(tx, predecessor_id)?, fresh_id).is_some() {
            return Ok(false);
        }
        append(tx, &event.as_new())?;
        Ok(true)
    })
}

/// TS `notifyPredecessorOfBlockedSelfRecycle` (decision 8d8a3647), the dedupe read, the event and the channel's effect in one job. The dedupe is
/// per (blocked successor, channel): a live-channel note never suppresses the dead-channel banner. `live` carries the nudge text; the dead channel
/// un-archives the predecessor and stamps `banner`.
fn note_blocked(conn: &Connection, predecessor_id: &str, blocked_id: &str, gen: i64, channel: &Channel<'_>) -> Result<Blocked, StoreError> {
    in_tx(conn, |tx| {
        let live = matches!(channel, Channel::Live(_));
        let prior: Vec<OrchestrationEvent> = for_session(tx, predecessor_id)?
            .into_iter()
            .filter(|e| e.kind == BLOCKED && detail_str(e, "blockedSuccessorId") == Some(blocked_id))
            .collect();
        let banner_before = banner_on_record(&prior, blocked_id);
        if prior.iter().any(|e| detail_bool(e, "predecessorLive") == Some(live)) {
            return Ok(Blocked { banner_confirmed: banner_before, filed: false });
        }
        let detail = serde_json::json!({ "blockedSuccessorId": blocked_id, "gen": gen, "predecessorLive": live });
        append(
            tx,
            &NewEvent { manager_session_id: predecessor_id, worker_session_id: Some(blocked_id), kind: BLOCKED, detail, task_id: None },
        )?;
        match channel {
            Channel::Live(text) => {
                record_nudge(tx, &NewNudge { recipient: predecessor_id.to_owned(), text: (*text).to_owned() })?;
                Ok(Blocked { banner_confirmed: banner_before, filed: true })
            }
            Channel::Dead(banner) => {
                restore_session(tx, predecessor_id)?;
                set_last_error(tx, predecessor_id, Some(banner))?;
                Ok(Blocked { banner_confirmed: true, filed: true })
            }
        }
    })
}

/// How a blocked self-recycle reaches the predecessor.
pub enum Channel<'a> {
    /// A durable nudge row with this text.
    Live(&'a str),
    /// The orphaned-fleet banner on the dead predecessor's row.
    Dead(&'a str),
}

impl Store {
    pub async fn recycle_file_resolved_if_halted(
        &self,
        predecessor_id: String,
        fresh_id: String,
        event: EventInput,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| file_resolved_if_halted(conn, &predecessor_id, &fresh_id, &event)).await
    }

    /// A read of how the lineage is already settled (`Resolved` or `AlreadyRetired`), `None` when it is not: for a caller that must decide before it claims.
    pub async fn recycle_lineage_settled(&self, predecessor_id: String, fresh_id: String) -> Result<Option<Claim>, StoreError> {
        self.call(move |conn| settled_state(conn, &predecessor_id, &fresh_id)).await
    }

    pub async fn recycle_claim_reclaim(&self, predecessor_id: String, fresh_id: String, last_error: String) -> Result<Claim, StoreError> {
        self.call(move |conn| claim_reclaim(conn, &predecessor_id, &fresh_id, &last_error)).await
    }

    pub async fn recycle_file_died_once(&self, predecessor_id: String, fresh_id: String, event: EventInput) -> Result<bool, StoreError> {
        self.call(move |conn| file_died_once(conn, &predecessor_id, &fresh_id, &event)).await
    }

    pub async fn recycle_file_if_alert_open(
        &self,
        predecessor_id: String,
        fresh_id: String,
        event: EventInput,
    ) -> Result<Option<String>, StoreError> {
        self.call(move |conn| file_if_alert_open(conn, &predecessor_id, &fresh_id, &event)).await
    }

    pub async fn recycle_note_blocked(
        &self,
        predecessor_id: String,
        blocked_id: String,
        gen: i64,
        live_text: Option<String>,
        banner: String,
    ) -> Result<Blocked, StoreError> {
        self.call(move |conn| {
            let channel = match live_text.as_deref() {
                Some(text) => Channel::Live(text),
                None => Channel::Dead(&banner),
            };
            note_blocked(conn, &predecessor_id, &blocked_id, gen, &channel)
        })
        .await
    }
}

#[cfg(test)]
mod tests;

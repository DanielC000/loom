//! Where a recycled seat's lineage stands, read from its successor row and its durable events. TS: `currentHaltedSuccessor` and
//! `isSupersededByRecycle` (orchestration/crash-orphaned-workers.ts:124, :224). One implementation, read by the resume checks and by the boot
//! recovery, which runs before any service exists.

use loom_contract::event::OrchestrationEvent;
use loom_contract::session::Session;
use rusqlite::Connection;

use crate::event_reads::for_session;
use crate::recycle::{get_successor, has_successor};
use crate::recycle_guard::RETIRED;
use crate::{Store, StoreError};

const HALT_FAILED: &str = "recycle_ownership_transfer_failed";
const HALT_KINDS: [&str; 2] = [HALT_FAILED, "recycle_ownership_transfer_resolved"];

/// The successor of a halted recycle, while the halt is the latest word on the lineage and the successor is the exact session and generation
/// that halted. A missing or non-numeric `gen` never matches (decision 386e4eb5), and the match is never on the bare presence of a halt event: the
/// event is permanent (decision f1969787).
pub(crate) fn halted_successor(conn: &Connection, session_id: &str) -> Result<Option<Session>, StoreError> {
    let Some(fresh) = get_successor(conn, session_id)? else { return Ok(None) };
    let events = for_session(conn, session_id)?;
    let latest = events
        .iter()
        .rev()
        .find(|event| HALT_KINDS.contains(&event.kind.as_str()) && event.worker_session_id.as_deref() == Some(session_id));
    let halted = latest.filter(|event| event.kind == HALT_FAILED).is_some_and(|event| {
        let halt_gen = event.detail.as_ref().and_then(|detail| detail.get("gen")).and_then(serde_json::Value::as_f64);
        event.manager_session_id == fresh.id && halt_gen == Some(fresh.gen as f64)
    });
    Ok(halted.then_some(fresh))
}

const FLEET_KINDS: [&str; 4] =
    ["recycle_fleet_unresolved", "recycle_fleet_resolved", "recycle_fleet_recovered", "recycle_fleet_stranded_across_restart"];

/// The successor that replaced `fresh_id` after its retirement and lost its link in turn, so the pair is owed again (a predecessor's events, in the order they
/// were appended). Two events name such a successor, one per way a link is lost: a reclaim's `recycle_successor_retired` (its worker), and the halt a halted
/// recycle filed (its manager, its worker the predecessor), which is all the halted reconcile's link cut leaves behind when the late retirement then fails.
/// The latest one wins. No other state names it: the cut link no longer points back at the predecessor. Card b9cb561b.
pub fn replacement_of<'a>(events: &'a [OrchestrationEvent], predecessor_id: &str, fresh_id: &str) -> Option<&'a str> {
    let retired = events.iter().position(|e| e.kind == RETIRED && e.worker_session_id.as_deref() == Some(fresh_id))?;
    events[retired + 1..].iter().rev().find_map(|e| {
        let named = match e.kind.as_str() {
            RETIRED if e.manager_session_id == predecessor_id => e.worker_session_id.as_deref(),
            HALT_FAILED if e.worker_session_id.as_deref() == Some(predecessor_id) => Some(e.manager_session_id.as_str()),
            _ => None,
        };
        named.filter(|later| *later != fresh_id)
    })
}

/// The newest `recycle_fleet_*` event of a session's own list, oldest first (TS `latestRecycleFleetEvent`, crash-orphaned-workers.ts:143).
pub fn latest_fleet_event(events: &[OrchestrationEvent]) -> Option<&OrchestrationEvent> {
    events.iter().rev().find(|e| FLEET_KINDS.contains(&e.kind.as_str()))
}

/// The event-only half of [`unresolved_settle_successor`]: the latest fleet event when it is an unresolved TIMEOUT alert naming `fresh_id`, never a
/// halted one (TS `latestMatchingUnresolvedSettleEvent`, crash-orphaned-workers.ts:157). Decision 92c20eb9: never re-derive this match elsewhere.
pub fn latest_matching_unresolved_settle_event<'a>(events: &'a [OrchestrationEvent], fresh_id: &str) -> Option<&'a OrchestrationEvent> {
    latest_fleet_event(events).filter(|e| e.kind == "recycle_fleet_unresolved").filter(|e| {
        let detail = e.detail.as_ref();
        let text = |key: &str| detail.and_then(|d| d.get(key)).and_then(serde_json::Value::as_str);
        let halted = detail.and_then(|d| d.get("halted")).and_then(serde_json::Value::as_bool) == Some(true);
        text("reason") == Some("timeout") && !halted && text("deadSuccessorId") == Some(fresh_id)
    })
}

/// The latest fleet event when it is an unresolved alert of ANY reason (halted ones too) naming `fresh_id` as the dead successor (TS
/// `openUnresolvedRecycleFleetAlert`, crash-orphaned-workers.ts:170; decision db4b778c). The narrower [`latest_matching_unresolved_settle_event`] is not
/// a variant of this: never add a reason or halted restriction here, and never re-derive either match elsewhere.
pub fn open_unresolved_fleet_alert<'a>(events: &'a [OrchestrationEvent], fresh_id: &str) -> Option<&'a OrchestrationEvent> {
    latest_fleet_event(events).filter(|e| {
        e.kind == "recycle_fleet_unresolved"
            && e.detail.as_ref().and_then(|d| d.get("deadSuccessorId")).and_then(serde_json::Value::as_str) == Some(fresh_id)
    })
}

/// The `successor-died` alert a hand-back that cannot run (its predecessor is gone) files for `fresh_id`, while it stands: no later event that names this
/// successor closed it (a recovery, a stranding, a consolidation or a resolution). It is keyed on THIS successor, never on the latest fleet event of the
/// predecessor, so another pair's alert never hides it; and a timeout alert for the same successor never stands in for it (card b9cb561b).
pub fn open_successor_died_alert<'a>(events: &'a [OrchestrationEvent], fresh_id: &str) -> Option<&'a OrchestrationEvent> {
    open_alert_with_reason(events, fresh_id, "successor-died")
}

/// The same read for an unresolved alert of one `reason` (the `hand-back-stranded` alert of a recycle that proceeded over a faulting pair is the other).
pub fn open_alert_with_reason<'a>(events: &'a [OrchestrationEvent], fresh_id: &str, reason: &str) -> Option<&'a OrchestrationEvent> {
    let text = |e: &'a OrchestrationEvent, key: &str| e.detail.as_ref().and_then(|d| d.get(key)).and_then(serde_json::Value::as_str);
    let mut open = None;
    for e in events {
        let closes = match e.kind.as_str() {
            "recycle_fleet_unresolved" if text(e, "deadSuccessorId") == Some(fresh_id) => {
                if text(e, "reason") == Some(reason) {
                    open = Some(e);
                }
                false
            }
            "recycle_fleet_resolved" => text(e, "successorId") == Some(fresh_id),
            kind => CLOSING_KINDS.contains(&kind) && text(e, "deadSuccessorId") == Some(fresh_id),
        };
        if closes {
            open = None;
        }
    }
    open
}

/// The events naming a dead successor that end its alert: the hand-back finished, was stranded, or was consolidated.
const CLOSING_KINDS: [&str; 3] = [crate::recycle_guard::RECOVERED, crate::recycle_finish::STRANDED, crate::recycle_finish::CONSOLIDATED];

/// The successor that has not reached ready while the latest fleet event is an unresolved TIMEOUT alert naming it (TS `currentUnresolvedSettleSuccessor`,
/// :185; decision 92c20eb9). The ready check stays: it can be set before the settle poll files the resolution.
pub(crate) fn unresolved_settle_successor(conn: &Connection, session_id: &str) -> Result<Option<Session>, StoreError> {
    let Some(fresh) = get_successor(conn, session_id)? else { return Ok(None) };
    if fresh.reached_ready_at.is_some() {
        return Ok(None);
    }
    let events = for_session(conn, session_id)?;
    Ok(latest_matching_unresolved_settle_event(&events, &fresh.id).map(|_| fresh))
}

/// A successor exists and it is not the halted one: no automatic path may resume this session.
pub(crate) fn superseded_by_recycle(conn: &Connection, session_id: &str) -> Result<bool, StoreError> {
    if !has_successor(conn, session_id)? {
        return Ok(false);
    }
    Ok(halted_successor(conn, session_id)?.is_none())
}

impl Store {
    pub async fn session_halted_successor(&self, session_id: String) -> Result<Option<Session>, StoreError> {
        self.call(move |conn| halted_successor(conn, &session_id)).await
    }

    pub async fn session_unresolved_settle_successor(&self, session_id: String) -> Result<Option<Session>, StoreError> {
        self.call(move |conn| unresolved_settle_successor(conn, &session_id)).await
    }

    pub async fn session_superseded_by_recycle(&self, session_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| superseded_by_recycle(conn, &session_id)).await
    }
}

#[cfg(test)]
mod tests;

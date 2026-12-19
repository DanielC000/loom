//! One-shot self-scheduled wake-ups. TS: `Db.insertWake` .. `countPendingWakes` (db.ts 10923-10978) and `getParkWakeForSession` (9866).

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::json;

use crate::events::{append, EventInput, NewEvent};
use crate::repo::{in_tx, marks, query_all};
use crate::session_parked::is_worker_parked;
use crate::{Store, StoreError};

/// A `wakes` row. `route` is the stored companion-route JSON, kept as text so a deferred wake is re-inserted byte for byte.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WakeRow {
    pub id: String,
    pub session_id: String,
    pub wake_at: String,
    pub note: String,
    pub created_at: String,
    pub route: Option<String>,
}

impl WakeRow {
    /// The wire shape (TS `toWake`): the stored route is parsed, and a missing or empty one leaves the key out. A malformed route is an error, as
    /// `JSON.parse` throws.
    pub fn to_wire(&self) -> Result<serde_json::Value, serde_json::Error> {
        let mut wire =
            json!({ "id": self.id, "sessionId": self.session_id, "wakeAt": self.wake_at, "note": self.note, "createdAt": self.created_at });
        if let Some(route) = self.route.as_deref().filter(|route| !route.is_empty()) {
            wire["route"] = serde_json::from_str(route)?;
        }
        Ok(wire)
    }
}

fn wake(row: &Row<'_>) -> rusqlite::Result<WakeRow> {
    Ok(WakeRow {
        id: row.get("id")?,
        session_id: row.get("session_id")?,
        wake_at: row.get("wake_at")?,
        note: row.get("note")?,
        created_at: row.get("created_at")?,
        route: row.get("route")?,
    })
}

pub(crate) fn insert(conn: &Connection, wake: &WakeRow) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO wakes (id, session_id, wake_at, note, created_at, route) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![wake.id, wake.session_id, wake.wake_at, wake.note, wake.created_at, wake.route],
    )?;
    Ok(())
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<WakeRow>, StoreError> {
    Ok(conn.query_row("SELECT * FROM wakes WHERE id = ?1", [id], wake).optional()?)
}

/// Inserts the wake and its `wake_scheduled` event in one transaction, unless the session already holds `max_pending` wakes (`WakeService.schedule`,
/// wake.ts:149-168: the count, the insert and the event). `None` is that refusal: nothing was written.
pub(crate) fn schedule(conn: &Connection, wake: &WakeRow, max_pending: i64) -> Result<Option<WakeRow>, StoreError> {
    in_tx(conn, |tx| {
        let pending: i64 = tx.query_row("SELECT COUNT(*) FROM wakes WHERE session_id = ?1", [&wake.session_id], |row| row.get(0))?;
        if pending >= max_pending {
            return Ok(None);
        }
        insert(tx, wake)?;
        let detail = json!({ "wakeId": wake.id, "wakeAt": wake.wake_at });
        let event = NewEvent { manager_session_id: &wake.session_id, kind: "wake_scheduled", detail, ..NewEvent::default() };
        append(tx, &event)?;
        Ok(Some(wake.clone()))
    })
}

/// Whether this call removed the row: the caller that gets `true` owns the wake.
pub(crate) fn delete(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    Ok(conn.execute("DELETE FROM wakes WHERE id = ?1", [id])? > 0)
}

/// Every pending wake of the session, and how many there were. TS: `Db.cancelWakesForSession` (db.ts 10946).
pub(crate) fn cancel_for_session(conn: &Connection, session_id: &str) -> Result<usize, StoreError> {
    Ok(conn.execute("DELETE FROM wakes WHERE session_id = ?1", [session_id])?)
}

pub(crate) fn list_due(conn: &Connection, now_iso: &str) -> Result<Vec<WakeRow>, StoreError> {
    let mut statement = conn.prepare("SELECT * FROM wakes WHERE wake_at <= ?1 ORDER BY wake_at")?;
    let rows = statement.query_map([now_iso], wake)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// The session's pending wakes, soonest first. TS: `Db.listWakesForSession` (db.ts 10954).
pub(crate) fn list_for_session(conn: &Connection, session_id: &str) -> Result<Vec<WakeRow>, StoreError> {
    let mut statement = conn.prepare("SELECT * FROM wakes WHERE session_id = ?1 ORDER BY wake_at")?;
    let rows = statement.query_map([session_id], wake)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// The pending wakes of every listed session, soonest first within a session. A session with none is absent from the answer. TS:
/// `Db.listWakesForSessions` (db.ts 10963).
pub(crate) fn list_for_sessions(conn: &Connection, session_ids: &[String]) -> Result<HashMap<String, Vec<WakeRow>>, StoreError> {
    let mut by_session: HashMap<String, Vec<WakeRow>> = HashMap::new();
    if session_ids.is_empty() {
        return Ok(by_session);
    }
    let sql = format!("SELECT * FROM wakes WHERE session_id IN ({}) ORDER BY wake_at", marks(session_ids.len()));
    for wake in query_all(conn, &sql, rusqlite::params_from_iter(session_ids), wake)? {
        by_session.entry(wake.session_id.clone()).or_default().push(wake);
    }
    Ok(by_session)
}

/// How many wakes the session holds. TS: `Db.countPendingWakes` (db.ts 10976).
pub(crate) fn count_pending(conn: &Connection, session_id: &str) -> Result<i64, StoreError> {
    Ok(conn.query_row("SELECT COUNT(*) FROM wakes WHERE session_id = ?1", [session_id], |row| row.get(0))?)
}

/// The wake the session's latest `worker_parked` event names (never another wake of the session, such as a `wake_me`); `None` when the event
/// names none, its detail is unreadable, or the wake already fired.
pub(crate) fn park_wake_for_session(conn: &Connection, session_id: &str) -> Result<Option<WakeRow>, StoreError> {
    match park_wake_id(conn, session_id)? {
        Some(id) => get(conn, &id),
        None => Ok(None),
    }
}

/// The wake id the session's latest `worker_parked` event names, whether or not that wake still exists.
fn park_wake_id(conn: &Connection, session_id: &str) -> Result<Option<String>, StoreError> {
    let detail: Option<Option<String>> = conn
        .query_row(
            "SELECT detail_json FROM orchestration_events WHERE kind = 'worker_parked' AND worker_session_id = ?1 ORDER BY seq DESC LIMIT 1",
            [session_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(Some(detail)) = detail else { return Ok(None) };
    Ok(serde_json::from_str::<serde_json::Value>(&detail)
        .ok()
        .and_then(|value| value.get("wakeId").and_then(|id| id.as_str().map(str::to_owned))))
}

/// Puts a claimed wake back as it was, unless it is a park's own wake and the park has ended since (a resume that came between the claim and
/// this call): that wake is not resurrected. One transaction, so a resume cannot end the park between the check and the insert. `true` when
/// the row was inserted.
pub(crate) fn put_back(conn: &Connection, wake: &WakeRow) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        let own_park_wake = park_wake_id(tx, &wake.session_id)?.as_deref() == Some(wake.id.as_str());
        if own_park_wake && !is_worker_parked(tx, &wake.session_id)? {
            return Ok(false);
        }
        insert(tx, wake)?;
        Ok(true)
    })
}

impl Store {
    pub async fn wake_insert(&self, wake: WakeRow) -> Result<(), StoreError> {
        self.call(move |conn| insert(conn, &wake)).await
    }

    /// Re-inserts a wake the scheduler claimed and deferred. `false` means its park ended in the meantime and the wake was left deleted.
    pub async fn wake_put_back(&self, wake: WakeRow) -> Result<bool, StoreError> {
        self.call(move |conn| put_back(conn, &wake)).await
    }

    /// Schedules the wake and files its event, or answers `None` when the session already holds `max_pending` wakes.
    pub async fn wake_schedule(&self, wake: WakeRow, max_pending: i64) -> Result<Option<WakeRow>, StoreError> {
        self.call(move |conn| schedule(conn, &wake, max_pending)).await
    }

    pub async fn wake_get(&self, id: String) -> Result<Option<WakeRow>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    /// `true` when this call removed the wake. A caller that gets `false` lost it to another path (an unpark, a cancel) and must not act on it.
    pub async fn wake_delete(&self, id: String) -> Result<bool, StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }

    /// Deletes every wake of the session; returns how many.
    pub async fn wake_cancel_for_session(&self, session_id: String) -> Result<usize, StoreError> {
        self.call(move |conn| cancel_for_session(conn, &session_id)).await
    }

    pub async fn wake_list_due(&self, now_iso: String) -> Result<Vec<WakeRow>, StoreError> {
        self.call(move |conn| list_due(conn, &now_iso)).await
    }

    pub async fn wake_list_for_session(&self, session_id: String) -> Result<Vec<WakeRow>, StoreError> {
        self.call(move |conn| list_for_session(conn, &session_id)).await
    }

    pub async fn wake_list_for_sessions(&self, session_ids: Vec<String>) -> Result<HashMap<String, Vec<WakeRow>>, StoreError> {
        self.call(move |conn| list_for_sessions(conn, &session_ids)).await
    }

    pub async fn wake_count_pending(&self, session_id: String) -> Result<i64, StoreError> {
        self.call(move |conn| count_pending(conn, &session_id)).await
    }

    pub async fn wake_park_for_session(&self, session_id: String) -> Result<Option<WakeRow>, StoreError> {
        self.call(move |conn| park_wake_for_session(conn, &session_id)).await
    }

    /// Deletes the park's own wake (if it still exists) and files `event` in ONE transaction, so a deferred wake can never be put back between the
    /// delete and the event.
    pub async fn wake_end_park(&self, session_id: String, event: EventInput) -> Result<(), StoreError> {
        self.call(move |conn| {
            in_tx(conn, |tx| {
                if let Some(wake) = park_wake_for_session(tx, &session_id)? {
                    delete(tx, &wake.id)?;
                }
                append(tx, &event.as_new()).map(|_| ())
            })
        })
        .await
    }

    /// Whether the wake is the one its session's latest `worker_parked` event names, whether or not the park has ended (a `wake_me` is never it).
    pub async fn wake_is_park_own(&self, wake: WakeRow) -> Result<bool, StoreError> {
        self.call(move |conn| Ok(park_wake_id(conn, &wake.session_id)?.as_deref() == Some(wake.id.as_str()))).await
    }
}

#[cfg(test)]
mod tests;

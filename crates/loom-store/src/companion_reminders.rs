//! Recurring companion reminders: named cron jobs a companion session fires into itself, each optionally pinned to a chat route.
//!
//! TS: `insertCompanionReminder` to `clearCompanionReminderRoute` (db.ts 12473 to 12513). Plain CRUD; the route is a JSON column
//! read leniently, so a malformed one reads as no route and the reminder falls back to the session's in-app route.

use loom_contract::companion_data::CompanionReminder;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::repo::{flag, json_column, query_all};
use crate::{Store, StoreError};

fn reminder(r: &Row<'_>) -> rusqlite::Result<CompanionReminder> {
    Ok(CompanionReminder {
        id: r.get("id")?,
        session_id: r.get("session_id")?,
        cron: r.get("cron")?,
        prompt: r.get("prompt")?,
        label: r.get("label")?,
        route: json_column(r.get::<_, Option<String>>("route")?, || None),
        enabled: r.get::<_, i64>("enabled")? == 1,
        created_at: r.get("created_at")?,
    })
}

pub(crate) fn insert(conn: &Connection, new: &CompanionReminder) -> Result<(), StoreError> {
    let route = new.route.as_ref().map(serde_json::to_string).transpose()?;
    conn.execute(
        "INSERT INTO companion_reminders (id, session_id, cron, prompt, label, route, enabled, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![new.id, new.session_id, new.cron, new.prompt, new.label, route, flag(new.enabled), new.created_at],
    )?;
    Ok(())
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<CompanionReminder>, StoreError> {
    Ok(conn.query_row("SELECT * FROM companion_reminders WHERE id = ?", [id], reminder).optional()?)
}

pub(crate) fn list_for_session(conn: &Connection, session_id: &str) -> Result<Vec<CompanionReminder>, StoreError> {
    query_all(conn, "SELECT * FROM companion_reminders WHERE session_id = ? ORDER BY created_at, rowid", [session_id], reminder)
}

/// The watcher's work set: one session's enabled reminders, or every session's when `session_id` is `None`.
pub(crate) fn list_enabled(conn: &Connection, session_id: Option<&str>) -> Result<Vec<CompanionReminder>, StoreError> {
    query_all(
        conn,
        "SELECT * FROM companion_reminders WHERE enabled = 1 AND (?1 IS NULL OR session_id = ?1) ORDER BY created_at, rowid",
        [session_id],
        reminder,
    )
}

pub(crate) fn delete(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM companion_reminders WHERE id = ?", [id])?;
    Ok(())
}

pub(crate) fn set_enabled(conn: &Connection, id: &str, enabled: bool) -> Result<(), StoreError> {
    conn.execute("UPDATE companion_reminders SET enabled = ? WHERE id = ?", params![flag(enabled), id])?;
    Ok(())
}

/// Used when the binding a route named is unbound, so the next fire falls back to the in-app route.
pub(crate) fn clear_route(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE companion_reminders SET route = NULL WHERE id = ?", [id])?;
    Ok(())
}

impl Store {
    pub async fn reminder_insert(&self, new: CompanionReminder) -> Result<(), StoreError> {
        self.call(move |conn| insert(conn, &new)).await
    }

    pub async fn reminder_get(&self, id: String) -> Result<Option<CompanionReminder>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    pub async fn reminders_for_session(&self, session_id: String) -> Result<Vec<CompanionReminder>, StoreError> {
        self.call(move |conn| list_for_session(conn, &session_id)).await
    }

    pub async fn reminders_enabled(&self, session_id: Option<String>) -> Result<Vec<CompanionReminder>, StoreError> {
        self.call(move |conn| list_enabled(conn, session_id.as_deref())).await
    }

    pub async fn reminder_delete(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }

    pub async fn reminder_set_enabled(&self, id: String, enabled: bool) -> Result<(), StoreError> {
        self.call(move |conn| set_enabled(conn, &id, enabled)).await
    }

    pub async fn reminder_clear_route(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| clear_route(conn, &id)).await
    }
}

#[cfg(test)]
mod tests;

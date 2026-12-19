//! The per-binding allowlist of senders who may post to a group-scoped binding.
//!
//! TS: `listAllowedSenders` to `removeAllowedSender` (db.ts 5840 to 5875). A re-add keeps the stored id and creation time and
//! replaces the label, so N concurrent adds leave one row with one id.

use loom_contract::companion::CompanionAllowedSender;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::migrate::new_id;
use crate::repo::{exists, in_tx, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

fn sender(r: &Row<'_>) -> rusqlite::Result<CompanionAllowedSender> {
    Ok(CompanionAllowedSender {
        id: r.get("id")?,
        session_id: r.get("session_id")?,
        channel: r.get("channel")?,
        sender_id: r.get("sender_id")?,
        label: r.get("label")?,
        created_at: r.get::<_, Option<String>>("created_at")?.unwrap_or_default(),
    })
}

pub(crate) fn list(conn: &Connection, session_id: &str) -> Result<Vec<CompanionAllowedSender>, StoreError> {
    query_all(conn, "SELECT * FROM companion_allowed_senders WHERE session_id = ? ORDER BY created_at, rowid", [session_id], sender)
}

/// The authorization predicate of a group-scoped binding: no row means refused.
pub(crate) fn is_allowed(conn: &Connection, session_id: &str, channel: &str, sender_id: &str) -> Result<bool, StoreError> {
    exists(
        conn,
        "SELECT 1 FROM companion_allowed_senders WHERE session_id = ? AND channel = ? AND sender_id = ? LIMIT 1",
        [session_id, channel, sender_id],
    )
}

/// The add itself, for a caller that already holds a transaction (`in_tx` refuses to nest).
pub(crate) fn add_in_tx(
    conn: &Connection,
    session_id: &str,
    channel: &str,
    sender_id: &str,
    label: Option<&str>,
) -> Result<CompanionAllowedSender, StoreError> {
    let before: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT id, created_at FROM companion_allowed_senders WHERE session_id = ? AND channel = ? AND sender_id = ?",
            [session_id, channel, sender_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let (id, created_at) = match before {
        Some((id, created_at)) => (id, created_at.unwrap_or_else(iso_now)),
        None => (new_id(), iso_now()),
    };
    conn.execute(
        "INSERT INTO companion_allowed_senders (id, session_id, channel, sender_id, label, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(session_id, channel, sender_id) DO UPDATE SET label = ?5",
        params![id, session_id, channel, sender_id, label, created_at],
    )?;
    Ok(CompanionAllowedSender {
        id,
        session_id: session_id.to_owned(),
        channel: channel.to_owned(),
        sender_id: sender_id.to_owned(),
        label: label.map(str::to_owned),
        created_at,
    })
}

pub(crate) fn add(
    conn: &Connection,
    session_id: &str,
    channel: &str,
    sender_id: &str,
    label: Option<&str>,
) -> Result<CompanionAllowedSender, StoreError> {
    in_tx(conn, |tx| add_in_tx(tx, session_id, channel, sender_id, label))
}

/// Idempotent: an unknown id matches nothing.
pub(crate) fn remove(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM companion_allowed_senders WHERE id = ?", [id])?;
    Ok(())
}

impl Store {
    pub async fn senders_list(&self, session_id: String) -> Result<Vec<CompanionAllowedSender>, StoreError> {
        self.call(move |conn| list(conn, &session_id)).await
    }

    pub async fn sender_allowed(&self, session_id: String, channel: String, sender_id: String) -> Result<bool, StoreError> {
        self.call(move |conn| is_allowed(conn, &session_id, &channel, &sender_id)).await
    }

    pub async fn sender_add(
        &self,
        session_id: String,
        channel: String,
        sender_id: String,
        label: Option<String>,
    ) -> Result<CompanionAllowedSender, StoreError> {
        self.call(move |conn| add(conn, &session_id, &channel, &sender_id, label.as_deref())).await
    }

    pub async fn sender_remove(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| remove(conn, &id)).await
    }
}

#[cfg(test)]
mod tests;

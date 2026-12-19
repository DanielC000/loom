//! Durable session-to-chat bindings (one per session and channel, at most one session per route), the per-session home
//! channel, and the unbind cascades.
//!
//! TS: `listCompanionBindings` to `deleteCompanionBinding` (db.ts 5716 to 5838) and `getCompanionHome` to
//! `clearCompanionHome` (6019 to 6036). `binding_upsert` is the one write chokepoint for every binding, so it also marks the
//! session's config as seeded. A route another session holds, and a dm-scope non-numeric Telegram chat id, are answers, not
//! errors; neither writes anything.

use loom_contract::companion::{
    invalid_telegram_chat_id_message, is_likely_group_telegram_chat_id, is_non_numeric_telegram_chat_id, CompanionBinding, CompanionRoute,
};
use loom_contract::enums::ChatScope;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{json, Value};

use crate::events::{self, NewEvent};
use crate::repo::{in_tx, query_all};
use crate::time::iso_now;
use crate::{meta, Store, StoreError};

pub(crate) const HOME_KEY_PREFIX: &str = "companion_home:";
const CHANNEL_SCOPED_TABLES: [&str; 3] = ["companion_bindings", "companion_allowed_senders", "companion_pairing_codes"];
const SESSION_SCOPED_TABLES: [&str; 4] =
    ["companion_bindings", "companion_allowed_senders", "companion_pairing_codes", "companion_capability_grants"];

fn binding(r: &Row<'_>) -> rusqlite::Result<CompanionBinding> {
    Ok(CompanionBinding {
        session_id: r.get("session_id")?,
        channel: r.get("channel")?,
        chat_id: r.get("chat_id")?,
        scope: ChatScope::from(r.get::<_, Option<String>>("scope")?.as_deref().unwrap_or("dm")),
        created_at: r.get::<_, Option<String>>("created_at")?.unwrap_or_default(),
        flagged_non_private: r.get::<_, Option<i64>>("flagged_non_private")?.unwrap_or(0) != 0,
    })
}

/// What a binding write asks for. A caller that means the default scope passes `ChatScope::Dm`.
#[derive(Debug, Clone)]
pub struct NewBinding {
    pub session_id: String,
    pub channel: String,
    pub chat_id: String,
    pub scope: ChatScope,
}

#[derive(Debug, Clone, PartialEq)]
pub enum BindingWrite {
    Written(CompanionBinding),
    /// A dm-scope Telegram chat id that is not numeric (decision 94754bbe); carries the TS error message. Nothing was written.
    InvalidTelegramChatId(String),
    /// Another session already holds this (channel, chat id). Nothing was written.
    RouteTaken,
}

struct Existing {
    created_at: Option<String>,
    chat_id: String,
    scope: Option<String>,
    flagged: i64,
}

fn existing(conn: &Connection, session_id: &str, channel: &str) -> Result<Option<Existing>, StoreError> {
    Ok(conn
        .query_row(
            "SELECT created_at, chat_id, scope, flagged_non_private FROM companion_bindings WHERE session_id = ? AND channel = ?",
            [session_id, channel],
            |r| Ok(Existing { created_at: r.get(0)?, chat_id: r.get(1)?, scope: r.get(2)?, flagged: r.get(3)? }),
        )
        .optional()?)
}

fn is_unique_violation(e: &rusqlite::Error) -> bool {
    matches!(e, rusqlite::Error::SqliteFailure(f, _) if f.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE)
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<CompanionBinding>, StoreError> {
    query_all(conn, "SELECT * FROM companion_bindings ORDER BY created_at, rowid", [], binding)
}

pub(crate) fn for_session(conn: &Connection, session_id: &str) -> Result<Vec<CompanionBinding>, StoreError> {
    query_all(conn, "SELECT * FROM companion_bindings WHERE session_id = ? ORDER BY channel", [session_id], binding)
}

/// The write itself, for a caller that already holds a transaction (`in_tx` refuses to nest). A re-bind of the same route
/// (chat id and scope unchanged) keeps a flag set at runtime; any change recomputes it from the chat id's shape.
pub(crate) fn upsert_in_tx(conn: &Connection, new: &NewBinding) -> Result<BindingWrite, StoreError> {
    let dm = new.scope == ChatScope::Dm;
    if dm && is_non_numeric_telegram_chat_id(&new.channel, &new.chat_id) {
        return Ok(BindingWrite::InvalidTelegramChatId(invalid_telegram_chat_id_message(&new.channel, &new.chat_id)));
    }
    let before = existing(conn, &new.session_id, &new.channel)?;
    let created_at = before.as_ref().and_then(|b| b.created_at.clone()).unwrap_or_else(iso_now);
    let same_route = before.as_ref().is_some_and(|b| b.chat_id == new.chat_id && b.scope.as_deref().unwrap_or("dm") == new.scope.as_str());
    let kept_flag = same_route && before.as_ref().is_some_and(|b| b.flagged != 0);
    let flagged_non_private = (dm && is_likely_group_telegram_chat_id(&new.channel, &new.chat_id)) || kept_flag;
    let written = conn.execute(
        "INSERT INTO companion_bindings (session_id, channel, chat_id, scope, created_at, flagged_non_private)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(session_id, channel) DO UPDATE SET chat_id = ?3, scope = ?4, flagged_non_private = ?6",
        params![new.session_id, new.channel, new.chat_id, new.scope.as_str(), created_at, i64::from(flagged_non_private)],
    );
    match written {
        Err(e) if is_unique_violation(&e) => return Ok(BindingWrite::RouteTaken),
        other => other?,
    };
    conn.execute(
        "UPDATE companion_config SET bindings_seeded = 1, updated_at = ? WHERE session_id = ? AND bindings_seeded = 0",
        params![iso_now(), new.session_id],
    )?;
    Ok(BindingWrite::Written(CompanionBinding {
        session_id: new.session_id.clone(),
        channel: new.channel.clone(),
        chat_id: new.chat_id.clone(),
        scope: new.scope.clone(),
        created_at,
        flagged_non_private,
    }))
}

pub(crate) fn upsert(conn: &Connection, new: &NewBinding) -> Result<BindingWrite, StoreError> {
    in_tx(conn, |tx| upsert_in_tx(tx, new))
}

/// Idempotent, and a no-op when the binding is gone.
pub(crate) fn flag_non_private(conn: &Connection, session_id: &str, channel: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE companion_bindings SET flagged_non_private = 1 WHERE session_id = ? AND channel = ?", [session_id, channel])?;
    Ok(())
}

/// The audit trail of a delivery refused for want of any binding: there is no row to flag.
pub(crate) fn unbound_route_refused(conn: &Connection, session_id: &str, channel: &str, chat_id: &str) -> Result<(), StoreError> {
    let event = NewEvent {
        manager_session_id: session_id,
        kind: "companion_unbound_route_refused",
        detail: json!({ "channel": channel, "chatId": chat_id }),
        ..Default::default()
    };
    events::append(conn, &event)?;
    Ok(())
}

/// Every row of the session's bindings, senders, pairing codes and capability grants, whatever the channel. Run inside the caller's transaction.
pub(crate) fn delete_session_rows(conn: &Connection, session_id: &str) -> Result<(), StoreError> {
    for table in SESSION_SCOPED_TABLES {
        conn.execute(&format!("DELETE FROM {table} WHERE session_id = ?"), [session_id])?;
    }
    Ok(())
}

/// With a channel only that channel's binding, senders and pairing codes go, so a re-bind starts with an empty allowlist
/// (decision sha:30e21585); capability grants stay. Without one the whole session goes, grants included. Idempotent.
pub(crate) fn delete(conn: &Connection, session_id: &str, channel: Option<&str>) -> Result<(), StoreError> {
    in_tx(conn, |tx| match channel {
        Some(channel) => {
            for table in CHANNEL_SCOPED_TABLES {
                tx.execute(&format!("DELETE FROM {table} WHERE session_id = ? AND channel = ?"), [session_id, channel])?;
            }
            Ok(())
        }
        None => delete_session_rows(tx, session_id),
    })
}

fn home_key(session_id: &str) -> String {
    format!("{HOME_KEY_PREFIX}{session_id}")
}

/// `None` when unset, empty, malformed or missing either field.
pub(crate) fn home_get(conn: &Connection, session_id: &str) -> Result<Option<CompanionRoute>, StoreError> {
    let Some(raw) = meta::get(conn, &home_key(session_id))?.filter(|r| !r.is_empty()) else { return Ok(None) };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else { return Ok(None) };
    let field = |name: &str| value.get(name).and_then(Value::as_str).map(str::to_owned);
    Ok(field("channel").zip(field("chatId")).map(|(channel, chat_id)| CompanionRoute { channel, chat_id }))
}

pub(crate) fn home_set(conn: &Connection, session_id: &str, home: &CompanionRoute) -> Result<(), StoreError> {
    meta::set(conn, &home_key(session_id), &serde_json::to_string(home)?)
}

pub(crate) fn home_clear(conn: &Connection, session_id: &str) -> Result<(), StoreError> {
    meta::delete(conn, &home_key(session_id))
}

impl Store {
    pub async fn binding_list(&self) -> Result<Vec<CompanionBinding>, StoreError> {
        self.call(list).await
    }

    pub async fn bindings_for_session(&self, session_id: String) -> Result<Vec<CompanionBinding>, StoreError> {
        self.call(move |conn| for_session(conn, &session_id)).await
    }

    pub async fn binding_upsert(&self, new: NewBinding) -> Result<BindingWrite, StoreError> {
        self.call(move |conn| upsert(conn, &new)).await
    }

    pub async fn binding_flag_non_private(&self, session_id: String, channel: String) -> Result<(), StoreError> {
        self.call(move |conn| flag_non_private(conn, &session_id, &channel)).await
    }

    pub async fn binding_unbound_route_refused(&self, session_id: String, channel: String, chat_id: String) -> Result<(), StoreError> {
        self.call(move |conn| unbound_route_refused(conn, &session_id, &channel, &chat_id)).await
    }

    pub async fn binding_delete(&self, session_id: String, channel: Option<String>) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &session_id, channel.as_deref())).await
    }

    pub async fn home_get(&self, session_id: String) -> Result<Option<CompanionRoute>, StoreError> {
        self.call(move |conn| home_get(conn, &session_id)).await
    }

    pub async fn home_set(&self, session_id: String, home: CompanionRoute) -> Result<(), StoreError> {
        self.call(move |conn| home_set(conn, &session_id, &home)).await
    }

    pub async fn home_clear(&self, session_id: String) -> Result<(), StoreError> {
        self.call(move |conn| home_clear(conn, &session_id)).await
    }
}

#[cfg(test)]
mod tests;

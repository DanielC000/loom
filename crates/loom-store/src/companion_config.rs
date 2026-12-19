//! The run config of a companion (how to run it, keyed by its session) and the zero-reply detector's two counters.
//!
//! TS: `listCompanionConfigs` to `markCompanionZeroReplyAlert` (db.ts 6358 to 6512). The bot token arrives already encrypted:
//! this layer never sees it in the clear. A write that omits `provisioned` or `name` keeps what is stored, and an update never
//! touches the zero-reply counters or the auto-recycle opt-in. Deleting a config cascades to the session's routing and
//! authorization rows and its home key, and deliberately keeps the pairing attempt counters (a lockout must survive a
//! delete and re-create) and the reminders.

use loom_contract::companion::CompanionConfigRow;
use loom_contract::enums::ChatScope;
use loom_contract::secret::Secret;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::companion_bindings;
use crate::repo::{changed, exists, flag, in_tx, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

fn config(r: &Row<'_>) -> rusqlite::Result<CompanionConfigRow> {
    Ok(CompanionConfigRow {
        session_id: r.get("session_id")?,
        bot_token_blob: r.get::<_, String>("bot_token_blob")?.into(),
        channel: r.get::<_, Option<String>>("channel")?.unwrap_or_else(|| "telegram".to_owned()),
        allowed_chat_id: r.get("allowed_chat_id")?,
        chat_scope: ChatScope::from(r.get::<_, Option<String>>("chat_scope")?.as_deref().unwrap_or("dm")),
        heartbeat_interval_minutes: r.get::<_, Option<i64>>("heartbeat_interval_minutes")?.unwrap_or(0),
        heartbeat_prompt: r.get("heartbeat_prompt")?,
        enabled: r.get::<_, i64>("enabled")? != 0,
        provisioned: r.get::<_, i64>("provisioned")? == 1,
        name: r.get::<_, Option<String>>("name")?.unwrap_or_default(),
        created_at: r.get::<_, Option<String>>("created_at")?.unwrap_or_default(),
        updated_at: r.get::<_, Option<String>>("updated_at")?.unwrap_or_default(),
        last_chat_reply_turn_seq: r.get("last_chat_reply_turn_seq")?,
        zero_reply_alert_turn_seq: r.get("zero_reply_alert_turn_seq")?,
        bindings_seeded: r.get::<_, i64>("bindings_seeded")? == 1,
        auto_recycle_on_exhaustion: r.get::<_, Option<i64>>("auto_recycle_on_exhaustion")? == Some(1),
    })
}

/// What a config write supplies. `provisioned` and `name` left `None` keep the stored value (false and empty on a first insert).
#[derive(Debug, Clone)]
pub struct NewCompanionConfig {
    pub session_id: String,
    pub bot_token_blob: Secret,
    pub channel: String,
    pub allowed_chat_id: String,
    pub chat_scope: ChatScope,
    pub heartbeat_interval_minutes: i64,
    pub heartbeat_prompt: Option<String>,
    pub enabled: bool,
    pub provisioned: Option<bool>,
    pub name: Option<String>,
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<CompanionConfigRow>, StoreError> {
    query_all(conn, "SELECT * FROM companion_config ORDER BY created_at, rowid", [], config)
}

pub(crate) fn get(conn: &Connection, session_id: &str) -> Result<Option<CompanionConfigRow>, StoreError> {
    Ok(conn.query_row("SELECT * FROM companion_config WHERE session_id = ?", [session_id], config).optional()?)
}

/// The columns an update must carry over, as stored.
struct Stored {
    created_at: Option<String>,
    provisioned: i64,
    name: Option<String>,
    last_chat_reply_turn_seq: Option<i64>,
    zero_reply_alert_turn_seq: Option<i64>,
    bindings_seeded: i64,
    auto_recycle: Option<i64>,
}

fn stored(conn: &Connection, session_id: &str) -> Result<Option<Stored>, StoreError> {
    Ok(conn
        .query_row(
            "SELECT created_at, provisioned, name, last_chat_reply_turn_seq, zero_reply_alert_turn_seq, bindings_seeded, auto_recycle_on_exhaustion
             FROM companion_config WHERE session_id = ?",
            [session_id],
            |r| {
                Ok(Stored {
                    created_at: r.get(0)?,
                    provisioned: r.get(1)?,
                    name: r.get(2)?,
                    last_chat_reply_turn_seq: r.get(3)?,
                    zero_reply_alert_turn_seq: r.get(4)?,
                    bindings_seeded: r.get(5)?,
                    auto_recycle: r.get(6)?,
                })
            },
        )
        .optional()?)
}

/// `bindings_seeded` of an update is what is stored; a first insert derives it from whether the session already holds a
/// binding, because a binding can be written before the session's first config row (decision 3d19ecc7).
pub(crate) fn upsert(conn: &Connection, new: &NewCompanionConfig) -> Result<CompanionConfigRow, StoreError> {
    in_tx(conn, |tx| {
        let before = stored(tx, &new.session_id)?;
        let now = iso_now();
        let bindings_seeded = match &before {
            Some(b) => b.bindings_seeded == 1,
            None => exists(tx, "SELECT 1 FROM companion_bindings WHERE session_id = ?", [new.session_id.as_str()])?,
        };
        let row = CompanionConfigRow {
            session_id: new.session_id.clone(),
            bot_token_blob: new.bot_token_blob.clone(),
            channel: new.channel.clone(),
            allowed_chat_id: new.allowed_chat_id.clone(),
            chat_scope: new.chat_scope.clone(),
            heartbeat_interval_minutes: new.heartbeat_interval_minutes,
            heartbeat_prompt: new.heartbeat_prompt.clone(),
            enabled: new.enabled,
            provisioned: new.provisioned.unwrap_or_else(|| before.as_ref().is_some_and(|b| b.provisioned == 1)),
            name: new.name.clone().or_else(|| before.as_ref().and_then(|b| b.name.clone())).unwrap_or_default(),
            created_at: before.as_ref().and_then(|b| b.created_at.clone()).unwrap_or_else(|| now.clone()),
            updated_at: now,
            last_chat_reply_turn_seq: before.as_ref().and_then(|b| b.last_chat_reply_turn_seq),
            zero_reply_alert_turn_seq: before.as_ref().and_then(|b| b.zero_reply_alert_turn_seq),
            bindings_seeded,
            auto_recycle_on_exhaustion: before.as_ref().is_some_and(|b| b.auto_recycle == Some(1)),
        };
        tx.execute(
            "INSERT INTO companion_config (session_id, bot_token_blob, channel, allowed_chat_id, chat_scope, heartbeat_interval_minutes,
                heartbeat_prompt, enabled, provisioned, name, bindings_seeded, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(session_id) DO UPDATE SET
               bot_token_blob = ?2, channel = ?3, allowed_chat_id = ?4, chat_scope = ?5, heartbeat_interval_minutes = ?6,
               heartbeat_prompt = ?7, enabled = ?8, provisioned = ?9, name = ?10, bindings_seeded = ?11, updated_at = ?13",
            params![
                row.session_id,
                row.bot_token_blob.as_str(),
                row.channel,
                row.allowed_chat_id,
                row.chat_scope.as_str(),
                row.heartbeat_interval_minutes,
                row.heartbeat_prompt,
                flag(row.enabled),
                flag(row.provisioned),
                row.name,
                flag(row.bindings_seeded),
                row.created_at,
                row.updated_at,
            ],
        )?;
        Ok(row)
    })
}

/// False when the session has no config row: there is nothing to attach the opt-in to.
pub(crate) fn set_auto_recycle(conn: &Connection, session_id: &str, on: bool) -> Result<bool, StoreError> {
    changed(
        conn,
        "UPDATE companion_config SET auto_recycle_on_exhaustion = ?, updated_at = ? WHERE session_id = ?",
        params![flag(on), iso_now(), session_id],
    )
}

/// The config row and the session's bindings, senders, pairing codes, capability grants and home key, in one transaction.
/// Idempotent.
pub(crate) fn delete(conn: &Connection, session_id: &str) -> Result<(), StoreError> {
    in_tx(conn, |tx| {
        tx.execute("DELETE FROM companion_config WHERE session_id = ?", [session_id])?;
        companion_bindings::delete_session_rows(tx, session_id)?;
        companion_bindings::home_clear(tx, session_id)
    })
}

/// Records `turn_seq` as the baseline a zero-reply streak is measured from and clears the alert of the streak that ended.
/// A missing row is a no-op.
pub(crate) fn chat_reply_record(conn: &Connection, session_id: &str, turn_seq: i64) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE companion_config SET last_chat_reply_turn_seq = ?, zero_reply_alert_turn_seq = NULL, updated_at = ? WHERE session_id = ?",
        params![turn_seq, iso_now(), session_id],
    )?;
    Ok(())
}

/// A delivered reply: records the session's current turn counter. A missing session is a no-op.
pub(crate) fn chat_reply_delivered(conn: &Connection, session_id: &str) -> Result<(), StoreError> {
    let turn_seq: Option<Option<i64>> =
        conn.query_row("SELECT turn_seq FROM sessions WHERE id = ?", [session_id], |r| r.get(0)).optional()?;
    match turn_seq {
        Some(turn_seq) => chat_reply_record(conn, session_id, turn_seq.unwrap_or(0)),
        None => Ok(()),
    }
}

/// Marks the alert of the current streak as emitted at `turn_seq`; a reply recorded later re-arms the next one.
pub(crate) fn zero_reply_alert_mark(conn: &Connection, session_id: &str, turn_seq: i64) -> Result<(), StoreError> {
    conn.execute("UPDATE companion_config SET zero_reply_alert_turn_seq = ? WHERE session_id = ?", params![turn_seq, session_id])?;
    Ok(())
}

impl Store {
    pub async fn companion_config_list(&self) -> Result<Vec<CompanionConfigRow>, StoreError> {
        self.call(list).await
    }

    pub async fn companion_config_get(&self, session_id: String) -> Result<Option<CompanionConfigRow>, StoreError> {
        self.call(move |conn| get(conn, &session_id)).await
    }

    pub async fn companion_config_upsert(&self, new: NewCompanionConfig) -> Result<CompanionConfigRow, StoreError> {
        self.call(move |conn| upsert(conn, &new)).await
    }

    pub async fn companion_auto_recycle_set(&self, session_id: String, on: bool) -> Result<bool, StoreError> {
        self.call(move |conn| set_auto_recycle(conn, &session_id, on)).await
    }

    pub async fn companion_config_delete(&self, session_id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &session_id)).await
    }

    pub async fn companion_chat_reply_record(&self, session_id: String, turn_seq: i64) -> Result<(), StoreError> {
        self.call(move |conn| chat_reply_record(conn, &session_id, turn_seq)).await
    }

    pub async fn companion_chat_reply_delivered(&self, session_id: String) -> Result<(), StoreError> {
        self.call(move |conn| chat_reply_delivered(conn, &session_id)).await
    }

    pub async fn companion_zero_reply_alert_mark(&self, session_id: String, turn_seq: i64) -> Result<(), StoreError> {
        self.call(move |conn| zero_reply_alert_mark(conn, &session_id, turn_seq)).await
    }
}

#[cfg(test)]
mod tests;

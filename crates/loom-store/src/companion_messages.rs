//! Companion chat history: the turns of a session, grouped into conversations that `/new` closes and opens.
//!
//! TS: `currentConversationSeq` to `getLastCompanionDelivery` (db.ts 12570 to 12740). Exactly one conversation is open per session;
//! the first message lazily opens conversation 1. A message lands in the open conversation and the ring buffer of that
//! (session, channel, conversation) is pruned to the newest 200 in the same transaction. `/new` on an empty open conversation
//! changes nothing (decision 85f62475), so a run of `/new` never evicts real history to make room for empty conversations; a real
//! one archives the open conversation and evicts whole conversations beyond the newest 20.

use loom_contract::companion_data::{CompanionConversationSummary, CompanionMessage};
use loom_contract::enums::MessageAuthor;
use loom_contract::number::{is_js_space, js_length};
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::repo::{flag, in_tx, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

const MAX_MESSAGES: i64 = 200;
const MAX_RETAINED_CONVERSATIONS: i64 = 20;
const PREVIEW_MAX_UTF16: usize = 120;

fn message(r: &Row<'_>) -> rusqlite::Result<CompanionMessage> {
    Ok(CompanionMessage {
        id: r.get("id")?,
        session_id: r.get("session_id")?,
        channel: r.get("channel")?,
        chat_id: r.get("chat_id")?,
        author: MessageAuthor::from(r.get::<_, String>("author")?.as_str()),
        text: r.get("text")?,
        created_at: r.get::<_, Option<String>>("created_at")?.unwrap_or_default(),
        via_voice: r.get::<_, Option<i64>>("via_voice")? == Some(1),
        conversation_seq: r.get::<_, Option<i64>>("conversation_seq")?.unwrap_or(1),
        proactive: r.get::<_, Option<i64>>("proactive")? == Some(1),
    })
}

/// One turn to record. `created_at` is the caller's, so two turns of one instant keep their insertion order.
#[derive(Debug, Clone)]
pub struct NewCompanionMessage {
    pub id: String,
    pub session_id: String,
    pub channel: String,
    pub chat_id: String,
    pub author: MessageAuthor,
    pub text: String,
    pub created_at: String,
    pub via_voice: bool,
    pub proactive: bool,
}

/// A list-row preview: whitespace runs become one space, the ends are trimmed, and a text past 120 UTF-16 units is cut there
/// (as JavaScript's `slice` counts) and ends in an ellipsis. A cut inside a surrogate pair keeps U+FFFD where JavaScript keeps
/// the lone surrogate.
fn one_line_preview(text: &str) -> String {
    let one_line = text.split(is_js_space).filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ");
    if js_length(&one_line) <= PREVIEW_MAX_UTF16 {
        return one_line;
    }
    let cut = String::from_utf16_lossy(&one_line.encode_utf16().take(PREVIEW_MAX_UTF16).collect::<Vec<_>>());
    format!("{cut}…")
}

fn open_seq(conn: &Connection, session_id: &str) -> Result<Option<i64>, StoreError> {
    Ok(conn
        .query_row("SELECT seq FROM companion_conversations WHERE session_id = ? AND ended_at IS NULL", [session_id], |r| r.get(0))
        .optional()?)
}

fn open_next(conn: &Connection, session_id: &str, now: &str) -> Result<i64, StoreError> {
    let highest: Option<i64> =
        conn.query_row("SELECT MAX(seq) FROM companion_conversations WHERE session_id = ?", [session_id], |r| r.get(0))?;
    let seq = highest.unwrap_or(0) + 1;
    conn.execute(
        "INSERT INTO companion_conversations (session_id, seq, started_at, ended_at) VALUES (?, ?, ?, NULL)",
        params![session_id, seq, now],
    )?;
    Ok(seq)
}

/// The open conversation, opened first when the session has none.
fn current_seq(conn: &Connection, session_id: &str) -> Result<i64, StoreError> {
    match open_seq(conn, session_id)? {
        Some(seq) => Ok(seq),
        None => open_next(conn, session_id, &iso_now()),
    }
}

fn message_count(conn: &Connection, session_id: &str, seq: i64) -> Result<i64, StoreError> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM companion_messages WHERE session_id = ? AND conversation_seq = ?",
        params![session_id, seq],
        |r| r.get(0),
    )?)
}

/// Evicts whole conversations (their messages and their row) older than the newest 20, never a part of one.
fn prune_old_conversations(conn: &Connection, session_id: &str) -> Result<(), StoreError> {
    let (lowest, kept): (Option<i64>, i64) = conn.query_row(
        "SELECT MIN(seq), COUNT(*) FROM (SELECT seq FROM companion_conversations WHERE session_id = ? ORDER BY seq DESC LIMIT ?)",
        params![session_id, MAX_RETAINED_CONVERSATIONS],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let Some(lowest) = lowest.filter(|_| kept >= MAX_RETAINED_CONVERSATIONS) else { return Ok(()) };
    conn.execute("DELETE FROM companion_messages WHERE session_id = ? AND conversation_seq < ?", params![session_id, lowest])?;
    conn.execute("DELETE FROM companion_conversations WHERE session_id = ? AND seq < ?", params![session_id, lowest])?;
    Ok(())
}

/// `/new`: closes the open conversation, opens the next and evicts past the cap, unless the open one is still empty.
pub(crate) fn conversation_new(conn: &Connection, session_id: &str) -> Result<(), StoreError> {
    in_tx(conn, |tx| {
        let empty_open = match open_seq(tx, session_id)? {
            Some(seq) => message_count(tx, session_id, seq)? == 0,
            None => false,
        };
        if empty_open {
            return Ok(());
        }
        let now = iso_now();
        tx.execute("UPDATE companion_conversations SET ended_at = ? WHERE session_id = ? AND ended_at IS NULL", params![now, session_id])?;
        open_next(tx, session_id, &now)?;
        prune_old_conversations(tx, session_id)
    })
}

pub(crate) fn insert(conn: &Connection, new: &NewCompanionMessage) -> Result<(), StoreError> {
    in_tx(conn, |tx| {
        let seq = current_seq(tx, &new.session_id)?;
        tx.execute(
            "INSERT INTO companion_messages (id, session_id, channel, chat_id, author, text, created_at, via_voice, conversation_seq, proactive)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                new.id,
                new.session_id,
                new.channel,
                new.chat_id,
                new.author.as_str(),
                new.text,
                new.created_at,
                flag(new.via_voice),
                seq,
                flag(new.proactive)
            ],
        )?;
        tx.execute(
            "DELETE FROM companion_messages WHERE session_id = ?1 AND channel = ?2 AND conversation_seq = ?3 AND id NOT IN (
               SELECT id FROM companion_messages WHERE session_id = ?1 AND channel = ?2 AND conversation_seq = ?3 ORDER BY created_at DESC, rowid DESC LIMIT ?4
             )",
            params![new.session_id, new.channel, seq, MAX_MESSAGES],
        )?;
        Ok(())
    })
}

/// One channel's history across every conversation, oldest first.
pub(crate) fn list(conn: &Connection, session_id: &str, channel: &str) -> Result<Vec<CompanionMessage>, StoreError> {
    query_all(
        conn,
        "SELECT * FROM companion_messages WHERE session_id = ? AND channel = ? ORDER BY created_at, rowid",
        [session_id, channel],
        message,
    )
}

/// When the owner last wrote on a channel; never reads the text.
pub(crate) fn latest_user_at(conn: &Connection, session_id: &str, channel: &str) -> Result<Option<String>, StoreError> {
    Ok(conn.query_row(
        "SELECT MAX(created_at) FROM companion_messages WHERE session_id = ? AND channel = ? AND author = 'user'",
        [session_id, channel],
        |r| r.get(0),
    )?)
}

/// Every channel and every conversation, oldest first.
pub(crate) fn list_all(conn: &Connection, session_id: &str) -> Result<Vec<CompanionMessage>, StoreError> {
    query_all(conn, "SELECT * FROM companion_messages WHERE session_id = ? ORDER BY created_at, rowid", [session_id], message)
}

pub(crate) fn list_for_conversation(conn: &Connection, session_id: &str, seq: i64) -> Result<Vec<CompanionMessage>, StoreError> {
    query_all(
        conn,
        "SELECT * FROM companion_messages WHERE session_id = ? AND conversation_seq = ? ORDER BY created_at, rowid",
        params![session_id, seq],
        message,
    )
}

/// The open conversation only; empty for a session that never received a message.
pub(crate) fn list_current(conn: &Connection, session_id: &str) -> Result<Vec<CompanionMessage>, StoreError> {
    match open_seq(conn, session_id)? {
        Some(seq) => list_for_conversation(conn, session_id, seq),
        None => Ok(Vec::new()),
    }
}

/// Newest first, one row per conversation that holds a message, with the first message as a one-line preview.
pub(crate) fn conversations(conn: &Connection, session_id: &str) -> Result<Vec<CompanionConversationSummary>, StoreError> {
    query_all(
        conn,
        "SELECT c.seq AS seq, c.started_at AS started_at, c.ended_at AS ended_at, COUNT(m.id) AS message_count,
                (SELECT text FROM companion_messages
                   WHERE session_id = c.session_id AND conversation_seq = c.seq
                   ORDER BY created_at, rowid LIMIT 1) AS preview
         FROM companion_conversations c
         JOIN companion_messages m ON m.session_id = c.session_id AND m.conversation_seq = c.seq
         WHERE c.session_id = ?
         GROUP BY c.seq
         ORDER BY c.seq DESC",
        [session_id],
        |r| {
            Ok(CompanionConversationSummary {
                session_id: session_id.to_owned(),
                seq: r.get("seq")?,
                started_at: r.get("started_at")?,
                ended_at: r.get("ended_at")?,
                message_count: r.get("message_count")?,
                preview: r.get::<_, Option<String>>("preview")?.map(|text| one_line_preview(&text)),
            })
        },
    )
}

/// One channel's history; the conversations stay. A no-op for a session with none.
pub(crate) fn clear(conn: &Connection, session_id: &str, channel: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM companion_messages WHERE session_id = ? AND channel = ?", [session_id, channel])?;
    Ok(())
}

/// The last reply the companion actually sent, on any channel and in any conversation.
pub(crate) fn last_delivery(conn: &Connection, session_id: &str) -> Result<Option<CompanionMessage>, StoreError> {
    Ok(conn
        .query_row(
            "SELECT * FROM companion_messages WHERE session_id = ? AND author = 'companion' ORDER BY created_at DESC, rowid DESC LIMIT 1",
            [session_id],
            message,
        )
        .optional()?)
}

impl Store {
    pub async fn conversation_new(&self, session_id: String) -> Result<(), StoreError> {
        self.call(move |conn| conversation_new(conn, &session_id)).await
    }

    pub async fn message_insert(&self, new: NewCompanionMessage) -> Result<(), StoreError> {
        self.call(move |conn| insert(conn, &new)).await
    }

    pub async fn messages_list(&self, session_id: String, channel: String) -> Result<Vec<CompanionMessage>, StoreError> {
        self.call(move |conn| list(conn, &session_id, &channel)).await
    }

    pub async fn message_latest_user_at(&self, session_id: String, channel: String) -> Result<Option<String>, StoreError> {
        self.call(move |conn| latest_user_at(conn, &session_id, &channel)).await
    }

    pub async fn messages_list_all(&self, session_id: String) -> Result<Vec<CompanionMessage>, StoreError> {
        self.call(move |conn| list_all(conn, &session_id)).await
    }

    pub async fn messages_list_current(&self, session_id: String) -> Result<Vec<CompanionMessage>, StoreError> {
        self.call(move |conn| list_current(conn, &session_id)).await
    }

    pub async fn messages_list_for_conversation(&self, session_id: String, seq: i64) -> Result<Vec<CompanionMessage>, StoreError> {
        self.call(move |conn| list_for_conversation(conn, &session_id, seq)).await
    }

    pub async fn conversations_list(&self, session_id: String) -> Result<Vec<CompanionConversationSummary>, StoreError> {
        self.call(move |conn| conversations(conn, &session_id)).await
    }

    pub async fn messages_clear(&self, session_id: String, channel: String) -> Result<(), StoreError> {
        self.call(move |conn| clear(conn, &session_id, &channel)).await
    }

    pub async fn message_last_delivery(&self, session_id: String) -> Result<Option<CompanionMessage>, StoreError> {
        self.call(move |conn| last_delivery(conn, &session_id)).await
    }
}

#[cfg(test)]
mod tests;

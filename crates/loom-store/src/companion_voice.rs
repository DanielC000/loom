//! Per-route voice preferences: speech-recognition language, synthesis language and voice, and the reply mode.
//!
//! TS: `getCompanionVoicePref` to `upsertCompanionVoicePref` (db.ts 12517 to 12558). A route is (session, channel, chat, sender)
//! and a direct-message route stores its absent sender as the empty string. An upsert is partial: a field the caller leaves
//! out keeps its stored value, so setting a language never clobbers a reply-mode toggle on the same route. The read and
//! the write are one transaction, so racing partial upserts of different fields all survive.

use loom_contract::companion_data::{CompanionVoicePref, VoiceReplies};
use loom_contract::maybe::Maybe;
use rusqlite::types::Value as Cell;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::repo::{in_tx, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

/// A legacy row stores the mode as the integer 0 or 1; a current one stores `on`, `off` or `auto`. Anything else is `off`.
fn mode(raw: &Cell) -> VoiceReplies {
    match raw {
        Cell::Text(t) => match t.as_str() {
            "on" | "1" => VoiceReplies::On,
            "auto" => VoiceReplies::Auto,
            _ => VoiceReplies::Off,
        },
        Cell::Integer(1) => VoiceReplies::On,
        _ => VoiceReplies::Off,
    }
}

fn pref(r: &Row<'_>) -> rusqlite::Result<CompanionVoicePref> {
    let sender: String = r.get("sender_id")?;
    Ok(CompanionVoicePref {
        session_id: r.get("session_id")?,
        channel: r.get("channel")?,
        chat_id: r.get("chat_id")?,
        sender_id: Some(sender).filter(|s| !s.is_empty()),
        stt_lang: r.get("stt_lang")?,
        tts_lang: r.get("tts_lang")?,
        tts_voice: r.get("tts_voice")?,
        voice_replies: mode(&r.get::<_, Cell>("voice_replies")?),
        created_at: r.get::<_, Option<String>>("created_at")?.unwrap_or_default(),
        updated_at: r.get::<_, Option<String>>("updated_at")?.unwrap_or_default(),
    })
}

/// What a voice write supplies. A `Maybe` field left `Absent` keeps the stored value, `Null` clears it, a value writes it;
/// `voice_replies` left `None` keeps the stored mode (`off` on a first insert).
#[derive(Debug, Clone, Default)]
pub struct NewVoicePref {
    pub session_id: String,
    pub channel: String,
    pub chat_id: String,
    pub sender_id: Option<String>,
    pub stt_lang: Maybe<String>,
    pub tts_lang: Maybe<String>,
    pub tts_voice: Maybe<String>,
    pub voice_replies: Option<VoiceReplies>,
}

pub(crate) fn get(
    conn: &Connection,
    session_id: &str,
    channel: &str,
    chat_id: &str,
    sender_id: Option<&str>,
) -> Result<Option<CompanionVoicePref>, StoreError> {
    Ok(conn
        .query_row(
            "SELECT * FROM companion_voice_prefs WHERE session_id = ? AND channel = ? AND chat_id = ? AND sender_id = ?",
            params![session_id, channel, chat_id, sender_id.unwrap_or_default()],
            pref,
        )
        .optional()?)
}

pub(crate) fn for_session(conn: &Connection, session_id: &str) -> Result<Vec<CompanionVoicePref>, StoreError> {
    query_all(conn, "SELECT * FROM companion_voice_prefs WHERE session_id = ? ORDER BY created_at, rowid", [session_id], pref)
}

fn kept(patch: Maybe<String>, stored: Option<String>) -> Option<String> {
    match patch {
        Maybe::Absent => stored,
        Maybe::Null => None,
        Maybe::Value(v) => Some(v),
    }
}

pub(crate) fn upsert(conn: &Connection, new: &NewVoicePref) -> Result<CompanionVoicePref, StoreError> {
    in_tx(conn, |tx| {
        let before = get(tx, &new.session_id, &new.channel, &new.chat_id, new.sender_id.as_deref())?;
        let now = iso_now();
        let row = CompanionVoicePref {
            session_id: new.session_id.clone(),
            channel: new.channel.clone(),
            chat_id: new.chat_id.clone(),
            sender_id: new.sender_id.clone(),
            stt_lang: kept(new.stt_lang.clone(), before.as_ref().and_then(|b| b.stt_lang.clone())),
            tts_lang: kept(new.tts_lang.clone(), before.as_ref().and_then(|b| b.tts_lang.clone())),
            tts_voice: kept(new.tts_voice.clone(), before.as_ref().and_then(|b| b.tts_voice.clone())),
            voice_replies: new.voice_replies.or_else(|| before.as_ref().map(|b| b.voice_replies)).unwrap_or(VoiceReplies::Off),
            created_at: before.as_ref().map_or_else(|| now.clone(), |b| b.created_at.clone()),
            updated_at: now,
        };
        tx.execute(
            "INSERT INTO companion_voice_prefs (session_id, channel, chat_id, sender_id, stt_lang, tts_lang, tts_voice, voice_replies, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(session_id, channel, chat_id, sender_id) DO UPDATE SET
               stt_lang = ?5, tts_lang = ?6, tts_voice = ?7, voice_replies = ?8, updated_at = ?10",
            params![
                row.session_id,
                row.channel,
                row.chat_id,
                row.sender_id.as_deref().unwrap_or_default(),
                row.stt_lang,
                row.tts_lang,
                row.tts_voice,
                row.voice_replies.as_str(),
                row.created_at,
                row.updated_at,
            ],
        )?;
        Ok(row)
    })
}

impl Store {
    pub async fn voice_get(
        &self,
        session_id: String,
        channel: String,
        chat_id: String,
        sender_id: Option<String>,
    ) -> Result<Option<CompanionVoicePref>, StoreError> {
        self.call(move |conn| get(conn, &session_id, &channel, &chat_id, sender_id.as_deref())).await
    }

    pub async fn voices_for_session(&self, session_id: String) -> Result<Vec<CompanionVoicePref>, StoreError> {
        self.call(move |conn| for_session(conn, &session_id)).await
    }

    pub async fn voice_upsert(&self, new: NewVoicePref) -> Result<CompanionVoicePref, StoreError> {
        self.call(move |conn| upsert(conn, &new)).await
    }
}

#[cfg(test)]
mod tests;

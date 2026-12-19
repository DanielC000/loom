use super::*;
use crate::commondir::tests::barrier;
use crate::testing::{booted, count, mem, race};

fn pref_at(sender: Option<&str>) -> NewVoicePref {
    NewVoicePref {
        session_id: "s1".into(),
        channel: "telegram".into(),
        chat_id: "42".into(),
        sender_id: sender.map(str::to_owned),
        ..NewVoicePref::default()
    }
}

fn text(value: &str) -> Maybe<String> {
    Maybe::Value(value.to_owned())
}

#[test]
fn nothing_is_stored_until_a_pref_is_set() {
    let conn = mem();
    assert_eq!(get(&conn, "s1", "telegram", "42", None).unwrap(), None);
    assert!(for_session(&conn, "s1").unwrap().is_empty());
}

#[test]
fn a_first_insert_uses_the_column_defaults_for_what_is_omitted() {
    let conn = mem();
    let made = upsert(&conn, &NewVoicePref { stt_lang: text("en"), ..pref_at(None) }).unwrap();
    assert_eq!(
        (
            made.stt_lang.as_deref(),
            made.tts_lang.as_deref(),
            made.tts_voice.as_deref(),
            made.voice_replies,
            made.created_at == made.updated_at
        ),
        (Some("en"), None, None, VoiceReplies::Off, true)
    );
    assert_eq!(get(&conn, "s1", "telegram", "42", None).unwrap(), Some(made));
}

#[test]
fn a_direct_route_stores_its_absent_sender_as_the_empty_string_apart_from_every_named_sender() {
    let conn = mem();
    upsert(&conn, &NewVoicePref { stt_lang: text("en"), ..pref_at(None) }).unwrap();
    upsert(&conn, &NewVoicePref { stt_lang: text("fr"), ..pref_at(Some("u1")) }).unwrap();
    let stored: String = conn.query_row("SELECT sender_id FROM companion_voice_prefs WHERE stt_lang = 'en'", [], |r| r.get(0)).unwrap();
    assert_eq!(stored, "");
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_voice_prefs"), 2);
    assert_eq!(get(&conn, "s1", "telegram", "42", None).unwrap().unwrap().sender_id, None);
    assert_eq!(get(&conn, "s1", "telegram", "42", Some("u1")).unwrap().unwrap().sender_id.as_deref(), Some("u1"));
    assert_eq!(get(&conn, "s1", "telegram", "42", Some("u2")).unwrap(), None);
    assert_eq!(for_session(&conn, "s1").unwrap().len(), 2);
}

#[test]
fn a_partial_upsert_keeps_every_field_it_does_not_supply_and_null_clears_one() {
    let conn = mem();
    upsert(&conn, &NewVoicePref { stt_lang: text("en"), voice_replies: Some(VoiceReplies::On), ..pref_at(None) }).unwrap();
    conn.execute("UPDATE companion_voice_prefs SET created_at = 'old'", []).unwrap();
    let second = upsert(&conn, &NewVoicePref { tts_lang: text("fr"), tts_voice: text("amelie"), ..pref_at(None) }).unwrap();
    assert_eq!(
        (
            second.stt_lang.as_deref(),
            second.tts_lang.as_deref(),
            second.tts_voice.as_deref(),
            second.voice_replies,
            second.created_at.as_str()
        ),
        (Some("en"), Some("fr"), Some("amelie"), VoiceReplies::On, "old")
    );
    let cleared = upsert(&conn, &NewVoicePref { stt_lang: Maybe::Null, voice_replies: Some(VoiceReplies::Auto), ..pref_at(None) }).unwrap();
    assert_eq!((cleared.stt_lang.as_deref(), cleared.tts_lang.as_deref(), cleared.voice_replies), (None, Some("fr"), VoiceReplies::Auto));
    assert_eq!(get(&conn, "s1", "telegram", "42", None).unwrap(), Some(cleared));
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_voice_prefs"), 1);
}

#[test]
fn a_stored_reply_mode_reads_as_on_off_or_auto_whatever_its_legacy_form() {
    let conn = mem();
    upsert(&conn, &pref_at(None)).unwrap();
    let read = |set: &str| {
        conn.execute(&format!("UPDATE companion_voice_prefs SET voice_replies = {set}"), []).unwrap();
        get(&conn, "s1", "telegram", "42", None).unwrap().unwrap().voice_replies
    };
    assert_eq!(read("1"), VoiceReplies::On);
    assert_eq!(read("'1'"), VoiceReplies::On);
    assert_eq!(read("0"), VoiceReplies::Off);
    assert_eq!(read("'on'"), VoiceReplies::On);
    assert_eq!(read("'auto'"), VoiceReplies::Auto);
    assert_eq!(read("'off'"), VoiceReplies::Off);
    assert_eq!(read("'loud'"), VoiceReplies::Off);
    assert_eq!(read("2"), VoiceReplies::Off);
}

#[test]
fn a_session_lists_its_prefs_in_creation_order_and_no_other_sessions() {
    let conn = mem();
    for (chat, at) in [("b", "2026-02"), ("a", "2026-01")] {
        upsert(&conn, &NewVoicePref { chat_id: chat.into(), ..pref_at(None) }).unwrap();
        conn.execute("UPDATE companion_voice_prefs SET created_at = ? WHERE chat_id = ?", [at, chat]).unwrap();
    }
    upsert(&conn, &NewVoicePref { session_id: "s2".into(), ..pref_at(None) }).unwrap();
    let order: Vec<String> = for_session(&conn, "s1").unwrap().into_iter().map(|p| p.chat_id).collect();
    assert_eq!(order, ["a", "b"]);
}

#[tokio::test]
async fn the_store_methods_round_trip() {
    let (store, _home) = booted("voice-api").await;
    let made = store.voice_upsert(NewVoicePref { tts_voice: text("v"), ..pref_at(Some("u1")) }).await.unwrap();
    assert_eq!(store.voice_get("s1".into(), "telegram".into(), "42".into(), Some("u1".into())).await.unwrap(), Some(made.clone()));
    assert_eq!(store.voices_for_session("s1".into()).await.unwrap(), vec![made]);
}

/// Atomicity: racing partial upserts that each supply a different field all survive, because each reads what the others wrote.
#[tokio::test]
async fn racing_partial_upserts_of_different_fields_all_survive() {
    let (store, _home) = booted("voice-race").await;
    race(3, |i| {
        let s = store.clone();
        async move {
            let patch = match i {
                0 => NewVoicePref { stt_lang: text("en"), ..pref_at(None) },
                1 => NewVoicePref { tts_lang: text("fr"), ..pref_at(None) },
                _ => NewVoicePref { voice_replies: Some(VoiceReplies::On), ..pref_at(None) },
            };
            s.voice_upsert(patch).await.unwrap();
        }
    })
    .await;
    let stored = store.voices_for_session("s1".into()).await.unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(
        (stored[0].stt_lang.as_deref(), stored[0].tts_lang.as_deref(), stored[0].voice_replies),
        (Some("en"), Some("fr"), VoiceReplies::On)
    );
}

/// Split: every racer reads no row, then writes a whole row built from its own read, so each write replaces the others' field.
#[tokio::test]
async fn the_split_read_then_overwrite_keeps_only_the_last_racers_field() {
    let (store, _home) = booted("voice-race-split").await;
    let gate = barrier(3);
    race(3, |i| {
        let (s, gate) = (store.clone(), gate.clone());
        async move {
            let seen = s.voice_get("s1".into(), "telegram".into(), "42".into(), None).await.unwrap();
            gate.wait().await;
            let (stt, tts, mode) = match i {
                0 => (Some("en"), None, "off"),
                1 => (None, Some("fr"), "off"),
                _ => (None, None, "on"),
            };
            assert!(seen.is_none());
            s.call(move |c| {
                Ok(c.execute(
                    "INSERT INTO companion_voice_prefs (session_id, channel, chat_id, sender_id, stt_lang, tts_lang, voice_replies, created_at, updated_at)
                     VALUES ('s1', 'telegram', '42', '', ?1, ?2, ?3, 't', 't')
                     ON CONFLICT(session_id, channel, chat_id, sender_id) DO UPDATE SET stt_lang = ?1, tts_lang = ?2, voice_replies = ?3",
                    params![stt, tts, mode],
                )?)
            })
            .await
            .unwrap();
        }
    })
    .await;
    let stored = store.voices_for_session("s1".into()).await.unwrap();
    assert_eq!(stored.len(), 1);
    let supplied = [stored[0].stt_lang.is_some(), stored[0].tts_lang.is_some(), stored[0].voice_replies == VoiceReplies::On];
    assert_eq!(supplied.iter().filter(|set| **set).count(), 1, "only one racer's field survives");
}

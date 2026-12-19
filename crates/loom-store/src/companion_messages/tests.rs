use super::*;
use crate::commondir::tests::barrier;
use crate::testing::{booted, count, insert_row, mem, race, seed_session};

const N: usize = 12;
const IN_APP: &str = "in-app";

fn turn(id: &str, channel: &str, author: MessageAuthor, text: &str, at: &str) -> NewCompanionMessage {
    NewCompanionMessage {
        id: id.into(),
        session_id: "s1".into(),
        channel: channel.into(),
        chat_id: "chat".into(),
        author,
        text: text.into(),
        created_at: at.into(),
        via_voice: false,
        proactive: false,
    }
}

fn put(conn: &Connection, id: &str, at: &str) {
    insert(conn, &turn(id, IN_APP, MessageAuthor::User, id, at)).unwrap();
}

fn at(i: usize) -> String {
    format!("2026-01-01T00:{:02}:{:02}.000Z", i / 60, i % 60)
}

fn fixture() -> Connection {
    let conn = mem();
    seed_session(&conn, "s1", &[]);
    conn
}

fn ids(rows: Vec<CompanionMessage>) -> Vec<String> {
    rows.into_iter().map(|m| m.id).collect()
}

fn open_conversations(conn: &Connection) -> i64 {
    count(conn, "SELECT COUNT(*) FROM companion_conversations WHERE ended_at IS NULL")
}

/// Rows already in the ring buffer of conversation 1, as a long-lived companion would hold.
fn prefill(conn: &Connection, rows: usize) {
    insert_row(conn, "companion_conversations", &[("session_id", "s1"), ("seq", "1"), ("started_at", "2026-01-01T00:00:00.000Z")]);
    for i in 0..rows {
        let created = format!("2026-01-01T00:00:00.{i:03}Z");
        insert_row(
            conn,
            "companion_messages",
            &[("id", &format!("old{i}")), ("session_id", "s1"), ("channel", IN_APP), ("created_at", &created), ("conversation_seq", "1")],
        );
    }
}

#[test]
fn the_first_message_opens_conversation_one_and_later_ones_reuse_it() {
    let conn = fixture();
    assert!(list_current(&conn, "s1").unwrap().is_empty());
    put(&conn, "m1", &at(1));
    put(&conn, "m2", &at(2));
    let seqs: Vec<i64> = list_all(&conn, "s1").unwrap().iter().map(|m| m.conversation_seq).collect();
    assert_eq!(seqs, [1, 1]);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_conversations"), 1);
    assert_eq!(open_conversations(&conn), 1);
}

#[test]
fn a_session_with_closed_conversations_and_none_open_opens_the_next_after_the_highest() {
    let conn = fixture();
    put(&conn, "m1", &at(1));
    conn.execute("UPDATE companion_conversations SET ended_at = 't'", []).unwrap();
    put(&conn, "m2", &at(2));
    assert_eq!(list_all(&conn, "s1").unwrap().iter().map(|m| m.conversation_seq).collect::<Vec<_>>(), [1, 2]);
}

#[test]
fn a_turn_keeps_every_field_it_was_recorded_with() {
    let conn = fixture();
    let spoken =
        NewCompanionMessage { via_voice: true, proactive: true, ..turn("m1", "telegram", MessageAuthor::Companion, "hello", &at(1)) };
    insert(&conn, &spoken).unwrap();
    assert_eq!(
        list_all(&conn, "s1").unwrap(),
        vec![CompanionMessage {
            id: "m1".into(),
            session_id: "s1".into(),
            channel: "telegram".into(),
            chat_id: "chat".into(),
            author: MessageAuthor::Companion,
            text: "hello".into(),
            created_at: at(1),
            via_voice: true,
            conversation_seq: 1,
            proactive: true,
        }]
    );
}

#[test]
fn history_lists_oldest_first_with_insertion_order_breaking_a_tie_and_one_channel_apart_from_the_rest() {
    let conn = fixture();
    insert(&conn, &turn("a", IN_APP, MessageAuthor::User, "a", &at(2))).unwrap();
    insert(&conn, &turn("b", "telegram", MessageAuthor::User, "b", &at(1))).unwrap();
    insert(&conn, &turn("c", IN_APP, MessageAuthor::Companion, "c", &at(2))).unwrap();
    assert_eq!(ids(list_all(&conn, "s1").unwrap()), ["b", "a", "c"]);
    assert_eq!(ids(list(&conn, "s1", IN_APP).unwrap()), ["a", "c"]);
    assert_eq!(ids(list(&conn, "s1", "telegram").unwrap()), ["b"]);
    assert!(list(&conn, "s1", "nope").unwrap().is_empty());
    assert!(list_all(&conn, "ghost").unwrap().is_empty());
}

#[test]
fn the_latest_user_time_reads_only_the_owners_rows_of_that_channel() {
    let conn = fixture();
    assert_eq!(latest_user_at(&conn, "s1", IN_APP).unwrap(), None);
    insert(&conn, &turn("u1", IN_APP, MessageAuthor::User, "x", &at(1))).unwrap();
    insert(&conn, &turn("u2", IN_APP, MessageAuthor::User, "x", &at(3))).unwrap();
    insert(&conn, &turn("c1", IN_APP, MessageAuthor::Companion, "x", &at(9))).unwrap();
    insert(&conn, &turn("u3", "telegram", MessageAuthor::User, "x", &at(7))).unwrap();
    assert_eq!(latest_user_at(&conn, "s1", IN_APP).unwrap(), Some(at(3)));
    assert_eq!(latest_user_at(&conn, "s1", "telegram").unwrap(), Some(at(7)));
    assert_eq!(latest_user_at(&conn, "s1", "other").unwrap(), None);
}

#[test]
fn the_last_delivery_is_the_newest_companion_reply_on_any_channel_and_conversation() {
    let conn = fixture();
    assert_eq!(last_delivery(&conn, "s1").unwrap(), None);
    insert(&conn, &turn("c1", IN_APP, MessageAuthor::Companion, "x", &at(1))).unwrap();
    conversation_new(&conn, "s1").unwrap();
    insert(&conn, &turn("c2", "telegram", MessageAuthor::Companion, "x", &at(2))).unwrap();
    insert(&conn, &turn("tie", "telegram", MessageAuthor::Companion, "x", &at(2))).unwrap();
    insert(&conn, &turn("u1", IN_APP, MessageAuthor::User, "x", &at(5))).unwrap();
    assert_eq!(last_delivery(&conn, "s1").unwrap().map(|m| m.id), Some("tie".to_owned()));
}

#[test]
fn clearing_a_channel_removes_only_its_messages_and_keeps_the_conversations() {
    let conn = fixture();
    insert(&conn, &turn("a", IN_APP, MessageAuthor::User, "a", &at(1))).unwrap();
    insert(&conn, &turn("b", "telegram", MessageAuthor::User, "b", &at(2))).unwrap();
    clear(&conn, "s1", IN_APP).unwrap();
    clear(&conn, "s1", IN_APP).unwrap();
    clear(&conn, "ghost", IN_APP).unwrap();
    assert_eq!(ids(list_all(&conn, "s1").unwrap()), ["b"]);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_conversations"), 1);
}

#[test]
fn a_new_conversation_closes_the_open_one_and_opens_the_next() {
    let conn = fixture();
    put(&conn, "m1", &at(1));
    conversation_new(&conn, "s1").unwrap();
    assert_eq!(open_conversations(&conn), 1);
    assert!(list_current(&conn, "s1").unwrap().is_empty());
    put(&conn, "m2", &at(2));
    assert_eq!(ids(list_current(&conn, "s1").unwrap()), ["m2"]);
    assert_eq!(ids(list_for_conversation(&conn, "s1", 1).unwrap()), ["m1"]);
    assert_eq!(ids(list_all(&conn, "s1").unwrap()), ["m1", "m2"]);
    let ended =
        query_all(&conn, "SELECT ended_at FROM companion_conversations ORDER BY seq", [], |r| r.get::<_, Option<String>>(0)).unwrap();
    assert_eq!((ended[0].is_some(), ended[1].is_none()), (true, true));
    assert!(list_for_conversation(&conn, "s1", 99).unwrap().is_empty());
}

#[test]
fn a_new_conversation_on_a_session_with_none_opens_conversation_one() {
    let conn = fixture();
    conversation_new(&conn, "s1").unwrap();
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_conversations WHERE seq = 1 AND ended_at IS NULL"), 1);
}

#[test]
fn new_with_nothing_sent_reuses_the_empty_open_conversation_and_never_evicts_history() {
    let conn = fixture();
    for i in 1..=10 {
        put(&conn, &format!("m{i}"), &at(i));
        conversation_new(&conn, "s1").unwrap();
    }
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_conversations"), 11);
    for _ in 0..30 {
        conversation_new(&conn, "s1").unwrap();
    }
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_conversations"), 11);
    assert_eq!(list_all(&conn, "s1").unwrap().len(), 10);
    assert_eq!(open_conversations(&conn), 1);
}

#[test]
fn the_oldest_conversations_are_evicted_once_more_than_twenty_are_held() {
    let conn = fixture();
    for i in 1..=22 {
        put(&conn, &format!("m{i}"), &at(i));
        conversation_new(&conn, "s1").unwrap();
        if i == 19 {
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_conversations"), 20, "twenty are kept");
            assert_eq!(list_all(&conn, "s1").unwrap().len(), 19);
        }
    }
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM companion_conversations"), 20);
    assert_eq!(count(&conn, "SELECT MIN(seq) FROM companion_conversations"), 4);
    let kept = ids(list_all(&conn, "s1").unwrap());
    assert_eq!((kept.len(), kept[0].as_str()), (19, "m4"));
    assert_eq!(conversations(&conn, "s1").unwrap().len(), 19);
}

#[test]
fn eviction_is_per_session() {
    let conn = fixture();
    seed_session(&conn, "s2", &[]);
    insert(&conn, &NewCompanionMessage { session_id: "s2".into(), ..turn("other", IN_APP, MessageAuthor::User, "x", &at(1)) }).unwrap();
    for i in 1..=25 {
        put(&conn, &format!("m{i}"), &at(i));
        conversation_new(&conn, "s1").unwrap();
    }
    assert_eq!(ids(list_all(&conn, "s2").unwrap()), ["other"]);
}

#[test]
fn the_conversation_list_is_newest_first_skips_empty_ones_and_previews_the_first_message() {
    let conn = fixture();
    put(&conn, "m1", &at(1));
    insert(&conn, &turn("m1b", IN_APP, MessageAuthor::Companion, "second", &at(2))).unwrap();
    conversation_new(&conn, "s1").unwrap();
    insert(&conn, &turn("m2", IN_APP, MessageAuthor::User, "  hello \n\t world  ", &at(3))).unwrap();
    conversation_new(&conn, "s1").unwrap();
    let list = conversations(&conn, "s1").unwrap();
    assert_eq!(list.iter().map(|c| c.seq).collect::<Vec<_>>(), [2, 1]);
    assert_eq!((list[0].message_count, list[0].preview.as_deref(), list[0].ended_at.is_some()), (1, Some("hello world"), true));
    assert_eq!((list[1].message_count, list[1].preview.as_deref()), (2, Some("m1")));
    assert!(list.iter().all(|c| c.session_id == "s1"));
    assert!(conversations(&conn, "ghost").unwrap().is_empty());
}

#[test]
fn the_open_conversation_lists_with_no_end() {
    let conn = fixture();
    put(&conn, "m1", &at(1));
    assert_eq!(conversations(&conn, "s1").unwrap()[0].ended_at, None);
}

#[test]
fn a_preview_collapses_javascript_whitespace_and_cuts_at_120_utf16_units() {
    assert_eq!(one_line_preview("  a \u{a0}\u{2003}\n\t b\u{feff} "), "a b");
    assert_eq!(one_line_preview("a\u{85}b"), "a\u{85}b");
    assert_eq!(one_line_preview(""), "");
    assert_eq!(one_line_preview(" \n "), "");
    let exact = "a".repeat(120);
    assert_eq!(one_line_preview(&exact), exact);
    assert_eq!(one_line_preview(&"a".repeat(121)), format!("{exact}…"));
    let spaced = format!("{}   {}", "a".repeat(60), "b".repeat(60));
    assert_eq!(one_line_preview(&spaced).chars().count(), 121);
    let emoji = "😀".repeat(70);
    assert_eq!(one_line_preview(&emoji), format!("{}…", "😀".repeat(60)));
    let straddling = format!("{}😀", "a".repeat(119));
    assert_eq!(one_line_preview(&straddling), format!("{}\u{fffd}…", "a".repeat(119)));
}

#[test]
fn the_ring_buffer_keeps_the_newest_200_of_one_channel_and_conversation() {
    let conn = fixture();
    for i in 0..3 {
        insert(&conn, &turn(&format!("tg{i}"), "telegram", MessageAuthor::User, "x", &at(i))).unwrap();
    }
    for i in 0..205 {
        put(&conn, &format!("m{i}"), &format!("2026-02-01T00:00:00.{i:03}Z"));
    }
    let kept = ids(list(&conn, "s1", IN_APP).unwrap());
    assert_eq!((kept.len(), kept[0].as_str(), kept[199].as_str()), (200, "m5", "m204"));
    assert_eq!(list(&conn, "s1", "telegram").unwrap().len(), 3);
    conversation_new(&conn, "s1").unwrap();
    put(&conn, "next", "2026-03-01T00:00:00.000Z");
    assert_eq!(list_for_conversation(&conn, "s1", 1).unwrap().len(), 203);
    assert_eq!(list_current(&conn, "s1").unwrap().len(), 1);
}

#[test]
fn a_prune_ties_on_time_by_insertion_order() {
    let conn = fixture();
    for i in 0..202 {
        put(&conn, &format!("m{i}"), "2026-01-01T00:00:00.000Z");
    }
    let kept = ids(list(&conn, "s1", IN_APP).unwrap());
    assert_eq!((kept.len(), kept[0].as_str()), (200, "m2"));
}

#[tokio::test]
async fn the_store_methods_round_trip() {
    let (store, _home) = booted("messages-api").await;
    store
        .call(|c| {
            seed_session(c, "s1", &[]);
            Ok(())
        })
        .await
        .unwrap();
    store.message_insert(turn("m1", IN_APP, MessageAuthor::User, "hi there", &at(1))).await.unwrap();
    store.message_insert(turn("m2", IN_APP, MessageAuthor::Companion, "hello", &at(2))).await.unwrap();
    assert_eq!(ids(store.messages_list("s1".into(), IN_APP.into()).await.unwrap()), ["m1", "m2"]);
    assert_eq!(store.message_latest_user_at("s1".into(), IN_APP.into()).await.unwrap(), Some(at(1)));
    assert_eq!(store.message_last_delivery("s1".into()).await.unwrap().map(|m| m.id), Some("m2".to_owned()));
    assert_eq!(store.messages_list_all("s1".into()).await.unwrap().len(), 2);
    assert_eq!(store.messages_list_current("s1".into()).await.unwrap().len(), 2);
    assert_eq!(store.messages_list_for_conversation("s1".into(), 1).await.unwrap().len(), 2);
    assert_eq!(store.conversations_list("s1".into()).await.unwrap()[0].preview.as_deref(), Some("hi there"));
    store.conversation_new("s1".into()).await.unwrap();
    assert!(store.messages_list_current("s1".into()).await.unwrap().is_empty());
    store.messages_clear("s1".into(), IN_APP.into()).await.unwrap();
    assert!(store.messages_list_all("s1".into()).await.unwrap().is_empty());
}

/// Atomicity: racing first messages open one conversation between them.
#[tokio::test]
async fn racing_first_messages_open_one_conversation() {
    let (store, _home) = booted("messages-first").await;
    store
        .call(|c| {
            seed_session(c, "s1", &[]);
            Ok(())
        })
        .await
        .unwrap();
    race(N, |i| {
        let s = store.clone();
        async move { s.message_insert(turn(&format!("m{i}"), IN_APP, MessageAuthor::User, "x", &at(i))).await.unwrap() }
    })
    .await;
    let (open, total, seqs) = store
        .call(|c| {
            Ok((
                open_conversations(c),
                count(c, "SELECT COUNT(*) FROM companion_conversations"),
                count(c, "SELECT COUNT(DISTINCT conversation_seq) FROM companion_messages"),
            ))
        })
        .await
        .unwrap();
    assert_eq!((open, total, seqs), (1, 1, 1));
    assert_eq!(store.messages_list_all("s1".into()).await.unwrap().len(), N);
}

/// Split: every racer finds no open conversation, then every racer opens its own, so the conversation seq is not stable.
#[tokio::test]
async fn the_split_open_check_then_open_leaves_a_conversation_open_per_racer() {
    let (store, _home) = booted("messages-first-split").await;
    store
        .call(|c| {
            seed_session(c, "s1", &[]);
            Ok(())
        })
        .await
        .unwrap();
    let gate = barrier(N);
    let found = race(N, |_| {
        let (s, gate) = (store.clone(), gate.clone());
        async move {
            let found = s.call(|c| open_seq(c, "s1")).await.unwrap();
            gate.wait().await;
            s.call(|c| open_next(c, "s1", "t")).await.unwrap();
            found
        }
    })
    .await;
    assert!(found.iter().all(Option::is_none), "every racer's read found no open conversation");
    let open = store.call(|c| Ok(open_conversations(c))).await.unwrap();
    assert_eq!(open, i64::try_from(N).unwrap());
}

/// Racing inserts into a nearly full ring buffer leave exactly 200 rows, all of one conversation. A plain race test: the insert
/// and its prune converge even as two calls, so it pins the cap, not the transaction.
#[tokio::test]
async fn racing_inserts_keep_the_ring_buffer_at_exactly_200_in_one_conversation() {
    let (store, _home) = booted("messages-ring").await;
    store
        .call(|c| {
            seed_session(c, "s1", &[]);
            prefill(c, 195);
            Ok(())
        })
        .await
        .unwrap();
    race(N, |i| {
        let s = store.clone();
        async move {
            s.message_insert(turn(&format!("new{i}"), IN_APP, MessageAuthor::User, "x", &format!("2026-02-01T00:00:{i:02}.000Z")))
                .await
                .unwrap()
        }
    })
    .await;
    let rows = store.messages_list_all("s1".into()).await.unwrap();
    assert_eq!(rows.len(), 200);
    assert!(rows.iter().all(|m| m.conversation_seq == 1));
    assert_eq!(rows.iter().filter(|m| m.id.starts_with("new")).count(), N, "the newest rows are the ones kept");
    assert_eq!(store.call(|c| Ok(count(c, "SELECT COUNT(*) FROM companion_conversations"))).await.unwrap(), 1);
}

/// A control for the race test above, not a split of the shipped statements (insert then prune converges whatever the order):
/// a design that checks for room and then inserts without pruning overflows the buffer under the same race.
#[tokio::test]
async fn a_room_check_then_insert_design_overflows_the_ring_buffer_under_the_same_race() {
    let (store, _home) = booted("messages-ring-split").await;
    store
        .call(|c| {
            seed_session(c, "s1", &[]);
            prefill(c, 195);
            Ok(())
        })
        .await
        .unwrap();
    let gate = barrier(N);
    let room = race(N, |i| {
        let (s, gate) = (store.clone(), gate.clone());
        async move {
            let held = s.call(|c| Ok(count(c, "SELECT COUNT(*) FROM companion_messages"))).await.unwrap();
            gate.wait().await;
            if held < MAX_MESSAGES {
                s.call(move |c| {
                    Ok(c.execute(
                        "INSERT INTO companion_messages (id, session_id, channel, chat_id, author, text, created_at, conversation_seq) VALUES (?, 's1', 'in-app', 'c', 'user', 'x', 't', 1)",
                        [format!("new{i}")],
                    )?)
                })
                .await
                .unwrap();
            }
            held
        }
    })
    .await;
    assert!(room.iter().all(|held| *held == 195));
    assert_eq!(store.messages_list_all("s1".into()).await.unwrap().len(), 195 + N);
}

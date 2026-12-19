use super::*;
use crate::commondir::tests::barrier;
use crate::testing::{booted, mem, race, seed_session, session_column};

const RACERS: usize = 8;
const T1: &str = "2026-01-01T00:00:00.000Z";
const T2: &str = "2026-01-02T00:00:00.000Z";

fn pending(conn: &Connection, id: &str) -> Option<(String, Option<String>, i64)> {
    pending_owner_message(conn, id).unwrap().map(|p| (p.excerpt, p.at, p.count))
}

#[test]
fn a_fresh_session_reads_as_watching_with_nothing_unanswered_and_a_missing_one_reads_none() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    let idle = idle_nudge_state(&conn, "s").unwrap().unwrap();
    assert_eq!((idle.policy.as_str(), idle.unanswered, idle.snooze_until, idle.last_idle_nudge_at), ("watching", 0, None, None));
    let context = context_nudge_state(&conn, "s").unwrap().unwrap();
    assert_eq!((context.policy.as_str(), context.unanswered, context.last_context_nudge_at), ("watching", 0, None));
    assert_eq!((idle_nudge_state(&conn, "nope").unwrap(), context_nudge_state(&conn, "nope").unwrap()), (None, None));
}

#[test]
fn the_idle_policy_a_nudge_a_disposition_and_the_reset_each_touch_their_own_columns() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    assert!(set_idle_nudge_policy(&conn, "s", "snoozed", Some(T2)).unwrap());
    assert!(record_idle_nudge(&conn, "s", T1).unwrap());
    assert!(stamp_idle_disposition_at(&conn, "s", T2).unwrap());
    let idle = idle_nudge_state(&conn, "s").unwrap().unwrap();
    assert_eq!(
        (
            idle.policy.as_str(),
            idle.snooze_until.as_deref(),
            idle.last_idle_nudge_at.as_deref(),
            idle.unanswered,
            idle.idle_disposition_at.as_deref()
        ),
        ("snoozed", Some(T2), Some(T1), 1, Some(T2))
    );
    assert!(reset_idle_nudge_state(&conn, "s").unwrap());
    let idle = idle_nudge_state(&conn, "s").unwrap().unwrap();
    assert_eq!((idle.policy.as_str(), idle.snooze_until, idle.unanswered), ("watching", None, 0));
    assert_eq!(idle.last_idle_nudge_at.as_deref(), Some(T1), "the reset keeps when the last nudge fired");
    assert_eq!(idle.idle_disposition_at.as_deref(), Some(T2));
}

#[test]
fn the_context_nudge_counts_and_escalates() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    record_context_nudge(&conn, "s", T1).unwrap();
    record_context_nudge(&conn, "s", T2).unwrap();
    assert!(set_context_nudge_policy(&conn, "s", "escalated").unwrap());
    let state = context_nudge_state(&conn, "s").unwrap().unwrap();
    assert_eq!((state.policy.as_str(), state.unanswered, state.last_context_nudge_at.as_deref()), ("escalated", 2, Some(T2)));
}

async fn session_store(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            seed_session(c, "s", &[]);
            seed_session(c, "new", &[]);
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

async fn column(store: &Store, id: &'static str, column: &'static str) -> Option<String> {
    store.call(move |c| Ok(session_column(c, id, column))).await.unwrap()
}

#[tokio::test]
async fn racing_nudges_each_count() {
    let (store, _home) = session_store("nudge-race").await;
    race(RACERS, |_| async {
        store.session_record_idle_nudge("s".into(), T1.into()).await.unwrap();
        store.session_record_context_nudge("s".into(), T1.into()).await.unwrap();
    })
    .await;
    assert_eq!(column(&store, "s", "idle_nudge_unanswered").await.as_deref(), Some("8"));
    assert_eq!(column(&store, "s", "context_nudge_unanswered").await.as_deref(), Some("8"));
}

#[tokio::test]
async fn a_nudge_counter_split_into_read_then_write_loses_every_increment_but_one() {
    let (store, _home) = session_store("nudge-split").await;
    let store = &store;
    let gate = barrier(RACERS);
    race(RACERS, |_| {
        let gate = gate.clone();
        async move {
            let seen = store.session_idle_nudge_state("s".into()).await.unwrap().unwrap().unanswered;
            gate.wait().await;
            store.call(move |c| Ok(c.execute("UPDATE sessions SET idle_nudge_unanswered = ? WHERE id = 's'", [seen + 1])?)).await.unwrap();
        }
    })
    .await;
    assert_eq!(column(store, "s", "idle_nudge_unanswered").await.as_deref(), Some("1"));
}

#[test]
fn the_first_owner_message_keeps_its_excerpt_and_time_and_later_ones_only_count() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    assert_eq!(pending(&conn, "s"), None);
    assert!(record_pending_owner_message(&conn, "s", "the real ask", T1).unwrap());
    record_pending_owner_message(&conn, "s", "ok", T2).unwrap();
    assert_eq!(pending(&conn, "s"), Some(("the real ask".into(), Some(T1.into()), 2)));
    assert!(clear_pending_owner_message(&conn, "s").unwrap());
    assert_eq!(pending(&conn, "s"), None);
    record_pending_owner_message(&conn, "s", "next", T2).unwrap();
    assert_eq!(pending(&conn, "s"), Some(("next".into(), Some(T2.into()), 1)), "a cleared episode starts again at one");
    assert!(!record_pending_owner_message(&conn, "nope", "x", T1).unwrap());
}

#[test]
fn an_empty_excerpt_is_no_open_episode() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    record_pending_owner_message(&conn, "s", "", T1).unwrap();
    assert_eq!(pending(&conn, "s"), None);
}

#[tokio::test]
async fn racing_owner_messages_keep_the_first_excerpt_and_count_every_one() {
    let (store, _home) = session_store("pending-race").await;
    race(RACERS, |i| store.session_record_pending_owner_message("s".into(), format!("m{i}"), format!("2026-01-0{}T00:00:00.000Z", i + 1)))
        .await;
    let episode = store.session_pending_owner_message("s".into()).await.unwrap().unwrap();
    assert_eq!(episode.count, RACERS as i64);
    let first = episode.excerpt.strip_prefix('m').unwrap().parse::<usize>().unwrap();
    assert_eq!(
        episode.at.as_deref(),
        Some(format!("2026-01-0{}T00:00:00.000Z", first + 1).as_str()),
        "excerpt and time belong to one message"
    );
}

#[tokio::test]
async fn an_owner_message_split_into_read_then_write_restarts_the_episode_for_every_racer() {
    let (store, _home) = session_store("pending-split").await;
    let store = &store;
    let gate = barrier(RACERS);
    race(RACERS, |i| {
        let gate = gate.clone();
        async move {
            let open = store.session_pending_owner_message("s".into()).await.unwrap();
            gate.wait().await;
            if open.is_none() {
                let excerpt = format!("m{i}");
                store.call(move |c| Ok(c.execute("UPDATE sessions SET pending_owner_msg_excerpt = ?, pending_owner_msg_at = ?, pending_owner_msg_count = 1 WHERE id = 's'", [&excerpt, T1])?)).await.unwrap();
            }
        }
    })
    .await;
    assert_eq!(column(store, "s", "pending_owner_msg_count").await.as_deref(), Some("1"), "eight messages counted as one");
}

fn two_sessions(conn: &Connection) {
    seed_session(conn, "old", &[]);
    seed_session(conn, "new", &[]);
}

#[test]
fn a_reparent_moves_the_episode_overwrites_the_target_and_clears_the_source() {
    let conn = mem();
    two_sessions(&conn);
    assert!(!reparent_pending_owner_message(&conn, "old", "new").unwrap(), "nothing open, nothing moves");
    record_pending_owner_message(&conn, "old", "ask", T1).unwrap();
    record_pending_owner_message(&conn, "old", "ok", T2).unwrap();
    record_pending_owner_message(&conn, "new", "target's own", T1).unwrap();
    assert!(reparent_pending_owner_message(&conn, "old", "new").unwrap());
    assert_eq!(pending(&conn, "new"), Some(("ask".into(), Some(T1.into()), 2)));
    assert_eq!(pending(&conn, "old"), None);
    assert_eq!(session_column(&conn, "old", "pending_owner_msg_count").as_deref(), Some("0"));
}

#[test]
fn a_merge_keeps_the_earlier_episode_and_sums_the_counts() {
    let conn = mem();
    two_sessions(&conn);
    assert!(!merge_pending_owner_message(&conn, "old", "new").unwrap());

    record_pending_owner_message(&conn, "old", "older", T1).unwrap();
    record_pending_owner_message(&conn, "new", "newer", T2).unwrap();
    record_pending_owner_message(&conn, "new", "again", T2).unwrap();
    assert!(merge_pending_owner_message(&conn, "old", "new").unwrap());
    assert_eq!(pending(&conn, "new"), Some(("older".into(), Some(T1.into()), 3)));
    assert_eq!(pending(&conn, "old"), None);

    record_pending_owner_message(&conn, "old", "later", T2).unwrap();
    merge_pending_owner_message(&conn, "old", "new").unwrap();
    assert_eq!(pending(&conn, "new"), Some(("older".into(), Some(T1.into()), 4)), "the target's earlier episode stays");
}

#[test]
fn a_merge_into_an_empty_target_is_a_move_and_a_time_that_does_not_parse_never_wins() {
    let conn = mem();
    two_sessions(&conn);
    record_pending_owner_message(&conn, "old", "ask", T1).unwrap();
    merge_pending_owner_message(&conn, "old", "new").unwrap();
    assert_eq!(pending(&conn, "new"), Some(("ask".into(), Some(T1.into()), 1)));

    record_pending_owner_message(&conn, "old", "garbled", "not a time").unwrap();
    merge_pending_owner_message(&conn, "old", "new").unwrap();
    assert_eq!(pending(&conn, "new"), Some(("ask".into(), Some(T1.into()), 2)), "unparseable is not earlier, as NaN < x is false");
}

async fn total_count(store: &Store) -> i64 {
    store.call(|c| Ok(c.query_row("SELECT sum(pending_owner_msg_count) FROM sessions", [], |r| r.get(0))?)).await.unwrap()
}

#[tokio::test]
async fn a_message_landing_on_the_source_before_or_after_a_reparent_is_never_lost() {
    let (store, _home) = session_store("reparent-order").await;
    store.session_record_pending_owner_message("s".into(), "ask".into(), T1.into()).await.unwrap();
    store.session_record_pending_owner_message("s".into(), "before".into(), T1.into()).await.unwrap();
    store.session_reparent_pending_owner_message("s".into(), "new".into()).await.unwrap();
    store.session_record_pending_owner_message("s".into(), "after".into(), T2.into()).await.unwrap();
    assert_eq!(total_count(&store).await, 3);
}

#[tokio::test]
async fn a_reparent_racing_new_messages_on_the_source_loses_none() {
    let (store, _home) = session_store("reparent-race").await;
    store.session_record_pending_owner_message("s".into(), "ask".into(), T1.into()).await.unwrap();
    let store_ref = &store;
    race(RACERS + 1, |i| async move {
        if i == 0 {
            store_ref.session_reparent_pending_owner_message("s".into(), "new".into()).await.map(|_| ())
        } else {
            store_ref.session_record_pending_owner_message("s".into(), format!("m{i}"), T2.into()).await.map(|_| ())
        }
    })
    .await
    .into_iter()
    .for_each(|r| r.unwrap());
    assert_eq!(total_count(&store).await, 1 + RACERS as i64);
}

#[tokio::test]
async fn a_reparent_split_into_read_then_move_wipes_a_message_that_landed_in_between() {
    let (store, _home) = session_store("reparent-split").await;
    store.session_record_pending_owner_message("s".into(), "ask".into(), T1.into()).await.unwrap();
    let seen = store.session_pending_owner_message("s".into()).await.unwrap().unwrap();
    store.session_record_pending_owner_message("s".into(), "landed in between".into(), T2.into()).await.unwrap();
    store
        .call(move |c| {
            write_pending_owner_message(c, "new", &seen.excerpt, seen.at.as_deref(), seen.count)?;
            clear_pending_owner_message(c, "s")?;
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(total_count(&store).await, 1, "two messages arrived, one is counted");
}

#[test]
fn a_merge_keeps_the_target_when_only_the_target_time_is_unparseable() {
    let conn = mem();
    two_sessions(&conn);
    record_pending_owner_message(&conn, "old", "valid", T1).unwrap();
    record_pending_owner_message(&conn, "new", "garbled target", "not a time").unwrap();
    merge_pending_owner_message(&conn, "old", "new").unwrap();
    assert_eq!(pending(&conn, "new"), Some(("garbled target".into(), Some("not a time".into()), 2)), "NaN compares false both ways");
    assert_eq!(pending(&conn, "old"), None);
}

async fn merge_store(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = session_store(tag).await;
    store.session_record_pending_owner_message("s".into(), "source ask".into(), T1.into()).await.unwrap();
    store.session_record_pending_owner_message("new".into(), "target ask".into(), T2.into()).await.unwrap();
    (store, home)
}

#[tokio::test]
async fn a_merge_racing_records_on_both_sessions_loses_no_count() {
    let (store, _home) = merge_store("merge-race").await;
    let store_ref = &store;
    race(2 * RACERS + 1, |i| async move {
        match i {
            0 => store_ref.session_merge_pending_owner_message("s".into(), "new".into()).await.map(|_| ()),
            i if i % 2 == 1 => store_ref.session_record_pending_owner_message("s".into(), format!("m{i}"), T2.into()).await.map(|_| ()),
            i => store_ref.session_record_pending_owner_message("new".into(), format!("m{i}"), T2.into()).await.map(|_| ()),
        }
    })
    .await
    .into_iter()
    .for_each(|r| r.unwrap());
    assert_eq!(total_count(&store).await, 2 + 2 * RACERS as i64);
}

#[tokio::test]
async fn a_merge_racing_records_on_the_target_clears_the_source_and_loses_no_count() {
    let (store, _home) = merge_store("merge-race-target").await;
    let store_ref = &store;
    race(RACERS + 1, |i| async move {
        if i == 0 {
            store_ref.session_merge_pending_owner_message("s".into(), "new".into()).await.map(|_| ())
        } else {
            store_ref.session_record_pending_owner_message("new".into(), format!("m{i}"), T2.into()).await.map(|_| ())
        }
    })
    .await
    .into_iter()
    .for_each(|r| r.unwrap());
    assert_eq!(column(&store, "s", "pending_owner_msg_count").await.as_deref(), Some("0"));
    assert_eq!(column(&store, "s", "pending_owner_msg_excerpt").await, None);
    assert_eq!(column(&store, "new", "pending_owner_msg_count").await.as_deref(), Some(&*(2 + RACERS).to_string()));
}

#[tokio::test]
async fn a_record_landing_before_or_after_a_merge_is_never_lost() {
    let (store, _home) = merge_store("merge-order").await;
    store.session_record_pending_owner_message("new".into(), "before".into(), T2.into()).await.unwrap();
    store.session_merge_pending_owner_message("s".into(), "new".into()).await.unwrap();
    store.session_record_pending_owner_message("new".into(), "after".into(), T2.into()).await.unwrap();
    store.session_record_pending_owner_message("s".into(), "after on source".into(), T2.into()).await.unwrap();
    assert_eq!(total_count(&store).await, 5);
}

#[tokio::test]
async fn a_merge_split_into_read_then_write_loses_a_record_that_landed_on_the_target() {
    let (store, _home) = merge_store("merge-split").await;
    let source = store.session_pending_owner_message("s".into()).await.unwrap().unwrap();
    let target = store.session_pending_owner_message("new".into()).await.unwrap().unwrap();
    store.session_record_pending_owner_message("new".into(), "landed in between".into(), T2.into()).await.unwrap();
    store
        .call(move |c| {
            write_pending_owner_message(c, "new", &source.excerpt, source.at.as_deref(), source.count + target.count)?;
            clear_pending_owner_message(c, "s")?;
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(total_count(&store).await, 2, "three messages arrived, two are counted");
}

/// Aborts the clear of the source row, the last write of a move, so everything before it must be undone.
fn abort_on_clearing(conn: &Connection, id: &str) {
    conn.execute_batch(&format!(
        "CREATE TRIGGER abort_clear BEFORE UPDATE ON sessions WHEN NEW.id = '{id}' AND NEW.pending_owner_msg_count = 0
         BEGIN SELECT RAISE(ABORT, 'clear refused'); END;"
    ))
    .unwrap();
}

fn rollback_fixture() -> Connection {
    let conn = mem();
    two_sessions(&conn);
    record_pending_owner_message(&conn, "old", "source ask", T1).unwrap();
    record_pending_owner_message(&conn, "new", "target ask", T2).unwrap();
    abort_on_clearing(&conn, "old");
    conn
}

fn untouched(conn: &Connection) {
    assert_eq!(pending(conn, "old"), Some(("source ask".into(), Some(T1.into()), 1)), "the source still holds its episode");
    assert_eq!(pending(conn, "new"), Some(("target ask".into(), Some(T2.into()), 1)), "the target was not written");
}

#[test]
fn a_merge_whose_clear_fails_leaves_both_sessions_as_they_were() {
    let conn = rollback_fixture();
    assert!(merge_pending_owner_message(&conn, "old", "new").is_err());
    untouched(&conn);
}

#[test]
fn a_reparent_whose_clear_fails_leaves_both_sessions_as_they_were() {
    let conn = rollback_fixture();
    assert!(reparent_pending_owner_message(&conn, "old", "new").is_err());
    untouched(&conn);
}

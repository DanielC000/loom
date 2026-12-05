use super::*;
use crate::commondir::tests::barrier;
use crate::testing::{booted, mem, race, seed_session, session_column};

#[test]
fn a_park_stamps_until_and_error_and_the_on_exit_clear_leaves_the_error_alone() {
    let conn = mem();
    seed_session(&conn, "s", &[("last_activity", "old")]);
    assert!(set_rate_limited_until(&conn, "s", Some("2026-01-01T00:00:00.000Z"), Some("capped")).unwrap());
    assert_eq!(session_column(&conn, "s", "rate_limited_until").as_deref(), Some("2026-01-01T00:00:00.000Z"));
    assert_ne!(session_column(&conn, "s", "last_activity").as_deref(), Some("old"));
    arm_rate_limit_deadline(&conn, "s", "d").unwrap();
    assert!(clear_rate_limit(&conn, "s").unwrap());
    assert_eq!(session_column(&conn, "s", "rate_limited_until"), None);
    assert_eq!(session_column(&conn, "s", "rate_limit_deadline"), None);
    assert_eq!(session_column(&conn, "s", "last_error").as_deref(), Some("capped"));
    assert!(!clear_rate_limit(&conn, "nope").unwrap());
}

#[test]
fn the_first_deadline_of_an_episode_is_kept_until_it_is_cleared() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    arm_rate_limit_deadline(&conn, "s", "first").unwrap();
    arm_rate_limit_deadline(&conn, "s", "second").unwrap();
    assert_eq!(session_column(&conn, "s", "rate_limit_deadline").as_deref(), Some("first"));
    clear_rate_limit_deadline(&conn, "s").unwrap();
    arm_rate_limit_deadline(&conn, "s", "third").unwrap();
    assert_eq!(session_column(&conn, "s", "rate_limit_deadline").as_deref(), Some("third"));
}

const RACERS: usize = 8;

async fn plain_session(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            seed_session(c, "s", &[]);
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

async fn deadline(store: &Store) -> Option<String> {
    store.call(|c| Ok(session_column(c, "s", "rate_limit_deadline"))).await.unwrap()
}

#[tokio::test]
async fn racing_caps_keep_the_first_deadline_armed() {
    let (store, _home) = plain_session("deadline-race").await;
    race(RACERS, |i| store.session_arm_rate_limit_deadline("s".into(), format!("d{i}"))).await;
    let kept = deadline(&store).await.unwrap();
    race(RACERS, |i| store.session_arm_rate_limit_deadline("s".into(), format!("late{i}"))).await;
    assert_eq!(deadline(&store).await.unwrap(), kept, "a later cap never moves the armed deadline");
    assert!(kept.starts_with('d'));
}

#[tokio::test]
async fn a_deadline_split_into_read_then_write_lets_every_racer_think_it_armed_first() {
    let (store, _home) = plain_session("deadline-split").await;
    let store = &store;
    let gate = barrier(RACERS);
    let armed_first = race(RACERS, |i| {
        let gate = gate.clone();
        async move {
            let seen = deadline(store).await;
            gate.wait().await;
            if seen.is_none() {
                store
                    .call(move |c| Ok(c.execute("UPDATE sessions SET rate_limit_deadline = ? WHERE id = 's'", [format!("d{i}")])?))
                    .await
                    .unwrap();
            }
            seen.is_none()
        }
    })
    .await;
    assert_eq!(armed_first.iter().filter(|first| **first).count(), RACERS);
}

#[test]
fn the_loop_breaker_keeps_its_three_columns_apart() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    assert_eq!(loop_breaker_state(&conn, "nope").unwrap(), None);
    set_loop_breaker_state(&conn, "s", Some("cap"), 2).unwrap();
    record_rate_limit_resume(&conn, "s", "resumed").unwrap();
    let state = loop_breaker_state(&conn, "s").unwrap().unwrap();
    assert_eq!((state.last_cap_at.as_deref(), state.recap_count, state.last_resumed_at.as_deref()), (Some("cap"), 2, Some("resumed")));
    set_loop_breaker_state(&conn, "s", Some("cap2"), 3).unwrap();
    assert_eq!(
        loop_breaker_state(&conn, "s").unwrap().unwrap().last_resumed_at.as_deref(),
        Some("resumed"),
        "a cap does not touch the resume stamp"
    );
    clear_loop_breaker_state(&conn, "s").unwrap();
    let state = loop_breaker_state(&conn, "s").unwrap().unwrap();
    assert_eq!((state.last_cap_at, state.recap_count, state.last_resumed_at), (None, 0, None));
}

#[test]
fn the_episode_list_is_live_and_armed_and_the_parked_list_includes_a_bailed_session() {
    let conn = mem();
    seed_session(&conn, "live-armed", &[("process_state", "live"), ("rate_limit_deadline", "d")]);
    seed_session(&conn, "dead-armed", &[("process_state", "exited"), ("rate_limit_deadline", "d")]);
    seed_session(&conn, "parked", &[("rate_limited_until", "u")]);
    seed_session(&conn, "plain", &[]);
    seed_session(&conn, "bailed", &[("process_state", "live")]);
    assert!(set_rate_limit_bailed_at(&conn, "bailed", Some("at")).unwrap());
    let ids = |rows: Vec<loom_contract::session::Session>| {
        let mut ids: Vec<_> = rows.into_iter().map(|s| s.id).collect();
        ids.sort();
        ids
    };
    assert_eq!(ids(rate_limit_episodes(&conn).unwrap()), ["live-armed"]);
    assert_eq!(ids(rate_limited(&conn).unwrap()), ["bailed", "parked"]);
    set_rate_limit_bailed_at(&conn, "bailed", None).unwrap();
    assert_eq!(ids(rate_limited(&conn).unwrap()), ["parked"]);
}

#[test]
fn the_resume_clear_drops_only_a_mark_with_its_own_error() {
    let conn = mem();
    seed_session(&conn, "marked", &[]);
    assert!(set_context_exhausted(&conn, "marked", Some("at"), Some("Context exhausted: full")).unwrap());
    assert!(clear_context_exhausted_on_resume(&conn, "marked").unwrap());
    assert_eq!(session_column(&conn, "marked", "context_exhausted_at"), None);
    assert_eq!(session_column(&conn, "marked", "last_error"), None);

    seed_session(&conn, "other-error", &[]);
    set_context_exhausted(&conn, "other-error", Some("at"), Some("crash loop")).unwrap();
    assert!(clear_context_exhausted_on_resume(&conn, "other-error").unwrap());
    assert_eq!(session_column(&conn, "other-error", "last_error").as_deref(), Some("crash loop"));

    seed_session(&conn, "unmarked", &[("last_error", "Context exhausted: stale")]);
    assert!(!clear_context_exhausted_on_resume(&conn, "unmarked").unwrap(), "an unmarked row is not touched");
    assert_eq!(session_column(&conn, "unmarked", "last_error").as_deref(), Some("Context exhausted: stale"));
}

async fn exhausted_session(tag: &str) -> (Store, crate::testing::TempDir) {
    let (store, home) = booted(tag).await;
    store
        .call(|c| {
            seed_session(c, "s", &[("context_exhausted_at", "at"), ("last_error", "Context exhausted: full")]);
            Ok(())
        })
        .await
        .unwrap();
    (store, home)
}

async fn last_error(store: &Store) -> Option<String> {
    store.call(|c| Ok(session_column(c, "s", "last_error"))).await.unwrap()
}

#[tokio::test]
async fn an_unrelated_error_written_around_the_clear_survives_in_either_order() {
    let (store, _home) = exhausted_session("exhausted-before").await;
    store.session_set_last_error("s".into(), Some("crash loop".into())).await.unwrap();
    store.session_clear_context_exhausted_on_resume("s".into()).await.unwrap();
    assert_eq!(last_error(&store).await.as_deref(), Some("crash loop"));

    let (store, _home) = exhausted_session("exhausted-after").await;
    store.session_clear_context_exhausted_on_resume("s".into()).await.unwrap();
    store.session_set_last_error("s".into(), Some("crash loop".into())).await.unwrap();
    assert_eq!(last_error(&store).await.as_deref(), Some("crash loop"));
}

#[tokio::test]
async fn a_resume_clear_split_into_read_then_write_erases_an_error_written_in_between() {
    let (store, _home) = exhausted_session("exhausted-split").await;
    let seen = last_error(&store).await.unwrap();
    store.session_set_last_error("s".into(), Some("crash loop".into())).await.unwrap();
    if seen.starts_with(CONTEXT_EXHAUSTED_PREFIX) {
        store
            .call(|c| Ok(c.execute("UPDATE sessions SET context_exhausted_at = NULL, last_error = NULL WHERE id = 's'", [])?))
            .await
            .unwrap();
    }
    assert_eq!(last_error(&store).await, None, "the crash-loop banner written after the read was cleared with it");
}

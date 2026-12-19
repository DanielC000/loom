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
    arm_rate_limit_deadline(&conn, "s", "d", None, 0.0).unwrap();
    assert!(clear_rate_limit(&conn, "s").unwrap());
    assert_eq!(session_column(&conn, "s", "rate_limited_until"), None);
    assert_eq!(session_column(&conn, "s", "rate_limit_deadline"), None);
    assert_eq!(session_column(&conn, "s", "last_error").as_deref(), Some("capped"));
    assert!(!clear_rate_limit(&conn, "nope").unwrap());
}

/// @decision be7cda6f — a recycle successor takes the resume-at, the deadline, the banner and the cap instant, and nothing else of the episode.
#[test]
fn a_successor_inherits_the_four_park_columns_and_no_counter_or_marker() {
    let conn = mem();
    seed_session(
        &conn,
        "old",
        &[
            ("rate_limited_until", "2999-01-01T00:00:00.000Z"),
            ("rate_limit_deadline", "2999-01-01T06:00:00.000Z"),
            ("last_error", "usage limit"),
            ("rate_limit_loop_last_cap_at", "2026-12-01T00:00:00.000Z"),
            ("rate_limit_loop_recap_count", "2"),
            ("rate_limit_loop_last_resumed_at", "2026-12-01T01:00:00.000Z"),
            ("rate_limit_bailed_at", "2026-12-01T02:00:00.000Z"),
        ],
    );
    seed_session(&conn, "new", &[]);
    assert!(inherit_rate_limit_park(&conn, "old", "new").unwrap());
    let column = |name: &str| session_column(&conn, "new", name);
    assert_eq!(column("rate_limited_until").as_deref(), Some("2999-01-01T00:00:00.000Z"));
    assert_eq!(column("rate_limit_deadline").as_deref(), Some("2999-01-01T06:00:00.000Z"));
    assert_eq!(column("last_error").as_deref(), Some("usage limit"));
    assert_eq!(column("rate_limit_loop_last_cap_at").as_deref(), Some("2026-12-01T00:00:00.000Z"));
    assert_eq!(column("rate_limit_loop_recap_count").as_deref(), Some("0"));
    assert_eq!((column("rate_limit_loop_last_resumed_at"), column("rate_limit_bailed_at")), (None, None));
    assert_eq!(
        session_column(&conn, "old", "rate_limited_until").as_deref(),
        Some("2999-01-01T00:00:00.000Z"),
        "the predecessor keeps its own"
    );
}

#[test]
fn a_predecessor_with_no_park_hands_over_nothing() {
    let conn = mem();
    seed_session(&conn, "old", &[("rate_limit_deadline", "2999-01-01T06:00:00.000Z"), ("last_error", "boom")]);
    seed_session(&conn, "new", &[("last_error", "kept")]);
    assert!(!inherit_rate_limit_park(&conn, "old", "new").unwrap(), "a deadline without a park is not a park");
    assert_eq!(session_column(&conn, "new", "last_error").as_deref(), Some("kept"));
    assert_eq!(session_column(&conn, "new", "rate_limit_deadline"), None);
    assert!(!inherit_rate_limit_park(&conn, "nope", "new").unwrap());
}

#[test]
fn the_first_deadline_of_an_episode_is_kept_until_it_is_cleared() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    arm_rate_limit_deadline(&conn, "s", "first", None, 0.0).unwrap();
    arm_rate_limit_deadline(&conn, "s", "second", None, 0.0).unwrap();
    assert_eq!(session_column(&conn, "s", "rate_limit_deadline").as_deref(), Some("first"));
    clear_rate_limit_deadline(&conn, "s").unwrap();
    arm_rate_limit_deadline(&conn, "s", "third", None, 0.0).unwrap();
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
    race(RACERS, |i| store.session_arm_rate_limit_deadline("s".into(), format!("d{i}"), None, 0.0)).await;
    let kept = deadline(&store).await.unwrap();
    race(RACERS, |i| store.session_arm_rate_limit_deadline("s".into(), format!("late{i}"), None, 0.0)).await;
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

/// @decision b9352b96 — the watcher's end of an episode clears only what no cap has touched since its read.
#[test]
fn ending_an_episode_clears_it_only_while_no_park_is_set_and_the_cap_instant_is_the_one_read() {
    let conn = mem();
    let fields = [("rate_limit_deadline", "d"), ("rate_limit_loop_last_cap_at", "cap"), ("rate_limit_loop_recap_count", "2")];
    seed_session(&conn, "ok", &fields);
    assert!(end_rate_limit_episode(&conn, "ok", Some("cap")).unwrap());
    assert_eq!(session_column(&conn, "ok", "rate_limit_deadline"), None);
    assert_eq!(loop_breaker_state(&conn, "ok").unwrap().unwrap().recap_count, 0);

    seed_session(&conn, "parked", &[fields[0], fields[1], fields[2], ("rate_limited_until", "2999-01-01T00:00:00.000Z")]);
    assert!(!end_rate_limit_episode(&conn, "parked", Some("cap")).unwrap());
    assert_eq!(session_column(&conn, "parked", "rate_limit_deadline").as_deref(), Some("d"), "a park keeps its deadline");
    assert_eq!(loop_breaker_state(&conn, "parked").unwrap().unwrap().recap_count, 2, "and its counters");

    seed_session(&conn, "newer", &fields);
    assert!(!end_rate_limit_episode(&conn, "newer", Some("older")).unwrap());
    assert_eq!(
        loop_breaker_state(&conn, "newer").unwrap().unwrap().last_cap_at.as_deref(),
        Some("cap"),
        "a newer cap instant keeps its counters"
    );

    seed_session(&conn, "none", &[("rate_limit_deadline", "d")]);
    assert!(end_rate_limit_episode(&conn, "none", None).unwrap(), "no cap instant on either side is a match");
    assert!(!end_rate_limit_episode(&conn, "nope", None).unwrap());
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

const MIN: i64 = 60_000;
const HOUR: i64 = 60 * MIN;
const T0: i64 = 1_893_456_000_000;

/// The ISO instant `ms` after 2030-01-01T00:00:00Z, as the TS reference's tests name their instants.
fn at(ms: i64) -> String {
    loom_contract::iso_date::iso_from_millis(T0 + ms)
}

/// K (pure): the first arm wins for the candidate, the floor binds only when it is later, and nothing shortens.
#[test]
fn the_clamp_keeps_the_first_deadline_and_raises_it_only_to_until_plus_grace() {
    let (existing, grace) = (at(10 * HOUR), 30.0 * MIN as f64);
    assert_eq!(
        clamp_rate_limit_deadline(Some(&existing), &at(20 * HOUR), Some(&at(HOUR)), grace),
        existing,
        "an existing deadline wins over a later candidate"
    );
    assert_eq!(
        clamp_rate_limit_deadline(None, &existing, Some(&at(HOUR)), grace),
        existing,
        "no existing: the candidate, the floor not binding"
    );
    assert_eq!(
        clamp_rate_limit_deadline(None, &at(HOUR), Some(&at(2 * HOUR)), grace),
        at(2 * HOUR + 30 * MIN),
        "the floor binds over the candidate"
    );
    assert_eq!(
        clamp_rate_limit_deadline(Some(&at(HOUR)), &at(20 * HOUR), Some(&at(2 * HOUR)), grace),
        at(2 * HOUR + 30 * MIN),
        "and over an existing one"
    );
    assert_eq!(clamp_rate_limit_deadline(None, &existing, None, grace), existing, "no until: no floor");
    assert_eq!(clamp_rate_limit_deadline(None, &existing, Some("not a time"), grace), existing, "an unparsable until: no floor");
    assert_eq!(
        clamp_rate_limit_deadline(None, &at(HOUR), Some(&at(2 * HOUR)), f64::NAN),
        at(2 * HOUR),
        "a grace that is not finite still floors at until"
    );
}

#[test]
fn arming_stores_and_returns_the_clamped_deadline_and_an_unknown_session_is_none() {
    let conn = mem();
    seed_session(&conn, "s", &[]);
    let grace = 30.0 * MIN as f64;
    assert_eq!(
        arm_rate_limit_deadline(&conn, "s", &at(30 * MIN), None, grace).unwrap(),
        Some(at(30 * MIN)),
        "an earlier StopFailure deadline"
    );
    let later_until = at(2 * HOUR);
    assert_eq!(
        arm_rate_limit_deadline(&conn, "s", &at(6 * HOUR), Some(&later_until), grace).unwrap(),
        Some(at(2 * HOUR + 30 * MIN)),
        "S3b: a later spawn-park resume-at raises the earlier deadline, and the candidate is not maxed in"
    );
    assert_eq!(session_column(&conn, "s", "rate_limit_deadline"), Some(at(2 * HOUR + 30 * MIN)));
    assert_eq!(arm_rate_limit_deadline(&conn, "nope", &at(HOUR), None, grace).unwrap(), None);
}

/// K (stored): a later candidate whose own floor is below the existing deadline changes nothing.
#[test]
fn a_later_candidate_does_not_push_an_existing_deadline_out() {
    let conn = mem();
    seed_session(&conn, "k", &[]);
    let grace = 30.0 * MIN as f64;
    arm_rate_limit_deadline(&conn, "k", &at(10 * HOUR), Some(&at(HOUR)), grace).unwrap();
    assert_eq!(arm_rate_limit_deadline(&conn, "k", &at(16 * HOUR), Some(&at(2 * HOUR)), grace).unwrap(), Some(at(10 * HOUR)));
    assert_eq!(session_column(&conn, "k", "rate_limit_deadline"), Some(at(10 * HOUR)));
}

/// Case 8: the late-resume setter never shortens.
#[test]
fn the_late_resume_setter_never_shortens_raises_on_a_later_value_and_ignores_an_unknown_session() {
    let conn = mem();
    seed_session(&conn, "g", &[]);
    arm_rate_limit_deadline(&conn, "g", &at(10 * HOUR), None, 0.0).unwrap();
    assert_eq!(
        rebase_rate_limit_deadline_on_late_resume(&conn, "g", &at(HOUR + 30 * MIN)).unwrap(),
        Some(at(10 * HOUR)),
        "a later existing deadline survives"
    );
    assert_eq!(session_column(&conn, "g", "rate_limit_deadline"), Some(at(10 * HOUR)));
    assert_eq!(
        rebase_rate_limit_deadline_on_late_resume(&conn, "g", &at(20 * HOUR)).unwrap(),
        Some(at(20 * HOUR)),
        "a later rebase raises it"
    );
    assert_eq!(rebase_rate_limit_deadline_on_late_resume(&conn, "nope", &at(HOUR)).unwrap(), None);
    seed_session(&conn, "bare", &[]);
    assert_eq!(
        rebase_rate_limit_deadline_on_late_resume(&conn, "bare", &at(HOUR)).unwrap(),
        None,
        "no deadline: the episode was ended, and a re-base must not re-arm it"
    );
    assert_eq!(session_column(&conn, "bare", "rate_limit_deadline"), None, "nothing was written");
}

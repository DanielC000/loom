//! The two human clears over a real store, a real usage record and a scripted host. TS: `POST /api/usage/clear-hold` and
//! `POST /api/sessions/:id/rate-limit/clear`; the order (the record first, a refusal ends the call before anything else changes) is the deviation.

use loom_gateway::UsageControl;

use super::*;

fn control(fx: &Fixture) -> UsageClear<Handle> {
    UsageClear::new(fx.store.clone(), Handle(Arc::clone(&fx.host)), Arc::clone(&fx.usage))
}

async fn all_events(store: &Store) -> Vec<OrchestrationEvent> {
    store.events_since(0, 1000).await.unwrap().into_iter().map(|row| row.event).collect()
}

fn armed(fx: &Fixture) {
    fx.usage.record(NOW_MS as i64, None).unwrap();
}

fn make_directory_with_contents(fx: &Fixture) {
    std::fs::create_dir_all(fx.usage.path().join("inside")).unwrap();
}

/// A parked live worker, a bailed live worker, a parked session that has exited and a parked live manager; one more is not parked at all.
async fn fleet(fx: &Fixture) {
    Seed::live("w1", Some(FUTURE), Some(FUTURE)).plant(&fx.store).await;
    Seed::live("w2", None, None).plant(&fx.store).await;
    fx.store.session_set_rate_limit_bailed_at("w2".to_owned(), Some(NOW_ISO.to_owned())).await.unwrap();
    Seed { state: "exited", ..Seed::live("w3", Some(FUTURE), Some(FUTURE)) }.plant(&fx.store).await;
    Seed { role: "manager", ..Seed::live("m1", Some(FUTURE), Some(FUTURE)) }.plant(&fx.store).await;
    Seed::live("w4", None, None).plant(&fx.store).await;
    fx.host.live(&["w1", "w2", "w3", "m1", "w4"]);
}

#[tokio::test]
async fn a_global_clear_drops_the_record_clears_every_parked_or_bailed_row_and_resumes_only_the_live_ones() {
    let fx = Fixture::new("clear-hold").await;
    fleet(&fx).await;
    armed(&fx);
    let cleared = control(&fx).clear_hold().await.unwrap();
    assert_eq!(cleared.resumed, 3, "w1, w2 and m1 are live; the exited w3 is cleared but not resumed");
    assert!(!fx.latch_armed());
    for id in ["w1", "w2", "w3", "m1"] {
        let after = row(&fx.store, id).await;
        assert_eq!((after.rate_limited_until, after.rate_limit_deadline, after.rate_limit_bailed_at), (None, None, None), "{id}");
        let state = fx.store.session_loop_breaker_state(id.to_owned()).await.unwrap().unwrap();
        assert_eq!((state.last_cap_at, state.recap_count), (None, 0), "{id}: a cleared episode carries no stale re-cap count");
    }
    let mut resumed = fx.host.resumed.lock().unwrap().clone();
    resumed.sort();
    assert_eq!(resumed, ["m1", "w1", "w2"]);
    for id in ["w1", "w2", "m1"] {
        let state = fx.store.session_loop_breaker_state(id.to_owned()).await.unwrap().unwrap();
        assert!(state.last_resumed_at.is_some(), "{id}: the actual resume is stamped after the breaker clear");
    }
    assert_eq!(*fx.host.drains.lock().unwrap(), ["m1"], "a resumed manager drains its own cap-queue");
    let recovered: Vec<_> = events(&fx.store, "rate_limit_recovered").await.into_iter().map(|e| e.manager_session_id).collect();
    assert_eq!(recovered.len(), 4);
    let latch = events(&fx.store, "usage_latch_cleared").await;
    assert_eq!(latch.len(), 1);
    assert_eq!(
        (latch[0].manager_session_id.as_str(), latch[0].detail.as_ref().map(|d| d["actor"].clone())),
        ("", Some(json!("manual_clear_hold")))
    );
}

/// @decision 9a9e6249 — the clear routes still null the park and drain a LIVE manager's cap-queue when the lift found nothing held; a worker has none
/// to drain, a dead manager is not touched, and no resume is stamped.
#[tokio::test]
async fn a_clear_over_a_session_that_is_not_held_still_drains_a_live_manager_and_stamps_no_resume() {
    let fx = Fixture::new("clear-not-held").await;
    Seed { role: "manager", ..Seed::live("m1", Some(FUTURE), Some(FUTURE)) }.plant(&fx.store).await;
    Seed { role: "manager", ..Seed::live("m2", Some(FUTURE), Some(FUTURE)) }.plant(&fx.store).await;
    Seed::live("w1", Some(FUTURE), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["m1", "w1"]);
    fx.host.not_held(&["m1", "m2", "w1"]);
    assert_eq!(control(&fx).clear_hold().await.unwrap().resumed, 0, "nothing was lifted");
    assert_eq!(*fx.host.drains.lock().unwrap(), ["m1"], "the live manager drains; the not-live one and the worker do not");
    for id in ["m1", "w1"] {
        let after = row(&fx.store, id).await;
        assert_eq!((after.rate_limited_until, after.rate_limit_deadline), (None, None), "{id}: the park is nulled all the same");
        assert_eq!(fx.store.session_loop_breaker_state(id.to_owned()).await.unwrap().unwrap().last_resumed_at, None, "{id}");
    }
    control(&fx).clear_session("m1".to_owned()).await.unwrap();
    assert_eq!(*fx.host.drains.lock().unwrap(), ["m1", "m1"], "the per-session route drains a live manager too");
    assert!(fx.host.resumed.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_global_clear_with_nothing_armed_and_nothing_parked_files_no_event() {
    let fx = Fixture::new("clear-hold-nothing").await;
    Seed::live("w4", None, None).plant(&fx.store).await;
    fx.host.live(&["w4"]);
    assert_eq!(control(&fx).clear_hold().await.unwrap().resumed, 0);
    assert!(all_events(&fx.store).await.is_empty(), "a clear of nothing never fabricates an episode end");
}

#[tokio::test]
async fn a_global_clear_with_no_latch_still_clears_the_parked_rows_but_files_no_latch_event() {
    let fx = Fixture::new("clear-hold-no-latch").await;
    fleet(&fx).await;
    assert_eq!(control(&fx).clear_hold().await.unwrap().resumed, 3);
    assert!(
        events(&fx.store, "usage_latch_cleared").await.is_empty(),
        "the latch event means the latch was armed, not that some session was parked"
    );
    assert_eq!(events(&fx.store, "rate_limit_recovered").await.len(), 4);
}

#[tokio::test]
async fn a_global_clear_of_an_armed_record_files_the_latch_event_even_when_no_session_was_resumed() {
    let fx = Fixture::new("clear-hold-latch-only").await;
    Seed::live("w4", None, None).plant(&fx.store).await;
    fx.host.live(&["w4"]);
    armed(&fx);
    assert_eq!(control(&fx).clear_hold().await.unwrap().resumed, 0);
    assert!(!fx.latch_armed());
    assert_eq!(events(&fx.store, "usage_latch_cleared").await.len(), 1, "the event follows the armed record, not the number resumed");
    assert!(events(&fx.store, "rate_limit_recovered").await.is_empty());
}

/// The record cannot be dropped (a directory with contents): the human gets its text, and NOTHING else changes, so no session is resumed into a gate
/// that is still held.
#[tokio::test]
async fn a_global_clear_whose_record_cannot_be_dropped_fails_closed_before_touching_any_session() {
    let fx = Fixture::new("clear-hold-refused").await;
    fleet(&fx).await;
    make_directory_with_contents(&fx);
    let message = control(&fx).clear_hold().await.unwrap_err();
    assert!(message.contains("directory with contents"), "{message}");
    assert!(!message.contains(fx.home.0.to_string_lossy().as_ref()), "the text reaches a remote client and names no path: {message}");
    for id in ["w1", "m1"] {
        assert_eq!(row(&fx.store, id).await.rate_limited_until.as_deref(), Some(FUTURE), "{id}: still parked");
    }
    assert!(row(&fx.store, "w2").await.rate_limit_bailed_at.is_some());
    assert!(fx.host.resumed.lock().unwrap().is_empty(), "no resume");
    assert!(fx.host.drains.lock().unwrap().is_empty(), "no cap-queue drain");
    assert!(all_events(&fx.store).await.is_empty(), "no event");
    assert!(fx.usage.path().join("inside").exists());
}

/// A row that cannot be cleared is the human's to know: the answer is an error naming that session, never `cleared: true` over it. The others are
/// still cleared (the record is already gone, so each one's park is no longer held by anything).
#[tokio::test]
async fn a_global_clear_with_a_row_that_cannot_be_cleared_answers_an_error_naming_it_and_still_clears_the_others() {
    let fx = Fixture::new("clear-hold-row-fails").await;
    fleet(&fx).await;
    armed(&fx);
    fx.store
        .call(|conn| {
            Ok(conn.execute_batch(
                "CREATE TRIGGER no_w1 BEFORE UPDATE OF rate_limited_until ON sessions WHEN OLD.id = 'w1' BEGIN SELECT RAISE(ABORT, 'no'); END;",
            )?)
        })
        .await
        .unwrap();
    let message = control(&fx).clear_hold().await.unwrap_err();
    assert!(message.contains("w1") && !message.contains("w2") && !message.contains("m1"), "{message}");
    assert!(!message.contains(fx.home.0.to_string_lossy().as_ref()), "no path: {message}");
    assert!(!fx.latch_armed(), "the record was dropped");
    assert_eq!(row(&fx.store, "w1").await.rate_limited_until.as_deref(), Some(FUTURE), "the failed row is left as it was");
    assert_eq!(row(&fx.store, "w2").await.rate_limit_bailed_at, None, "the others are cleared");
    assert_eq!(events(&fx.store, "usage_latch_cleared").await.len(), 1, "the record's own clear is still said");
}

/// A directory at the record path holds the account (armed and limited): the human clear must lift it, not strand it.
#[tokio::test]
async fn a_global_clear_lifts_an_empty_directory_at_the_record_path_and_files_the_latch_event() {
    let fx = Fixture::new("clear-hold-dir").await;
    fleet(&fx).await;
    std::fs::create_dir_all(fx.usage.path()).unwrap();
    assert_eq!(control(&fx).clear_hold().await.unwrap().resumed, 3);
    assert_eq!(fx.usage.read(), loom_engine::Snapshot::Missing);
    assert_eq!(events(&fx.store, "usage_latch_cleared").await.len(), 1, "a held record counts as an armed latch");
}

#[tokio::test]
async fn a_session_clear_gates_the_two_events_independently() {
    for (tag, parked, latch, recovered, cleared) in
        [("both", true, true, 1, 1), ("parked-only", true, false, 1, 0), ("latch-only", false, true, 0, 1), ("neither", false, false, 0, 0)]
    {
        let fx = Fixture::new(&format!("clear-session-{tag}")).await;
        Seed::live("w1", parked.then_some(FUTURE), parked.then_some(FUTURE)).plant(&fx.store).await;
        fx.host.live(&["w1"]);
        if latch {
            armed(&fx);
        }
        control(&fx).clear_session("w1".to_owned()).await.unwrap();
        assert_eq!(events(&fx.store, "rate_limit_recovered").await.len(), recovered, "{tag}");
        assert_eq!(events(&fx.store, "usage_latch_cleared").await.len(), cleared, "{tag}");
        assert!(!fx.latch_armed(), "{tag}: the record is dropped whether or not this session was parked");
    }
}

#[tokio::test]
async fn a_session_clear_of_a_bailed_session_counts_as_parked() {
    let fx = Fixture::new("clear-session-bailed").await;
    Seed::live("w1", None, None).plant(&fx.store).await;
    fx.store.session_set_rate_limit_bailed_at("w1".to_owned(), Some(NOW_ISO.to_owned())).await.unwrap();
    fx.host.live(&["w1"]);
    control(&fx).clear_session("w1".to_owned()).await.unwrap();
    assert_eq!(events(&fx.store, "rate_limit_recovered").await.len(), 1);
    assert_eq!(row(&fx.store, "w1").await.rate_limit_bailed_at, None);
    assert_eq!(*fx.host.resumed.lock().unwrap(), ["w1"]);
}

#[tokio::test]
async fn a_session_clear_resumes_stamps_and_drains_a_manager() {
    let fx = Fixture::new("clear-session-manager").await;
    Seed { role: "manager", ..Seed::live("m1", Some(FUTURE), Some(FUTURE)) }.plant(&fx.store).await;
    fx.host.live(&["m1"]);
    control(&fx).clear_session("m1".to_owned()).await.unwrap();
    assert!(fx.store.session_loop_breaker_state("m1".to_owned()).await.unwrap().unwrap().last_resumed_at.is_some());
    assert_eq!(*fx.host.drains.lock().unwrap(), ["m1"]);
}

/// The per-session route fails closed too: a record that cannot be dropped ends the call before the session's own park is touched.
#[tokio::test]
async fn a_session_clear_whose_record_cannot_be_dropped_leaves_the_sessions_park_and_files_nothing() {
    let fx = Fixture::new("clear-session-refused").await;
    Seed::live("w1", Some(FUTURE), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    make_directory_with_contents(&fx);
    let message = control(&fx).clear_session("w1".to_owned()).await.unwrap_err();
    assert!(message.contains("directory with contents"), "{message}");
    assert!(!message.contains(fx.home.0.to_string_lossy().as_ref()), "the text reaches a remote client and names no path: {message}");
    let after = row(&fx.store, "w1").await;
    assert_eq!((after.rate_limited_until.as_deref(), after.rate_limit_deadline.as_deref()), (Some(FUTURE), Some(FUTURE)));
    assert!(fx.host.resumed.lock().unwrap().is_empty());
    assert!(all_events(&fx.store).await.is_empty());
}

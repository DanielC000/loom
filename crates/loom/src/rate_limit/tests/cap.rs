//! The producer over a real store and a real usage record. Ported from primary's `usage-limit-hold-window-merge.mjs` (E1, C5),
//! `usage-limit-resume-keeps-newer-record.mjs` (S7, S8) and the loop-breaker cases.

use super::*;

const DAY_MS: i64 = 86_400_000;

pub(super) fn handler(fx: &Fixture) -> CapHandler<Handle> {
    CapHandler::new(fx.store.clone(), Handle(Arc::clone(&fx.host)), Arc::clone(&fx.usage), Arc::new(NoStatus), EnvLayer::default())
}

pub(super) fn cap(reset: Option<f64>) -> CapDetail {
    CapDetail { resets_at_seconds: reset, kind: None, detector: "stop_failure" }
}

pub(super) fn seconds(ms: i64) -> f64 {
    (ms / 1000) as f64
}

pub(super) async fn plant(fx: &Fixture, ids: &[&str]) {
    for id in ids {
        Seed::live(id, None, None).plant(&fx.store).await;
    }
    fx.host.live(ids);
}

fn detail_of(event: &OrchestrationEvent) -> serde_json::Value {
    event.detail.clone().expect("the event carries a detail")
}

#[tokio::test]
async fn e1_the_first_arm_files_the_own_and_merged_weekly_reset_and_a_no_reset_hit_files_only_the_kept_one() {
    let fx = Fixture::new("cap-e1").await;
    plant(&fx, &["b", "c"]).await;
    let weekly = NOW_MS as i64 + 7 * DAY_MS;
    handler(&fx).handle("b", &cap(Some(seconds(weekly))), NOW_MS as i64).await.unwrap();
    handler(&fx).handle("c", &cap(None), NOW_MS as i64 + HOUR_MS).await.unwrap();
    let armed = events(&fx.store, "usage_latch_armed").await;
    let first = detail_of(&armed[0]);
    assert_eq!(
        (&first["resetsAtSeconds"], &first["mergedResetsAtSeconds"]),
        (&json!(seconds(weekly) as i64), &json!(seconds(weekly) as i64))
    );
    assert!(first["resetsAtSeconds"].is_i64() && first["mergedResetsAtSeconds"].is_i64(), "an integer, never 1797336000.0: {first}");
    assert_eq!(detail_of(&armed[1]), json!({ "mergedResetsAtSeconds": seconds(weekly) as i64 }), "the own reset is omitted, never null");
}

#[tokio::test]
async fn a_cap_with_no_reset_on_a_clean_home_files_an_empty_detail_and_parks_to_the_default_backoff() {
    let fx = Fixture::new("cap-park").await;
    plant(&fx, &["w1"]).await;
    handler(&fx).handle("w1", &cap(None), NOW_MS as i64).await.unwrap();
    assert_eq!(detail_of(&events(&fx.store, "usage_latch_armed").await[0]), json!({}));
    let parked = row(&fx.store, "w1").await;
    let until = iso_from_millis(NOW_MS as i64 + 5 * HOUR_MS);
    assert_eq!(parked.rate_limited_until.as_deref(), Some(until.as_str()));
    assert_eq!(parked.rate_limit_deadline.as_deref(), Some(iso_from_millis(NOW_MS as i64 + 6 * HOUR_MS).as_str()));
    assert_eq!(parked.last_error.as_deref(), Some(format!("usage limit — resumes {until}").as_str()));
    let limited = events(&fx.store, "session_rate_limited").await;
    assert_eq!(detail_of(&limited[0]), json!({ "until": until, "deadline": parked.rate_limit_deadline, "detector": "stop_failure" }));
    let state = fx.store.session_loop_breaker_state("w1".to_owned()).await.unwrap().unwrap();
    assert_eq!((state.last_cap_at.as_deref(), state.recap_count), (Some(NOW_ISO), 0));
    let record = std::fs::read_to_string(fx.usage.path()).unwrap();
    assert!(record.contains(NOW_ISO), "the record's hit is the cap's own instant: {record}");
}

#[tokio::test]
async fn c5_a_nine_day_reset_is_not_armed_globally_and_the_park_falls_to_the_default_backoff() {
    let fx = Fixture::new("cap-c5").await;
    plant(&fx, &["w1"]).await;
    handler(&fx).handle("w1", &cap(Some(seconds(NOW_MS as i64 + 9 * DAY_MS))), NOW_MS as i64).await.unwrap();
    assert_eq!(detail_of(&events(&fx.store, "usage_latch_armed").await[0]), json!({}));
    assert_eq!(row(&fx.store, "w1").await.rate_limited_until.as_deref(), Some(iso_from_millis(NOW_MS as i64 + 5 * HOUR_MS).as_str()));
}

/// The record is armed on every cap, a bail included, and before the bail: a bailed episode must not leave the spawn gate blind to a capped account.
#[tokio::test]
async fn a_bailed_cap_still_arms_the_record_and_the_event_and_leaves_the_session_bailed_not_parked() {
    let fx = Fixture::new("cap-bail").await;
    plant(&fx, &["w1"]).await;
    let resumed = iso_from_millis(NOW_MS as i64 - 60_000);
    fx.store.session_set_loop_breaker_state("w1".to_owned(), Some(PAST.to_owned()), 2).await.unwrap();
    fx.store.session_record_rate_limit_resume("w1".to_owned(), resumed).await.unwrap();
    handler(&fx).handle("w1", &cap(None), NOW_MS as i64).await.unwrap();
    assert!(fx.usage.path().exists(), "the account record is armed");
    assert_eq!(events(&fx.store, "usage_latch_armed").await.len(), 1);
    let after = row(&fx.store, "w1").await;
    assert_eq!((after.rate_limited_until, after.rate_limit_deadline), (None, None), "no park on a bail");
    assert!(after.rate_limit_bailed_at.is_some());
    let bailed = events(&fx.store, "rate_limit_bailed").await;
    assert_eq!(detail_of(&bailed[0])["reason"], "loop_breaker");
    assert!(events(&fx.store, "session_rate_limited").await.is_empty());
}

/// S7: the cap stamps the record's hit and the session's own cap instant from one reading, so its own resume finds the record is its own.
#[tokio::test]
async fn s7_a_sessions_own_record_is_cleared_by_its_own_resume_with_one_latch_cleared_event() {
    let fx = Fixture::new("cap-s7").await;
    plant(&fx, &["a"]).await;
    handler(&fx).handle("a", &cap(None), NOW_MS as i64).await.unwrap();
    let resumes_at = NOW_MS + 5.0 * HOUR_MS as f64 + 10_000.0;
    let report = fx.watcher().tick(resumes_at).await.unwrap();
    assert_eq!(report.resumed, ["a"]);
    assert!(!fx.latch_armed(), "the record is the session's own hit, so its resume drops it");
    assert_eq!(events(&fx.store, "usage_latch_cleared").await.len(), 1);
}

/// S8: another session's later hit, past the own-hit slack, survives this session's resume: the spawn gate stays shut.
#[tokio::test]
async fn s8_a_later_cap_of_another_session_survives_a_resume_and_files_no_clear() {
    let fx = Fixture::new("cap-s8").await;
    plant(&fx, &["a", "b"]).await;
    handler(&fx).handle("a", &cap(None), NOW_MS as i64).await.unwrap();
    handler(&fx).handle("b", &cap(None), NOW_MS as i64 + 60_000).await.unwrap();
    let report = fx.watcher().tick(NOW_MS + 5.0 * HOUR_MS as f64 + 10_000.0).await.unwrap();
    assert_eq!(report.resumed, ["a"], "b is still parked");
    assert!(fx.latch_armed(), "b's later hit holds the account");
    assert!(events(&fx.store, "usage_latch_cleared").await.is_empty());
}

#[tokio::test]
async fn a_record_that_cannot_be_written_is_named_in_the_event_and_the_session_is_parked_all_the_same() {
    let fx = Fixture::new("cap-write-fails").await;
    plant(&fx, &["w1"]).await;
    std::fs::create_dir_all(fx.usage.path().join("inside")).unwrap();
    handler(&fx).handle("w1", &cap(Some(seconds(NOW_MS as i64 + 7 * DAY_MS))), NOW_MS as i64).await.unwrap();
    let armed = detail_of(&events(&fx.store, "usage_latch_armed").await[0]);
    assert_eq!(
        armed["recordFailed"], "held",
        "a directory in the way already holds the account, so the failed write is named held, never write"
    );
    assert!(armed.get("mergedResetsAtSeconds").is_none(), "the merged reset is unknown: {armed}");
    assert!(armed["resetsAtSeconds"].is_i64(), "the own reset is still reported: {armed}");
    assert!(row(&fx.store, "w1").await.rate_limited_until.is_some(), "the failed record never skips the park");
    assert!(fx.usage.path().join("inside").exists(), "and nothing was removed");
}

#[cfg(unix)]
#[tokio::test]
async fn an_unreadable_record_is_named_held_in_the_event_and_the_session_is_parked_all_the_same() {
    use std::os::unix::fs::PermissionsExt;
    let fx = Fixture::new("cap-held").await;
    plant(&fx, &["w1"]).await;
    fx.usage.record(NOW_MS as i64 - 1000, None).unwrap();
    std::fs::set_permissions(fx.usage.path(), std::fs::Permissions::from_mode(0o000)).unwrap();
    if !matches!(fx.usage.read(), loom_engine::Snapshot::Held(_)) {
        std::fs::set_permissions(fx.usage.path(), std::fs::Permissions::from_mode(0o600)).unwrap();
        loom_contract::test_support::skip("the mode does not bind this user (root)");
        return;
    }
    let handled = handler(&fx).handle("w1", &cap(None), NOW_MS as i64).await;
    std::fs::set_permissions(fx.usage.path(), std::fs::Permissions::from_mode(0o600)).unwrap();
    handled.unwrap();
    assert_eq!(detail_of(&events(&fx.store, "usage_latch_armed").await[0]), json!({ "recordFailed": "held" }));
    assert!(row(&fx.store, "w1").await.rate_limited_until.is_some());
}

/// "Armed on EVERY cap" holds when the store itself fails: a config that cannot be read, or a breaker row that cannot be written, still arms the
/// account from the hook's own reset before the handler reports the failure.
#[tokio::test]
async fn a_store_failure_before_the_park_still_arms_the_account_record() {
    let weekly = NOW_MS as i64 + 7 * DAY_MS;
    for (tag, break_store) in [
        ("config", "ALTER TABLE platform_config RENAME TO platform_config_away;"),
        (
            "breaker-write",
            "CREATE TRIGGER no_breaker BEFORE UPDATE OF rate_limit_loop_last_cap_at ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;",
        ),
    ] {
        let fx = Fixture::new(&format!("cap-store-down-{tag}")).await;
        plant(&fx, &["w1"]).await;
        fx.store.call(move |conn| Ok(conn.execute_batch(break_store)?)).await.unwrap();
        handler(&fx).handle("w1", &cap(Some(seconds(weekly))), NOW_MS as i64).await.unwrap_err();
        let record =
            std::fs::read_to_string(fx.usage.path()).unwrap_or_else(|error| panic!("{tag}: the account record is not armed: {error}"));
        assert!(
            record.contains("lastRateLimitAt") && record.contains("lastResetsAt"),
            "{tag}: the hit and the hook's reset are on the record: {record}"
        );
        assert!(row(&fx.store, "w1").await.rate_limited_until.is_none(), "{tag}: the park could not be written");
    }
}

/// A status source that stops the handler mid-way, so a test can run a tick inside it.
struct GateStatus {
    entered: std::sync::Mutex<std::sync::mpsc::Sender<()>>,
    release: std::sync::Mutex<std::sync::mpsc::Receiver<()>>,
}

impl UsageStatusSource for GateStatus {
    fn status(&self) -> Option<UsageStatus> {
        self.entered.lock().unwrap().send(()).unwrap();
        let _ = self.release.lock().unwrap().recv();
        None
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_tick_inside_a_running_cap_handler_recovers_and_replays_nothing_and_the_mark_ends_with_the_handler() {
    let fx = Fixture::new("cap-interleave").await;
    Seed::live("w1", None, Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let status = GateStatus { entered: std::sync::Mutex::new(entered_tx), release: std::sync::Mutex::new(release_rx) };
    let handler =
        CapHandler::new(fx.store.clone(), Handle(Arc::clone(&fx.host)), Arc::clone(&fx.usage), Arc::new(status), EnvLayer::default());
    let producer = CapProducer::start(handler, &tokio::runtime::Handle::current(), fx.caps.clone());
    let hook = json!({ "hook_event_name": "StopFailure", "error": "rate_limit" });
    let ticket = producer.begin("w1");
    producer.on_rate_limited("w1", &detect_usage_limit(&hook), ticket);
    tokio::task::spawn_blocking(move || entered_rx.recv().unwrap()).await.unwrap();

    assert!(fx.caps.is_in_flight("w1"), "the handler is mid-way and the session is marked");
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report, TickReport::default(), "an episode with no park yet is not a recovery");
    assert!(events(&fx.store, "rate_limit_recovered").await.is_empty());
    assert!(fx.host.resumed.lock().unwrap().is_empty());

    release_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        while fx.caps.is_in_flight("w1") {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the mark outlived the handler");
    assert!(row(&fx.store, "w1").await.rate_limited_until.is_some(), "the handler parked the session before its mark ended");
}

/// The mark ends when the handler fails, not only when it succeeds: a stuck mark would hide the session from the watcher for good.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cap_handler_that_fails_still_ends_its_mark() {
    let fx = Fixture::new("cap-fails").await;
    plant(&fx, &["w1"]).await;
    fx.store.call(|conn| Ok(conn.execute_batch("ALTER TABLE platform_config RENAME TO platform_config_away;")?)).await.unwrap();
    let producer = CapProducer::start(handler(&fx), &tokio::runtime::Handle::current(), fx.caps.clone());
    let hook = json!({ "hook_event_name": "StopFailure", "error": "rate_limit" });
    let ticket = producer.begin("w1");
    producer.on_rate_limited("w1", &detect_usage_limit(&hook), ticket);
    tokio::time::timeout(Duration::from_secs(30), async {
        while fx.caps.is_in_flight("w1") {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("a failed handler left its mark behind");
    assert!(row(&fx.store, "w1").await.rate_limited_until.is_none(), "the handler really did fail before it parked");
}

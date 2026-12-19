//! What the cap, the watcher and the human clear do when the usage record's home check refuses (card c477750e): the hit is not recorded, the hold is not
//! cleared, and the rest of each path goes on as it does for any other failed record or clear.

use loom_engine::{HomeRefusal, HomeShare};
use loom_gateway::UsageControl;

use super::cap::{cap, handler, plant};
use super::*;

/// The home check that passes while `home` is `true` and refuses while it is `false`.
fn check_of(home: Arc<AtomicBool>) -> Arc<loom_engine::HomeCheck> {
    let check = move |_stage: &'static str| {
        if home.load(Ordering::SeqCst) {
            Ok(Box::new(()) as HomeShare)
        } else {
            Err(HomeRefusal("the home moved".into()))
        }
    };
    Arc::new(check)
}

/// A usage file whose home check follows `home`.
fn switched(home: &Arc<AtomicBool>) -> impl FnOnce(&std::path::Path) -> ClaudeUsageFile {
    let check = check_of(Arc::clone(home));
    move |dir| ClaudeUsageFile::guarded(dir, 12, check)
}

#[tokio::test]
async fn a_cap_in_a_refused_home_parks_the_session_and_files_the_class_but_records_nothing() {
    let home = Arc::new(AtomicBool::new(false));
    let fx = Fixture::with_usage("hc-cap", switched(&home)).await;
    plant(&fx, &["w1"]).await;
    handler(&fx).handle("w1", &cap(None), NOW_MS as i64).await.unwrap();
    assert!(!fx.usage.path().exists(), "a refused home's record was written");
    let armed = events(&fx.store, "usage_latch_armed").await;
    assert_eq!(armed.len(), 1);
    assert_eq!(armed[0].detail, Some(json!({ "recordFailed": "home" })));
    assert!(row(&fx.store, "w1").await.rate_limited_until.is_some(), "the park does not wait on the record");

    home.store(true, Ordering::SeqCst);
    handler(&fx).handle("w1", &cap(None), NOW_MS as i64).await.unwrap();
    assert!(fx.usage.path().exists(), "the control cap in the right home did not record: the first assertion proved nothing");
}

/// One resume of a parked session over a record that nothing holds beyond the park, with the home check passing or refusing at the clear: whether the
/// record is still there and how many `usage_latch_cleared` events were filed.
async fn resumed_with_home(open: bool, tag: &str) -> (bool, usize) {
    let home = Arc::new(AtomicBool::new(true));
    let fx = Fixture::with_usage(tag, switched(&home)).await;
    Seed::live("w1", Some(PAST), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.arm_latch();
    home.store(open, Ordering::SeqCst);
    let report = fx.watcher().tick(NOW_MS).await.unwrap();
    assert_eq!(report.resumed, ["w1"], "the resume itself goes on");
    (fx.latch_armed(), events(&fx.store, "usage_latch_cleared").await.len())
}

#[tokio::test]
async fn a_resume_in_a_refused_home_leaves_the_record_and_files_no_clear_but_still_resumes() {
    assert_eq!(resumed_with_home(true, "hc-watch-open").await, (false, 1), "control: the same resume in the right home clears and says so");
    assert_eq!(
        resumed_with_home(false, "hc-watch-moved").await,
        (true, 0),
        "a refused clear removed the record or was said to have cleared"
    );
}

#[tokio::test]
async fn a_human_clear_in_a_refused_home_fails_closed_and_touches_no_session() {
    let home = Arc::new(AtomicBool::new(true));
    let fx = Fixture::with_usage("hc-clear", switched(&home)).await;
    Seed::live("w1", Some(FUTURE), Some(FUTURE)).plant(&fx.store).await;
    fx.host.live(&["w1"]);
    fx.usage.record(NOW_MS as i64, None).unwrap();
    home.store(false, Ordering::SeqCst);
    let control = UsageClear::new(fx.store.clone(), Handle(Arc::clone(&fx.host)), Arc::clone(&fx.usage));
    let refused = control.clear_hold().await.unwrap_err();
    assert_eq!(refused, "the usage record was not cleared: this daemon's home is no longer the one it started in");
    assert!(!refused.contains("the home moved"), "the refusal's own text reached the client: {refused}");
    assert!(fx.usage.path().exists(), "a refused clear removed the record");
    assert!(row(&fx.store, "w1").await.rate_limited_until.is_some(), "a refused clear lifted a park");
    assert!(fx.host.resumed.lock().unwrap().is_empty());

    home.store(true, Ordering::SeqCst);
    control.clear_hold().await.unwrap();
    assert!(!fx.usage.path().exists(), "the control clear in the right home did not clear");
}

//! The human stop over the real service, registry, store and a fake pty: the kill is the registry's own stop path, a worker is retired before the
//! answer, and the daemon's shutdown waits for a stop that was answered but is not finished (card 7fe8ff98).

use std::time::{Duration, Instant};

use loom_pty::fake::FakeHandle;
use serde_json::json;

use super::unpark::{event_rows, manager, wake_row, worker_of};
use super::*;

const CTRL_C: &[u8] = b"\x03";
pub(super) const BOUND: Duration = Duration::from_secs(5);

/// Polls `condition` until it holds; fails the test if it does not within `BOUND`.
pub(super) async fn until(what: &str, mut condition: impl FnMut() -> bool) {
    let started = Instant::now();
    while !condition() {
        assert!(started.elapsed() < BOUND, "never happened: {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

async fn stop(rig: &Rig, id: &str, mode: StopMode) {
    let answered = tokio::time::timeout(BOUND, SessionControl::stop(&rig.svc, id.to_owned(), mode)).await;
    answered.expect("the stop answered without waiting for its kill").expect("the stop is answered");
}

/// A live session `s1` (a fake child spawned by a resume) and the test's handle on that child.
async fn live(name: &str) -> (Rig, FakeHandle) {
    let rig = rig(name).await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.svc.resume("s1", human()).await.unwrap();
    let child = rig.backend.fake.handle(0).expect("the resume spawned a child");
    (rig, child)
}

/// Every Ctrl-C the session has written so far, accumulated across calls (`written` drains).
fn ctrl_cs(child: &FakeHandle, seen: &mut usize) -> usize {
    *seen += child.written().iter().filter(|write| write.as_slice() == CTRL_C).count();
    *seen
}

#[tokio::test]
async fn a_hard_stop_kills_the_tree_at_once_and_the_session_leaves_the_registry() {
    let (rig, child) = live("stop-hard").await;
    stop(&rig, "s1", StopMode::Hard).await;
    until("the tree was killed", || child.killed()).await;
    until("the registry let the session go", || !rig.svc.is_live_or_starting("s1")).await;
    let mut seen = 0;
    assert_eq!(ctrl_cs(&child, &mut seen), 0, "a hard stop sends no Ctrl-C first");
    assert_eq!(get(&rig, "s1").await.resumability, "resumable", "a stop never takes the resume away");
}

#[tokio::test]
async fn a_graceful_stop_sends_ctrl_c_and_does_not_kill_a_session_that_exits_on_it() {
    let (rig, child) = live("stop-graceful").await;
    let asked = Instant::now();
    stop(&rig, "s1", StopMode::Graceful).await;
    let mut seen = 0;
    until("the Ctrl-C was written", || ctrl_cs(&child, &mut seen) > 0).await;
    child.exit(0);
    until("the registry let the session go", || !rig.svc.is_live_or_starting("s1")).await;
    // The fake's tree reports itself killed after any stop (the report's last sweep), so the kill deadline, not `killed`, tells an escalation.
    assert!(
        asked.elapsed() < Duration::from_secs(3),
        "an engine that exits on Ctrl-C was held to the kill deadline: {:?}",
        asked.elapsed()
    );
}

/// A hard stop that arrives while a graceful one is still waiting for its Ctrl-C to work must not queue behind it: the graceful kill alone would
/// take its full six seconds.
#[tokio::test]
async fn a_hard_stop_during_a_graceful_one_kills_promptly() {
    let (rig, child) = live("stop-hard-mid-graceful").await;
    stop(&rig, "s1", StopMode::Graceful).await;
    let mut seen = 0;
    until("the Ctrl-C was written", || ctrl_cs(&child, &mut seen) > 0).await;
    let asked = Instant::now();
    stop(&rig, "s1", StopMode::Hard).await;
    until("the tree was killed", || child.killed()).await;
    assert!(asked.elapsed() < Duration::from_secs(3), "the hard stop waited for the graceful one: {:?}", asked.elapsed());
}

#[tokio::test]
async fn a_second_stop_of_a_stopped_session_is_harmless() {
    let (rig, child) = live("stop-twice").await;
    stop(&rig, "s1", StopMode::Hard).await;
    until("the registry let the session go", || !rig.svc.is_live_or_starting("s1")).await;
    stop(&rig, "s1", StopMode::Hard).await;
    stop(&rig, "s1", StopMode::Graceful).await;
    assert!(child.killed());
    assert_eq!(rig.backend.fake.spawns(), 1, "a stop never starts anything");
}

#[tokio::test]
async fn an_unknown_session_is_answered_and_leaves_no_trace() {
    let rig = rig("stop-unknown").await;
    stop(&rig, "ghost", StopMode::Hard).await;
    assert!(event_rows(&rig, "worker_retired").await.is_empty());
    assert_eq!(rig.backend.fake.spawns(), 0);
}

#[tokio::test]
async fn stopping_a_worker_cancels_its_wakes_and_files_the_retirement_before_the_answer() {
    let rig = rig("stop-retire").await;
    manager(&rig).await;
    seed(&rig, worker_of(&rig, "w1", "m1", Some("t1"))).await;
    for wake in ["a", "b"] {
        rig.store.wake_insert(wake_row(wake, "w1")).await.unwrap();
    }
    rig.store.wake_insert(wake_row("other", "m1")).await.unwrap();
    stop(&rig, "w1", StopMode::Graceful).await;
    let retired = event_rows(&rig, "worker_retired").await;
    assert_eq!(retired.len(), 1);
    assert_eq!(retired[0].manager_session_id, "m1");
    assert_eq!(retired[0].worker_session_id.as_deref(), Some("w1"));
    assert_eq!(retired[0].task_id.as_deref(), Some("t1"));
    assert_eq!(retired[0].detail, Some(json!({ "reason": "human_stop", "cancelledWakes": 2 })));
    assert_eq!(rig.store.wake_get("a".to_owned()).await.unwrap(), None);
    assert!(rig.store.wake_get("other".to_owned()).await.unwrap().is_some(), "another session's wake stays");
    assert!(rig.store.events_is_worker_retirement_active("w1".to_owned()).await.unwrap());
}

#[tokio::test]
async fn stopping_anything_but_a_worker_retires_nothing() {
    let rig = rig("stop-not-worker").await;
    manager(&rig).await;
    rig.store.wake_insert(wake_row("m-wake", "m1")).await.unwrap();
    stop(&rig, "m1", StopMode::Hard).await;
    assert!(event_rows(&rig, "worker_retired").await.is_empty());
    assert!(rig.store.wake_get("m-wake".to_owned()).await.unwrap().is_some());
}

/// The route answers before the kill ends. The daemon's end must still wait for that kill: a stop whose kill is held open keeps `end_sessions`
/// from reporting done until the kill finishes.
#[tokio::test]
async fn the_shutdown_waits_for_a_stop_that_was_answered_but_has_not_finished() {
    let (rig, child) = live("stop-shutdown").await;
    let release = child.hold_kill();
    stop(&rig, "s1", StopMode::Hard).await;
    until("the kill began", || child.kill_started()).await;
    let start = Arc::clone(&rig.svc.inner.start);
    assert!(!start.end_sessions(Duration::from_millis(300)).await, "the shutdown did not wait for the kill that was still held");
    release.send(()).unwrap();
    assert!(start.end_sessions(BOUND).await, "the shutdown finished once the kill did");
    assert!(child.killed());
}

/// The route's own path (`SessionControl::stop`) for a session whose resume is still spawning: the row is already live and the registry holds only
/// a starting slot. The stop answers, with the worker's retirement already filed, and kills the engine once it is up. The rig's exit recorder writes
/// no row, so "the session ended" is its exit write arriving (the row's `exited` is the real recorder's, pinned by its own tests).
#[tokio::test]
async fn a_stop_during_a_resumes_start_kills_the_engine_that_comes_up_and_files_the_retirement_first() {
    let rig = rig("stop-during-start").await;
    manager(&rig).await;
    seed(&rig, worker_of(&rig, "w1", "m1", None)).await;
    rig.backend.hold();
    let opened = OpenBackendOnDrop(Arc::clone(&rig.backend));
    let resumed = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume("w1", human()).await }
    });
    until("the spawn is in flight", || rig.backend.args.lock().unwrap().len() == 1).await;
    assert_eq!(get(&rig, "w1").await.process_state, "live", "the row is already live while the engine is not");
    assert!(rig.backend.fake.handle(0).is_none(), "no engine exists yet");
    stop(&rig, "w1", StopMode::Hard).await;
    assert_eq!(event_rows(&rig, "worker_retired").await.len(), 1, "the retirement was filed before the answer, while the start was held");
    rig.backend.open();
    resumed.await.unwrap().expect("the resume itself succeeded");
    drop(opened);
    let child = rig.backend.fake.handle(0).expect("the engine came up");
    until("the engine that came up was killed", || child.killed()).await;
    until("the registry let the session go", || !rig.svc.is_live_or_starting("w1")).await;
    assert_eq!(rig.exits_entered.load(std::sync::atomic::Ordering::SeqCst), 1, "its exit reached the recorder once");
    assert_eq!(rig.backend.fake.spawns(), 1);
}

/// Opens the backend's hold when dropped, so a test that fails while the spawn is held fails instead of hanging its blocking thread.
pub(super) struct OpenBackendOnDrop(pub(super) Arc<Recording>);

impl Drop for OpenBackendOnDrop {
    fn drop(&mut self) {
        self.0.open();
    }
}

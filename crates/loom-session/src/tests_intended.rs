//! An exit is `intended` when a stop was asked for, by the actor or through `kill_tree` (TS `live.stopping`), and `ExitPending` is a transient refusal.
//! A wait is on a published state, never a sleep.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use loom_pty::fake::{fake_child, fake_child_with_pid};
use loom_pty::KillMode;

use crate::{
    ClaimMode, ClaimRefused, ExitRecord, ExitRow, RecordFuture, SessionConfig, SessionHandle, SessionRecorder, SessionRegistry, Snapshot,
    SpawnFailureInfo, StartError, TokioClock,
};

const EPOCH: u64 = 7_000_000;

#[derive(Default)]
struct Seen {
    exits: Mutex<Vec<ExitRecord>>,
    failures: Mutex<usize>,
}

impl SessionRecorder for Seen {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, exit: ExitRecord) -> RecordFuture {
        self.exits.lock().unwrap().push(exit);
        Box::pin(async { Ok(()) })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: SpawnFailureInfo) -> RecordFuture {
        let row = self.record_exit(session_id, exit);
        Box::pin(async move {
            row.await?;
            *self.failures.lock().unwrap() += 1;
            Ok(())
        })
    }
}

fn registry() -> (SessionRegistry, Arc<Seen>) {
    let seen = Arc::new(Seen::default());
    (SessionRegistry::with_clock(seen.clone(), Arc::new(TokioClock::new(EPOCH))), seen)
}

async fn settled(handle: &SessionHandle) -> Snapshot {
    let mut watch = handle.snapshot.clone();
    let reached = tokio::time::timeout(Duration::from_secs(60), watch.wait_for(|s| s.exit_row == ExitRow::Committed))
        .await
        .expect("the exit row never settled")
        .expect("the snapshot closed");
    reached.clone()
}

#[tokio::test(start_paused = true)]
async fn an_exit_after_kill_tree_is_intended() {
    let (registry, seen) = registry();
    let (child, _fake) = fake_child();
    let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
    handle.kill_tree(KillMode::Hard).await.unwrap().expect("the live tree is killed");
    let snapshot = settled(&handle).await;
    assert_eq!(snapshot.exit.map(|e| e.intended), Some(true));
    assert_eq!(seen.exits.lock().unwrap().iter().map(|e| e.intended).collect::<Vec<_>>(), [true], "the recorder is told too");
}

#[tokio::test(start_paused = true)]
async fn an_exit_nobody_asked_for_is_not_intended() {
    let (registry, seen) = registry();
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
    fake.exit(3);
    settled(&handle).await;
    assert_eq!(seen.exits.lock().unwrap().iter().map(|e| e.intended).collect::<Vec<_>>(), [false]);
}

/// An intended kill of a root that never reported a pid is a stop, not a spawn failure: the same rule as a stop through the actor.
#[tokio::test(start_paused = true)]
async fn a_kill_tree_of_a_root_with_no_pid_files_no_spawn_failure() {
    for (killed, failures) in [(true, 0), (false, 1)] {
        let (registry, seen) = registry();
        let (child, fake) = fake_child_with_pid(crate::NO_PID);
        let handle = registry.adopt("s1", child, SessionConfig::default()).unwrap();
        if killed {
            handle.kill_tree(KillMode::Hard).await.unwrap();
        } else {
            fake.exit(1);
        }
        settled(&handle).await;
        assert_eq!(*seen.failures.lock().unwrap(), failures, "killed={killed}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_live_session_is_a_duplicate_and_never_retried() {
    let (registry, _seen) = registry();
    let (child, _fake) = fake_child();
    registry.adopt("s1", child, SessionConfig::default()).unwrap();
    let duplicate = registry.adopt("s1", fake_child().0, SessionConfig::default()).err().expect("a live id cannot start twice");
    assert!(matches!(duplicate, StartError::Duplicate(_)) && !duplicate.is_transient());
}

#[test]
fn only_a_refusal_that_passes_is_transient() {
    let task = || Some("t".to_owned());
    let refused = |claim: ClaimRefused| StartError::Refused(claim);
    assert!(refused(ClaimRefused::spawn_in_flight(ClaimMode::Spawn, task())).is_transient());
    assert!(refused(ClaimRefused::merge_in_flight(ClaimMode::Spawn, task(), "op".to_owned())).is_transient());
    assert!(refused(ClaimRefused::cap_full(ClaimMode::ParkWake, 2)).is_transient(), "a park wake's full cap defers");
    assert!(!refused(ClaimRefused::cap_full(ClaimMode::Spawn, 2)).is_transient(), "a spawn's full cap is queued, not retried");
    assert!(!refused(ClaimRefused::live_worker(ClaimMode::Spawn, task(), "w".to_owned())).is_transient());
    assert!(!refused(ClaimRefused::parked(ClaimMode::Spawn, task(), "w".to_owned())).is_transient());
    assert!(StartError::ExitPending("s".to_owned()).is_transient());
    assert!(!StartError::Duplicate("s".to_owned()).is_transient());
    assert!(!StartError::Join { panicked: false }.is_transient());
}

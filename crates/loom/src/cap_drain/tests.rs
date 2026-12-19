use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use loom_session::{ClaimMode, ClaimRefused, Clock};

use super::*;
use crate::cap_queue::{CapQueued, ReviewTarget};

struct Fixed;

impl Clock for Fixed {
    fn now_ms(&self) -> u64 {
        1_000
    }
}

/// A host whose replays answer from a script, one answer per replay, and which records every call.
#[derive(Default)]
struct Script {
    answers: Mutex<VecDeque<Result<(), DrainError>>>,
    spawned: Mutex<Vec<(String, String)>>,
    notified: Mutex<Vec<(String, Option<String>, String)>>,
    paused: AtomicBool,
    pause_checks: AtomicU64,
}

impl Script {
    fn answering(answers: impl IntoIterator<Item = Result<(), DrainError>>) -> Arc<Self> {
        let script = Self::default();
        *script.answers.lock().unwrap() = answers.into_iter().collect();
        Arc::new(script)
    }

    fn spawned_ops(&self) -> Vec<String> {
        self.spawned.lock().unwrap().iter().map(|(_, op)| op.clone()).collect()
    }
}

impl DrainHost for Arc<Script> {
    fn spawn(&self, manager_id: &str, entry: &CapQueueEntry) -> impl Future<Output = Result<(), DrainError>> + Send {
        self.spawned.lock().unwrap().push((manager_id.to_owned(), entry.queued.op_id.clone()));
        let answer = self.answers.lock().unwrap().pop_front().unwrap_or(Ok(()));
        std::future::ready(answer)
    }

    fn is_paused(&self, _manager_id: &str) -> bool {
        self.pause_checks.fetch_add(1, Ordering::SeqCst);
        self.paused.load(Ordering::SeqCst)
    }

    fn notify(&self, manager_id: &str, task_id: Option<&str>, message: String) {
        self.notified.lock().unwrap().push((manager_id.to_owned(), task_id.map(str::to_owned), message));
    }
}

struct Rig {
    queue: Arc<Mutex<CapQueue>>,
    suppression: DrainSuppression,
    script: Arc<Script>,
    drain: CapDrain<Arc<Script>>,
}

fn rig(answers: impl IntoIterator<Item = Result<(), DrainError>>) -> Rig {
    let queue = Arc::new(Mutex::new(CapQueue::new(Arc::new(Fixed), None)));
    let (suppression, script) = (DrainSuppression::default(), Script::answering(answers));
    let drain = CapDrain::new(queue.clone(), suppression.clone(), script.clone());
    Rig { queue, suppression, script, drain }
}

impl Rig {
    fn enqueue(&self, manager: &str, task: &str) -> CapQueued {
        self.queue.lock().unwrap().record(manager, "agent", Some(task), "kickoff", ReviewTarget::default())
    }

    fn queued(&self, manager: &str) -> Vec<String> {
        self.queue.lock().unwrap().list_by_manager(manager).into_iter().map(|q| q.op_id).collect()
    }
}

#[tokio::test]
async fn a_drain_replays_the_manager_queue_oldest_first_until_it_is_empty() {
    let rig = rig([]);
    let (first, second) = (rig.enqueue("m", "t1"), rig.enqueue("m", "t2"));
    let other = rig.enqueue("other", "t3");
    rig.drain.maybe_drain("m").await;
    assert_eq!(rig.script.spawned_ops(), [first.op_id, second.op_id]);
    assert!(rig.queued("m").is_empty());
    assert_eq!(rig.queued("other"), [other.op_id], "another manager's queue is left alone");
}

#[tokio::test]
async fn a_suppressed_manager_is_not_drained_until_the_guard_drops() {
    let rig = rig([]);
    let queued = rig.enqueue("m", "t1");
    let guard = rig.suppression.suppress("m");
    rig.drain.maybe_drain("m").await;
    assert!(rig.script.spawned_ops().is_empty(), "a drain inside a recycle's window would steal the seat the successor is about to take");
    assert_eq!(rig.queued("m"), std::slice::from_ref(&queued.op_id));
    assert_eq!(rig.script.pause_checks.load(Ordering::SeqCst), 0, "suppressed before anything else is asked");
    drop(guard);
    rig.drain.maybe_drain("m").await;
    assert_eq!(rig.script.spawned_ops(), [queued.op_id]);
}

/// Two recycles of one manager overlap: the first to end must not lift the second's window.
#[tokio::test]
async fn overlapping_suppressions_of_one_manager_end_one_at_a_time() {
    let suppression = DrainSuppression::default();
    let (first, second) = (suppression.suppress("m"), suppression.suppress("m"));
    assert!(suppression.is_suppressed("m"));
    drop(first);
    assert!(suppression.is_suppressed("m"), "the second recycle is still inside its window");
    drop(second);
    assert!(!suppression.is_suppressed("m"));
}

#[test]
fn a_suppression_is_one_managers_only() {
    let suppression = DrainSuppression::default();
    let _guard = suppression.suppress("m");
    assert!(!suppression.is_suppressed("other"));
}

/// A recycle that fails part-way must not leave its manager's queue stuck: the guard ends the window on an unwind as it does on a return.
#[test]
fn a_guard_ends_its_window_when_the_recycle_unwinds() {
    let suppression = DrainSuppression::default();
    let inner = suppression.clone();
    let unwound = std::panic::catch_unwind(move || {
        let _guard = inner.suppress("m");
        assert!(inner.is_suppressed("m"));
        std::panic::resume_unwind(Box::new("the recycle failed"));
    });
    assert!(unwound.is_err());
    assert!(!suppression.is_suppressed("m"));
}

#[tokio::test]
async fn a_paused_managers_queue_is_left_untouched() {
    let rig = rig([]);
    let queued = rig.enqueue("m", "t1");
    rig.script.paused.store(true, Ordering::SeqCst);
    rig.drain.maybe_drain("m").await;
    assert!(rig.script.spawned_ops().is_empty());
    assert_eq!(
        rig.queued("m"),
        std::slice::from_ref(&queued.op_id),
        "not popped and not dropped: an emergency stop must not eat the queue"
    );
    rig.script.paused.store(false, Ordering::SeqCst);
    rig.drain.maybe_drain("m").await;
    assert_eq!(rig.script.spawned_ops(), [queued.op_id]);
}

/// The cap filling again, the manager's usage limit and an exit row still being written are conditions of the moment, not faults of the entry:
/// it goes back to the front with its op id, and the drain stops.
#[tokio::test]
async fn a_replay_that_hits_a_condition_of_the_moment_goes_back_to_the_front_and_stops_the_drain() {
    for refusal in [DrainError::CapFull, DrainError::UsageLimit, DrainError::Transient] {
        let rig = rig([Err(refusal.clone())]);
        let (first, second) = (rig.enqueue("m", "t1"), rig.enqueue("m", "t2"));
        rig.drain.maybe_drain("m").await;
        assert_eq!(rig.script.spawned_ops(), std::slice::from_ref(&first.op_id), "{refusal:?}: the drain stops at the first put back");
        assert_eq!(rig.queued("m"), [first.op_id.clone(), second.op_id.clone()], "{refusal:?}: same op id, same place");
        assert!(rig.script.notified.lock().unwrap().is_empty(), "{refusal:?}: nothing was dropped, so nobody is told");
        rig.drain.maybe_drain("m").await;
        assert_eq!(
            rig.script.spawned_ops(),
            [first.op_id.clone(), first.op_id, second.op_id],
            "{refusal:?}: the next drain retries it first"
        );
    }
}

#[tokio::test]
async fn a_replay_that_fails_for_itself_is_dropped_and_told_and_the_rest_still_drain() {
    let rig = rig([Err(DrainError::Failed("its task went terminal".to_owned()))]);
    let (broken, fine) = (rig.enqueue("m", "t1"), rig.enqueue("m", "t2"));
    rig.drain.maybe_drain("m").await;
    assert_eq!(rig.script.spawned_ops(), [broken.op_id.clone(), fine.op_id], "the drain went on to the next entry");
    assert!(rig.queued("m").is_empty(), "the failed entry is not put back");
    let told = rig.script.notified.lock().unwrap().clone();
    assert_eq!(
        told,
        [(
            "m".to_owned(),
            Some("t1".to_owned()),
            format!(
                "[loom:cap-queue-autofire-failed] queued spawn (opId {}, task t1, agent agent) failed to auto-fire: its task went terminal — dropped from the queue; re-call worker_spawn yourself if it's still needed.",
                broken.op_id
            )
        )]
    );
}

#[tokio::test]
async fn a_taskless_failure_names_the_task_as_taskless() {
    let rig = rig([Err(DrainError::Failed("boom".to_owned()))]);
    rig.queue.lock().unwrap().record("m", "agent", None, "kickoff", ReviewTarget::default());
    rig.drain.maybe_drain("m").await;
    let told = rig.script.notified.lock().unwrap().clone();
    assert!(told[0].2.contains("task taskless,"), "{}", told[0].2);
    assert_eq!(told[0].1, None);
}

#[test]
fn a_start_error_is_classified_for_the_drain() {
    let refused = |claim: ClaimRefused| StartError::Refused(claim);
    assert_eq!(DrainError::from_start_error(&refused(ClaimRefused::cap_full(ClaimMode::Spawn, 2))), DrainError::CapFull);
    assert_eq!(DrainError::from_start_error(&StartError::ExitPending("s".to_owned())), DrainError::Transient);
    let live = refused(ClaimRefused::live_worker(ClaimMode::Spawn, Some("t".to_owned()), "w".to_owned()));
    assert_eq!(DrainError::from_start_error(&live), DrainError::Failed(live.to_string()));
    let duplicate = StartError::Duplicate("s".to_owned());
    assert_eq!(DrainError::from_start_error(&duplicate), DrainError::Failed(duplicate.to_string()));
}

//! The pass as a daemon task: it starts only once the gateway is accepting, and the daemon's stop ends it.

use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use loom_gateway::ControlFuture;
use loom_store::EventInput;
use tokio::sync::Notify;

use super::*;
use crate::nudge::{Nudge, NudgeReceipt, RecordOnly};
use crate::recover::{Finished, HaltedEarly, Pair, SessionFacts, SettleEarly, Stranded};

fn stranded() -> Stranded {
    Stranded { predecessor_id: "p".to_owned(), fresh_id: "f".to_owned(), successor_reached_ready_but_unlinked: false }
}

fn pair() -> Pair {
    Pair { predecessor_id: "p".to_owned(), fresh_id: "f".to_owned() }
}
use crate::resume::ResumeError;
use crate::spawn::testing::capture;

#[derive(Default)]
struct Counting {
    calls: AtomicUsize,
    called: Notify,
    /// A call that answers only once `release` fires: an attempt the stop must not cut short.
    hold: bool,
    release: Arc<Notify>,
}

impl FleetResumer for Counting {
    fn resume_decided(&self, _: &str, _: crate::wake::KillEpoch) -> ControlFuture<Result<(), ResumeError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.called.notify_one();
        let (hold, release) = (self.hold, Arc::clone(&self.release));
        Box::pin(async move {
            if hold {
                release.notified().await;
            }
            Ok(())
        })
    }

    fn kill_epoch(&self) -> crate::wake::KillEpoch {
        crate::wake::KillEpoch::default()
    }

    fn wait_released(&self, _: &str) -> ControlFuture<()> {
        Box::pin(async {})
    }
}

/// A store that counts the events appended to it.
#[derive(Default)]
struct Counted {
    appended: AtomicUsize,
}

impl RecoveryStore for Counted {
    fn facts(&self, _: &str) -> ControlFuture<SessionFacts> {
        Box::pin(async { SessionFacts::default() })
    }

    fn append(&self, _: EventInput) -> ControlFuture<Result<(), String>> {
        self.appended.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }

    fn worker_bar(&self, _: &str, _: &str) -> ControlFuture<Option<String>> {
        Box::pin(async { None })
    }
}

/// A sink that panics: the pass task itself ends abnormally.
struct Panicking;

impl Nudges for Panicking {
    fn send(&self, _: Nudge) -> NudgeReceipt {
        panic!("the sink failed");
    }
}

/// A stage 1 that finishes nothing: the pass over the crashed fleet alone.
struct NoLate;

impl FinishReconciles for NoLate {
    fn finish(&self, _: ReconcileEarly, _: CancellationToken) -> ControlFuture<Finished> {
        Box::pin(async { Finished::default() })
    }
}

/// A stage 1 that answers a fixed result and records how many resumes had already been made when it ran.
struct FakeLate {
    answer: Mutex<Option<Finished>>,
    resumes_before: Mutex<Vec<usize>>,
    resumer: Arc<Counting>,
    saw_early: Mutex<Vec<bool>>,
}

impl FinishReconciles for FakeLate {
    fn finish(&self, early: ReconcileEarly, _: CancellationToken) -> ControlFuture<Finished> {
        self.resumes_before.lock().unwrap().push(self.resumer.calls.load(Ordering::SeqCst));
        self.saw_early.lock().unwrap().push(!early.is_empty());
        let answer = self.answer.lock().unwrap().take().unwrap_or_default();
        Box::pin(async move { answer })
    }
}

fn boot() -> Boot {
    Boot { clean_stop: false, had_crash_log: true, booted_at: "2026-01-01T00:00:00.000Z".to_owned(), supervisor_iteration: None }
}

fn inputs() -> RecoveryInputs {
    RecoveryInputs {
        workers: Vec::new(),
        solo_managers: vec!["m1".to_owned()],
        early: ReconcileEarly::default(),
        nul: HashMap::new(),
        scanning: None,
        busy_at_crash: HashMap::new(),
        boot: boot(),
    }
}

fn start(resumer: &Arc<Counting>, ready: oneshot::Receiver<()>, stopping: &CancellationToken) -> RecoveryTask {
    start_over(resumer, &Arc::new(Counted::default()), inputs(), ready, stopping)
}

fn start_over(
    resumer: &Arc<Counting>,
    store: &Arc<Counted>,
    inputs: RecoveryInputs,
    ready: oneshot::Receiver<()>,
    stopping: &CancellationToken,
) -> RecoveryTask {
    RecoveryTask::start(Arc::clone(resumer), Arc::clone(store), Arc::new(RecordOnly::default()), Arc::new(NoLate), inputs, ready, stopping)
}

/// With the clock paused the sleep ends only when every other task is blocked, so after it the task is parked on `ready` and a call count of zero
/// is a fact about that wait, not about how far a thread got.
async fn until_every_task_is_blocked() {
    tokio::time::sleep(Duration::from_secs(3600)).await;
}

#[tokio::test(start_paused = true)]
async fn nothing_is_resumed_until_the_gateway_is_accepting() {
    let resumer = Arc::new(Counting::default());
    let (open, ready) = oneshot::channel();
    let task = start(&resumer, ready, &CancellationToken::new());
    until_every_task_is_blocked().await;
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 0, "the pass waits for the accept loop");
    open.send(()).unwrap();
    resumer.called.notified().await;
    task.stop(Duration::from_secs(5)).await;
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 1);
}

/// Decision 08c81809: stage 1 fills the sets stage 2 filters on, so it runs first. The manager below is the retired successor: it must never be resumed,
/// and nothing may have been resumed when stage 1 ran.
#[tokio::test(start_paused = true)]
async fn the_late_stage_runs_before_any_resume_and_its_retired_set_keeps_that_manager_out_of_the_crash_pass() {
    let resumer = Arc::new(Counting::default());
    let late = Arc::new(FakeLate {
        answer: Mutex::new(Some(Finished { retired: HashSet::from(["m1".to_owned()]), ..Finished::default() })),
        resumes_before: Mutex::default(),
        resumer: Arc::clone(&resumer),
        saw_early: Mutex::default(),
    });
    let early =
        ReconcileEarly { settle: SettleEarly { stranded: vec![stranded()], ..SettleEarly::default() }, ..ReconcileEarly::default() };
    let (open, ready) = oneshot::channel();
    let task = RecoveryTask::start(
        Arc::clone(&resumer),
        Arc::new(Counted::default()),
        Arc::new(RecordOnly::default()),
        Arc::clone(&late),
        RecoveryInputs { early, ..inputs() },
        ready,
        &CancellationToken::new(),
    );
    open.send(()).unwrap();
    until_every_task_is_blocked().await;
    task.stop(Duration::from_secs(5)).await;
    assert_eq!(*late.resumes_before.lock().unwrap(), [0], "stage 1 ran once, before the first resume");
    assert_eq!(*late.saw_early.lock().unwrap(), [true], "it was handed the early results");
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 0, "the retired manager was skipped, so nothing was resumed");
}

#[tokio::test(start_paused = true)]
async fn the_consolidated_set_keeps_a_predecessor_out_of_the_crash_pass_too() {
    let resumer = Arc::new(Counting::default());
    let late = Arc::new(FakeLate {
        answer: Mutex::new(Some(Finished { consolidated: HashSet::from(["m1".to_owned()]), ..Finished::default() })),
        resumes_before: Mutex::default(),
        resumer: Arc::clone(&resumer),
        saw_early: Mutex::default(),
    });
    let (open, ready) = oneshot::channel();
    let task = RecoveryTask::start(
        Arc::clone(&resumer),
        Arc::new(Counted::default()),
        Arc::new(RecordOnly::default()),
        late,
        inputs(),
        ready,
        &CancellationToken::new(),
    );
    open.send(()).unwrap();
    until_every_task_is_blocked().await;
    task.stop(Duration::from_secs(5)).await;
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 0);
}

fn orphan(id: &str) -> CrashOrphanedWorker {
    CrashOrphanedWorker {
        worker_session_id: id.to_owned(),
        manager_session_id: "m1".to_owned(),
        reported_state: None,
        awaiting_review: false,
    }
}

/// How many events a pass over one crashed worker appends, given what the scan task is made to answer.
async fn events_filed(scanning: Option<JoinHandle<HashMap<String, NulScan>>>) -> usize {
    let resumer = Arc::new(Counting::default());
    let store = Arc::new(Counted::default());
    let (open, ready) = oneshot::channel();
    let task = start_over(
        &resumer,
        &store,
        RecoveryInputs { workers: vec![orphan("w1")], scanning, ..inputs() },
        ready,
        &CancellationToken::new(),
    );
    open.send(()).unwrap();
    until_every_task_is_blocked().await;
    task.stop(Duration::from_secs(5)).await;
    store.appended.load(Ordering::SeqCst)
}

#[tokio::test(start_paused = true)]
async fn the_scan_the_boot_started_is_awaited_by_the_pass_and_its_finding_reaches_the_executor() {
    let flagged = NulScan { count: 1, tracked_count: 1, paths: vec!["a.rs".to_owned()], ..NulScan::default() };
    let none = events_filed(None).await;
    let scanned = events_filed(Some(tokio::spawn(async move { HashMap::from([("w1".to_owned(), flagged)]) }))).await;
    assert_eq!(scanned, none + 1, "the finding is filed as one more event than the same pass with no scan result");
}

/// The scan the boot started is still running when the gateway comes up: the pass waits for it, on a clock that only moves when every task is blocked.
#[tokio::test(start_paused = true)]
async fn a_scan_that_resolves_after_a_sleep_is_still_awaited_and_its_finding_filed() {
    let flagged = NulScan { count: 1, tracked_count: 1, paths: vec!["a.rs".to_owned()], ..NulScan::default() };
    let none = events_filed(None).await;
    let slow = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(15)).await;
        HashMap::from([("w1".to_owned(), flagged)])
    });
    assert_eq!(events_filed(Some(slow)).await, none + 1, "a result that arrives after a pause is not missed");
}

#[tokio::test(start_paused = true)]
async fn a_scan_task_that_panicked_costs_the_pass_nothing_but_the_finding() {
    let broken = tokio::spawn(async { panic!("the scan failed") });
    assert_eq!(events_filed(Some(broken)).await, events_filed(None).await);
}

#[tokio::test(start_paused = true)]
async fn a_stop_ends_the_wait_for_the_scan_without_a_resume() {
    let resumer = Arc::new(Counting::default());
    let (open, ready) = oneshot::channel();
    let stopping = CancellationToken::new();
    let hung = tokio::spawn(std::future::pending::<HashMap<String, NulScan>>());
    let task = start_over(&resumer, &Arc::new(Counted::default()), RecoveryInputs { scanning: Some(hung), ..inputs() }, ready, &stopping);
    open.send(()).unwrap();
    until_every_task_is_blocked().await;
    let begun = tokio::time::Instant::now();
    task.stop(Duration::from_secs(5)).await;
    assert!(begun.elapsed() < Duration::from_secs(5), "the stop did not wait out its bound on a scan that never answers");
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn an_early_result_alone_is_work_for_the_task_and_nothing_at_all_is_not() {
    let nothing = RecoveryInputs { solo_managers: Vec::new(), ..inputs() };
    assert!(nothing.is_empty());
    let settle = SettleEarly { stranded: vec![stranded()], ..SettleEarly::default() };
    let halted = HaltedEarly { pending_resolution: vec![pair()], ..HaltedEarly::default() };
    for early in [ReconcileEarly { settle, ..ReconcileEarly::default() }, ReconcileEarly { halted, ..ReconcileEarly::default() }] {
        assert!(!RecoveryInputs { early, ..RecoveryInputs { solo_managers: Vec::new(), ..inputs() } }.is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn a_gateway_that_never_came_up_recovers_nothing() {
    let resumer = Arc::new(Counting::default());
    let (open, ready) = oneshot::channel::<()>();
    let task = start(&resumer, ready, &CancellationToken::new());
    drop(open);
    task.stop(Duration::from_secs(5)).await;
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test(start_paused = true)]
async fn a_stop_before_the_gateway_is_up_ends_the_task_without_a_resume_even_if_it_opens_at_once() {
    let resumer = Arc::new(Counting::default());
    let store = Arc::new(Counted::default());
    let flagged = RecoveryInputs {
        workers: vec![CrashOrphanedWorker {
            worker_session_id: "w1".to_owned(),
            manager_session_id: "m1".to_owned(),
            reported_state: None,
            awaiting_review: false,
        }],
        nul: HashMap::from([("w1".to_owned(), NulScan { count: 1, tracked_count: 1, ..NulScan::default() })]),
        ..inputs()
    };
    let (open, ready) = oneshot::channel();
    let stopping = CancellationToken::new();
    let task = start_over(&resumer, &store, flagged, ready, &stopping);
    until_every_task_is_blocked().await;
    stopping.cancel();
    open.send(()).unwrap();
    task.stop(Duration::from_secs(5)).await;
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        store.appended.load(Ordering::SeqCst),
        0,
        "a stop already requested wins over a gateway that is ready in the same instant: the pass never began"
    );
}

#[tokio::test(start_paused = true)]
async fn a_stop_never_cuts_an_attempt_in_progress_short() {
    let resumer = Arc::new(Counting { hold: true, ..Counting::default() });
    let sink = Arc::new(RecordOnly::default());
    let (open, ready) = oneshot::channel();
    let task = RecoveryTask::start(
        Arc::clone(&resumer),
        Arc::new(Counted::default()),
        Arc::clone(&sink),
        Arc::new(NoLate),
        inputs(),
        ready,
        &CancellationToken::new(),
    );
    open.send(()).unwrap();
    resumer.called.notified().await;
    let begun = tokio::time::Instant::now();
    task.stop(Duration::from_secs(5)).await;
    assert_eq!(begun.elapsed(), Duration::from_secs(5), "the stop waited its whole bound and left the held attempt alone");
    resumer.release.notify_one();
    // The real check: the attempt runs on a task of its own, so an `abort()` of the pass would not drop it. An aborted pass never reaches the
    // manager's summary; one left to end on its own does, once the held attempt answers.
    let summarised = tokio::time::timeout(Duration::from_secs(60), async {
        while !sink.sent().iter().any(|nudge| nudge.role.as_deref() != Some("worker")) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    assert!(summarised.is_ok(), "the pass was left to finish its held attempt and went on to its summary");
}

#[tokio::test(start_paused = true)]
async fn a_pass_that_ends_abnormally_is_logged_by_the_stop_and_not_discarded() {
    let (log, _guard) = capture();
    let resumer = Arc::new(Counting::default());
    let (open, ready) = oneshot::channel();
    let task = RecoveryTask::start(
        Arc::clone(&resumer),
        Arc::new(Counted::default()),
        Arc::new(Panicking),
        Arc::new(NoLate),
        inputs(),
        ready,
        &CancellationToken::new(),
    );
    open.send(()).unwrap();
    resumer.called.notified().await;
    task.stop(Duration::from_secs(5)).await;
    assert!(log.text().contains("the pass ended abnormally"), "{}", log.text());
}

#[test]
fn the_summary_line_names_only_what_happened() {
    let quiet = Recovered { resumed: vec!["w1".to_owned()], ..Recovered::default() };
    assert_eq!(summary_line(&quiet, &boot()), "[boot] crash recovery: re-parented 1 in-flight worker(s) to their resumed manager(s)");
    let busy = Recovered {
        resumed: vec!["w1".to_owned(), "w2".to_owned()],
        skipped_parked: vec!["w2".to_owned()],
        failed: vec!["w3".to_owned()],
        managers_failed: vec!["m2".to_owned()],
        refused: vec!["w3".to_owned()],
        ..Recovered::default()
    };
    let clean = Boot { clean_stop: true, supervisor_iteration: Some(3), ..boot() };
    assert_eq!(
        summary_line(&busy, &clean),
        "[boot] crash recovery: re-parented 2 in-flight worker(s) to their resumed manager(s), 1 resumed-but-parked (usage hold honored), 1 unresumable (skipped), \
1 manager(s) themselves unresumable (check [crash-recovery] logs above for why), 1 refused by name (not resumable on this daemon) \
(clean stop marker found — nudges classified as a restart, not a crash) (supervisor iteration 3)"
    );
}

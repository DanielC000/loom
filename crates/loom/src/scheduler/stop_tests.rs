//! The runner's stop: a pass is aborted only outside a window (a write), a window is waited for with no time bound, and only a further stop SIGNAL abandons it.
//! The synthetic runners run on a paused clock, so "the bound lapsed" is `advance`, never a sleep; the real-store ones park the scripted host on a `Notify`.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio::sync::{oneshot, Notify};
use tokio_util::sync::CancellationToken;

use super::control::Control;
use super::testing::{events, insert, insert_canary, make_due_after_reconcile, now_ms, row, schedule, world, PAST};
use super::*;
use crate::spawn::testing::capture;

const BOUND: Duration = Duration::from_secs(8);
const WAIT: Duration = Duration::from_secs(20);
const WAITING_FOR_THE_START: &str =
    "the stop is waiting for the start, with its slot claimed, of schedule s1 (agent a); a further stop signal abandons it";
const ABANDONED_THE_START: &str = "a further stop signal abandoned the start, with its slot claimed, of schedule s1 (agent a)";

fn claimed(schedule_id: &str, step: Step) -> Claimed {
    Claimed { schedule_id: schedule_id.to_owned(), agent_id: "a".to_owned(), step }
}

/// Sets its flag when dropped: the proof that a task was ended and its future released.
struct Dropped(Arc<AtomicBool>);

impl Drop for Dropped {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Wakes a waiter when dropped: the proof that the last holder of a scheduler let go of it.
struct Alive(Arc<Notify>);

impl Drop for Alive {
    fn drop(&mut self) {
        self.0.notify_one();
    }
}

/// A runner whose pass has entered a window for `s1` and is parked inside it until `release`.
struct Held {
    runner: RunningScheduler,
    control: Arc<Control>,
    release: Arc<Notify>,
    finished: Arc<AtomicBool>,
}

async fn held_in(step: Step) -> Held {
    let (cancel, control) = (CancellationToken::new(), Arc::new(Control::default()));
    let (entered, release, finished) = (Arc::new(Notify::new()), Arc::new(Notify::new()), Arc::new(AtomicBool::new(false)));
    let task = {
        let (control, entered, release, finished) =
            (Arc::clone(&control), Arc::clone(&entered), Arc::clone(&release), Arc::clone(&finished));
        tokio::spawn(async move {
            let _window = control.enter(claimed("s1", step)).expect("the window opens on an unclosed runner");
            entered.notify_one();
            release.notified().await;
            finished.store(true, Ordering::SeqCst);
        })
    };
    entered.notified().await;
    Held { runner: RunningScheduler::new(cancel, Arc::clone(&control), task), control, release, finished }
}

/// Lets every task that can run, run: after `advance`, the stop under test has either passed its bound or is parked on its second wait.
async fn settle() {
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_pass_outside_a_window_is_aborted_when_the_bound_lapses_and_the_runner_opens_no_window_after() {
    let (cancel, control, dropped) = (CancellationToken::new(), Arc::new(Control::default()), Arc::new(AtomicBool::new(false)));
    let guard = Dropped(Arc::clone(&dropped));
    let task = tokio::spawn(async move {
        let _guard = guard;
        std::future::pending::<()>().await;
    });
    let end = RunningScheduler::new(cancel.clone(), Arc::clone(&control), task).stop(BOUND, std::future::pending()).await;
    assert_eq!(end, StopEnd::Aborted);
    assert!(cancel.is_cancelled(), "the stop cancels the runner's token");
    assert!(dropped.load(Ordering::SeqCst), "the aborted runner was released before the stop returned");
    assert!(control.enter(claimed("s1", Step::Claim)).is_none(), "a closed runner opens no window, so it claims nothing");
}

#[tokio::test(start_paused = true)]
async fn a_stop_with_only_its_first_request_does_not_return_while_a_claimed_start_is_in_flight() {
    let (log, _capture) = capture();
    let held = held_in(Step::Start).await;
    let stopping = tokio::spawn(held.runner.stop(BOUND, std::future::pending()));
    // The stop is polled once first, so its bound starts counting before the clock moves.
    settle().await;
    tokio::time::advance(BOUND * 10).await;
    settle().await;
    assert!(log.text().contains(WAITING_FOR_THE_START), "the stop never reached the wait for the claimed start: {}", log.text());
    assert!(!stopping.is_finished(), "the stop returned although a claimed start was still in flight: it detached or aborted the pass");
    assert!(!held.finished.load(Ordering::SeqCst));
    assert!(held.control.close().is_err(), "the window is still open and the pass was not aborted");
    held.release.notify_one();
    assert_eq!(stopping.await.unwrap(), StopEnd::Joined);
    assert!(held.finished.load(Ordering::SeqCst), "the start ran to its end before the stop returned");
}

#[tokio::test(start_paused = true)]
async fn a_further_stop_signal_abandons_a_claimed_start_and_leaves_it_pending() {
    let (log, _capture) = capture();
    let held = held_in(Step::Start).await;
    let (signal, forced) = oneshot::channel::<()>();
    let stopping = tokio::spawn(held.runner.stop(BOUND, async move { forced.await.unwrap_or_default() }));
    settle().await;
    tokio::time::advance(BOUND * 2).await;
    settle().await;
    assert!(!stopping.is_finished(), "the wait ended before any further signal");
    assert!(!log.text().contains(ABANDONED_THE_START), "the start was reported abandoned before any further signal");
    signal.send(()).unwrap();
    let end =
        tokio::time::timeout(WAIT, stopping).await.expect("a further stop signal did not end the wait for the claimed start").unwrap();
    assert_eq!(end, StopEnd::Detached(claimed("s1", Step::Start)), "the end names the schedule whose claimed start was abandoned");
    assert!(log.text().contains(ABANDONED_THE_START), "the abandonment was not logged: {}", log.text());
    assert!(!held.finished.load(Ordering::SeqCst), "the abandoned start is still pending");
    held.release.notify_one();
}

#[tokio::test(start_paused = true)]
async fn a_signal_before_the_bound_also_abandons_a_claimed_start_and_aborts_nothing() {
    let (log, _capture) = capture();
    let held = held_in(Step::Start).await;
    let end = held.runner.stop(BOUND, std::future::ready(())).await;
    assert_eq!(end, StopEnd::Detached(claimed("s1", Step::Start)));
    assert!(log.text().contains(ABANDONED_THE_START), "the abandonment was not logged: {}", log.text());
    assert!(!held.finished.load(Ordering::SeqCst));
    held.release.notify_one();
}

#[tokio::test(start_paused = true)]
async fn a_window_that_has_claimed_no_slot_is_never_logged_as_a_claimed_one() {
    for (step, doing) in
        [(Step::Claim, "the claim of the slot of schedule s1 (agent a)"), (Step::Write, "the write of the state of schedule s1 (agent a)")]
    {
        let (log, _capture) = capture();
        let held = held_in(step).await;
        let end = held.runner.stop(BOUND, std::future::ready(())).await;
        assert_eq!(end, StopEnd::Detached(claimed("s1", step)));
        let text = log.text();
        assert!(text.contains(&format!("a further stop signal abandoned {doing}")), "the {step:?} window was not named: {text}");
        assert!(!text.contains("claimed"), "a {step:?} window was logged as a claimed slot: {text}");
        held.release.notify_one();
    }
}

/// A host that parks its first start, and counts its starts.
#[derive(Clone, Default)]
struct Parked {
    entered: Arc<Notify>,
    release: Arc<Notify>,
    starts: Arc<AtomicUsize>,
    /// Parks the deploy-note read instead: a pass at a read-only point, before any claim.
    park_note: bool,
    /// Set when a parked deploy-note read is dropped: the pass that was inside it was ended.
    note_dropped: Arc<AtomicBool>,
    /// Held only by the host the scheduler owns: it drops when the last pass and the runner have let go of the scheduler.
    _alive: Option<Arc<Alive>>,
}

impl ScheduleHost for Parked {
    async fn read_deploy_note(&self) -> Result<String, String> {
        if self.park_note {
            let _released = Dropped(Arc::clone(&self.note_dropped));
            self.entered.notify_one();
            std::future::pending::<()>().await;
        }
        Ok(String::new())
    }

    async fn start(&self, _kind: SpawnKind, _request: SpawnRequest) -> Result<String, String> {
        let before = self.starts.fetch_add(1, Ordering::SeqCst);
        self.entered.notify_one();
        if before == 0 {
            self.release.notified().await;
        }
        Ok("m1".to_owned())
    }
}

struct Far;

impl NextFire for Far {
    fn next_fire_at(&self, _cron: &str, _from_ms: i64) -> Result<String, String> {
        Ok("2099-01-01T00:00:00.000Z".to_owned())
    }
}

/// Blocks the computation of an every-minute schedule's next slot, which only a pass makes (the boot reconcile computes the canary's), until the test
/// lets go of the sender. The first `skip` such computations return at once; the next one parks. `reads` counts them all.
struct ParkedCron {
    entered: Arc<Notify>,
    release: Mutex<Option<mpsc::Receiver<()>>>,
    skip: usize,
    reads: AtomicUsize,
}

impl ParkedCron {
    fn new(skip: usize) -> (Arc<Self>, Arc<Notify>, mpsc::Sender<()>) {
        let (entered, (release, held)) = (Arc::new(Notify::new()), mpsc::channel::<()>());
        let cron = Arc::new(Self { entered: Arc::clone(&entered), release: Mutex::new(Some(held)), skip, reads: AtomicUsize::new(0) });
        (cron, entered, release)
    }
}

impl NextFire for ParkedCron {
    fn next_fire_at(&self, cron: &str, _from_ms: i64) -> Result<String, String> {
        if cron == "* * * * *" && self.reads.fetch_add(1, Ordering::SeqCst) >= self.skip {
            let held = self.release.lock().unwrap_or_else(PoisonError::into_inner).take();
            if let Some(held) = held {
                self.entered.notify_one();
                let _ = held.recv_timeout(WAIT);
            }
        }
        Ok("2099-01-01T00:00:00.000Z".to_owned())
    }
}

/// A cron that cannot compute a next slot.
struct Unfirable;

impl NextFire for Unfirable {
    fn next_fire_at(&self, _cron: &str, _from_ms: i64) -> Result<String, String> {
        Err("no next slot".to_owned())
    }
}

struct Clear;

impl PauseControl for Clear {
    fn is_paused(&self, _manager_id: &str) -> bool {
        false
    }

    fn is_globally_paused(&self) -> bool {
        false
    }

    fn kill_epoch(&self) -> crate::wake::KillEpoch {
        crate::wake::KillEpoch::default()
    }
}

impl UsageGate for Clear {
    fn is_limited(&self) -> bool {
        false
    }
}

fn clear() -> Option<Gates> {
    Some(Gates { pause: Arc::new(Clear), usage: Arc::new(Clear) })
}

fn quick() -> Settings {
    Settings { enabled: true, tick_ms: 1.0, caps: Caps::default() }
}

/// Boots the runner over two schedules that are made due only after its boot reconcile has run, so it can never skip them as missed. Returns their slot.
async fn boot_with_two_due(
    store: &Store,
    host: Parked,
    next_fire: Arc<dyn NextFire>,
    cancel: CancellationToken,
) -> (RunningScheduler, String) {
    insert_canary(store).await;
    for id in ["s1", "s2"] {
        insert(store, ScheduleRow { next_fire_at: "2098-01-01T00:00:00.000Z".to_owned(), ..schedule(id, "* * * * *") }).await;
    }
    let runner = running(boot(quick(), store.clone(), host, next_fire, clear(), cancel));
    let due = make_due_after_reconcile(store, &["s1", "s2"]).await;
    (runner, due)
}

/// A parked host's signal, bounded so a runner that never reaches it fails the test instead of hanging it.
async fn wait_for(signal: &Notify) {
    tokio::time::timeout(WAIT, signal.notified()).await.expect("the runner never reached the parked point");
}

fn running(booted: Booted) -> RunningScheduler {
    match booted {
        Booted::Running(runner) => runner,
        Booted::Disabled | Booted::GatesMissing => panic!("the runner was not started"),
    }
}

#[tokio::test]
async fn after_a_stop_no_further_slot_is_claimed_and_the_abandoned_start_still_files_its_event_when_it_ends() {
    let (store, _home) = world("stop-claimed").await;
    let host = Parked::default();
    let (cancel, gone) = (CancellationToken::new(), Arc::new(Notify::new()));
    let scheduled = Parked { _alive: Some(Arc::new(Alive(Arc::clone(&gone)))), ..host.clone() };
    let (runner, due) = boot_with_two_due(&store, scheduled, Arc::new(Far), cancel.clone()).await;
    wait_for(&host.entered).await;
    let (signal, forced) = oneshot::channel::<()>();
    let stopping = tokio::spawn(runner.stop(Duration::from_millis(20), async move { forced.await.unwrap_or_default() }));
    signal.send(()).unwrap();
    let StopEnd::Detached(abandoned) = tokio::time::timeout(WAIT, stopping).await.expect("the stop returned").unwrap() else {
        panic!("a claimed start was not detached");
    };
    assert_eq!(abandoned.step, Step::Start, "the abandoned window is the start of a claimed slot");
    assert!(cancel.is_cancelled(), "the stop cancelled the runner, so the abandoned pass claims nothing after its start");
    host.release.notify_one();
    // The detached pass and the runner have both ended once nothing holds the scheduler: only then is "nothing happened after the stop" a fact.
    wait_for(&gone).await;
    let other = if abandoned.schedule_id == "s1" { "s2" } else { "s1" };
    assert_eq!(events(&store, "schedule_fired").await.len(), 1, "the detached pass filed the event of its claimed slot, and of no other");
    assert_eq!(host.starts.load(Ordering::SeqCst), 1, "no start after the stop");
    assert_eq!(row(&store, other).await.next_fire_at, due, "the other slot was never claimed after the stop");
    assert_ne!(row(&store, &abandoned.schedule_id).await.next_fire_at, due, "the abandoned one was claimed");
}

#[tokio::test]
async fn a_stop_with_the_pass_before_any_claim_aborts_it_and_releases_it_before_the_stop_returns() {
    let (store, _home) = world("stop-idle").await;
    let host = Parked { park_note: true, ..Parked::default() };
    let (runner, due) = boot_with_two_due(&store, host.clone(), Arc::new(Far), CancellationToken::new()).await;
    wait_for(&host.entered).await;
    let end = tokio::time::timeout(WAIT, runner.stop(Duration::from_millis(20), std::future::pending())).await.expect("the stop returned");
    assert_eq!(end, StopEnd::Aborted);
    assert!(
        host.note_dropped.load(Ordering::SeqCst),
        "the stop returned with the aborted pass still alive: the runner's abort detached it"
    );
    assert_eq!(host.starts.load(Ordering::SeqCst), 0);
    assert_eq!((row(&store, "s1").await.next_fire_at, row(&store, "s2").await.next_fire_at), (due.clone(), due));
    assert!(events(&store, "schedule_fired").await.is_empty());
}

#[tokio::test]
async fn a_stop_with_the_pass_inside_a_read_before_its_claim_aborts_it_on_the_first_request_and_claims_nothing() {
    let (store, _home) = world("stop-preclaim-read").await;
    let host = Parked::default();
    let (cron, entered, release) = ParkedCron::new(0);
    let (runner, due) = boot_with_two_due(&store, host.clone(), cron, CancellationToken::new()).await;
    wait_for(&entered).await;
    // The pass is inside the next-slot read of its first schedule: nothing is claimed, so the first request must end it.
    let end = tokio::time::timeout(WAIT, runner.stop(Duration::from_millis(20), std::future::pending()))
        .await
        .expect("the first stop request waited for a pass that had claimed nothing");
    drop(release);
    assert_eq!(end, StopEnd::Aborted);
    assert_eq!(host.starts.load(Ordering::SeqCst), 0);
    assert_eq!((row(&store, "s1").await.next_fire_at, row(&store, "s2").await.next_fire_at), (due.clone(), due));
    assert!(events(&store, "schedule_fired").await.is_empty());
}

#[tokio::test]
async fn a_first_stop_request_ends_a_pass_whose_start_finishes_after_the_bound_and_it_reads_and_claims_nothing_for_the_next_schedule() {
    let (store, _home) = world("stop-after-window").await;
    let (log, _capture) = capture();
    let host = Parked::default();
    // The first every-minute computation (s1's, before its claim) passes; a second one, which only the next schedule's reads could make, would park.
    let (cron, _entered, release) = ParkedCron::new(1);
    let (runner, due) = boot_with_two_due(&store, host.clone(), cron.clone(), CancellationToken::new()).await;
    wait_for(&host.entered).await;
    let stopping = tokio::spawn(runner.stop(Duration::from_millis(20), std::future::pending()));
    // The stop has given the bound up and is waiting on the open window, with no further request.
    let deadline = tokio::time::Instant::now() + WAIT;
    while !log.text().contains("the stop is waiting for the start, with its slot claimed, of schedule") {
        assert!(tokio::time::Instant::now() < deadline, "the stop never reached the wait for the claimed start: {}", log.text());
        tokio::task::yield_now().await;
    }
    host.release.notify_one();
    let end =
        tokio::time::timeout(WAIT, stopping).await.expect("a first request alone left the stop waiting after the window closed").unwrap();
    drop(release);
    assert!(!matches!(end, StopEnd::Detached(_)), "nothing was abandoned: the start ran to its event");
    assert_eq!(cron.reads.load(Ordering::SeqCst), 1, "the pass read the next slot of a schedule after the stop had been asked for");
    assert_eq!(host.starts.load(Ordering::SeqCst), 1, "no second start");
    assert_eq!(events(&store, "schedule_fired").await.len(), 1);
    let (s1, s2) = (row(&store, "s1").await.next_fire_at, row(&store, "s2").await.next_fire_at);
    assert_eq!(
        [s1 == due, s2 == due].iter().filter(|unclaimed| **unclaimed).count(),
        1,
        "exactly one slot was claimed; the other was never touched"
    );
}

#[tokio::test(start_paused = true)]
async fn a_stop_waiting_on_a_window_aborts_a_pass_that_stalls_in_a_read_once_the_window_closes_without_a_further_request() {
    let (log, _capture) = capture();
    let (cancel, control) = (CancellationToken::new(), Arc::new(Control::default()));
    let (entered, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let task = {
        let (control, entered, release) = (Arc::clone(&control), Arc::clone(&entered), Arc::clone(&release));
        tokio::spawn(async move {
            let window = control.enter(claimed("s1", Step::Start)).expect("the window opens on an unclosed runner");
            entered.notify_one();
            release.notified().await;
            drop(window);
            // A read that never returns: only an abort ends it.
            std::future::pending::<()>().await;
        })
    };
    entered.notified().await;
    let stopping = tokio::spawn(RunningScheduler::new(cancel, control, task).stop(BOUND, std::future::pending()));
    settle().await;
    tokio::time::advance(BOUND * 10).await;
    settle().await;
    assert!(log.text().contains(WAITING_FOR_THE_START), "the stop never reached the wait for the claimed start: {}", log.text());
    assert!(!stopping.is_finished());
    release.notify_one();
    let end =
        tokio::time::timeout(WAIT, stopping).await.expect("the stop kept waiting after the window closed and the pass stalled").unwrap();
    assert_eq!(end, StopEnd::Aborted);
}

/// A scheduler over `store` that has already been stopped, with a cron that never parks and counts its computations.
fn cancelled_scheduler(store: &Store) -> (Scheduler<Parked>, Arc<ParkedCron>) {
    let (cron, _entered, _release) = ParkedCron::new(usize::MAX);
    let cancel = CancellationToken::new();
    cancel.cancel();
    let scheduler =
        Scheduler::new(store.clone(), Parked::default(), cron.clone(), Arc::new(Clear), Arc::new(Clear), Caps::default(), cancel);
    (scheduler, cron)
}

#[tokio::test]
async fn a_cancelled_pass_reads_no_next_slot_and_claims_nothing() {
    let (store, _home) = world("cancelled-tick").await;
    insert(&store, schedule("s1", "* * * * *")).await;
    let (scheduler, cron) = cancelled_scheduler(&store);
    assert_eq!(scheduler.tick(now_ms()).await.unwrap(), TickReport::default());
    assert_eq!(cron.reads.load(Ordering::SeqCst), 0, "a cancelled pass went on to read the next schedule");
    assert_eq!(row(&store, "s1").await.next_fire_at, PAST);
}

#[tokio::test]
async fn a_cancelled_reconcile_reads_no_next_slot_and_moves_nothing() {
    let (store, _home) = world("cancelled-reconcile").await;
    insert(&store, schedule("s1", "* * * * *")).await;
    let (scheduler, cron) = cancelled_scheduler(&store);
    scheduler.reconcile_missed(now_ms()).await.unwrap();
    assert_eq!(cron.reads.load(Ordering::SeqCst), 0, "a cancelled reconcile went on to read the next row");
    assert_eq!(row(&store, "s1").await.next_fire_at, PAST);
    assert!(events(&store, "schedule_fire_missed").await.is_empty());
}

/// Stops the runner from inside the next-slot read, as a stop that lands during that read would, and then answers as scripted.
struct StopsInTheRead {
    cancel: CancellationToken,
    answer: Result<String, String>,
}

impl NextFire for StopsInTheRead {
    fn next_fire_at(&self, _cron: &str, _from_ms: i64) -> Result<String, String> {
        self.cancel.cancel();
        self.answer.clone()
    }
}

/// A usage read that counts itself.
#[derive(Default)]
struct CountedUsage(AtomicUsize);

impl UsageGate for CountedUsage {
    fn is_limited(&self) -> bool {
        self.0.fetch_add(1, Ordering::SeqCst);
        false
    }
}

/// A scheduler whose runner is stopped from inside the next-slot read.
fn stopped_in_the_read(store: &Store, answer: Result<String, String>) -> (Scheduler<Parked>, Arc<CountedUsage>) {
    let (cancel, usage) = (CancellationToken::new(), Arc::new(CountedUsage::default()));
    let cron = Arc::new(StopsInTheRead { cancel: cancel.clone(), answer });
    let scheduler = Scheduler::new(store.clone(), Parked::default(), cron, Arc::new(Clear), usage.clone(), Caps::default(), cancel);
    (scheduler, usage)
}

#[tokio::test]
async fn a_stop_during_the_next_slot_read_opens_no_failure_window_and_writes_nothing() {
    let (store, _home) = world("stop-in-read-unfirable").await;
    insert(&store, schedule("s1", "* * * * *")).await;
    let (scheduler, _usage) = stopped_in_the_read(&store, Err("no next slot".to_owned()));
    let report = scheduler.tick(now_ms()).await.unwrap();
    assert_eq!(report.failed, Vec::<String>::new(), "a stopped pass went on to record a failure");
    assert_eq!(row(&store, "s1").await.last_deferred_reason, None, "a stopped pass wrote a failure deferral");
    assert!(events(&store, "schedule_fire_failed").await.is_empty());
}

#[tokio::test]
async fn a_stop_during_the_next_slot_read_makes_no_usage_read_and_claims_nothing() {
    let (store, _home) = world("stop-in-read-ok").await;
    insert(&store, schedule("s1", "* * * * *")).await;
    let (scheduler, usage) = stopped_in_the_read(&store, Ok("2099-01-01T00:00:00.000Z".to_owned()));
    scheduler.tick(now_ms()).await.unwrap();
    assert_eq!(usage.0.load(Ordering::SeqCst), 1, "only the read before the loop: a stopped pass read the usage again");
    assert_eq!(row(&store, "s1").await.next_fire_at, PAST, "a stopped pass claimed its slot");
    assert!(events(&store, "schedule_fired").await.is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_window_that_closed_before_the_stop_waited_is_not_missed() {
    let control = Control::default();
    let window = control.enter(claimed("s1", Step::Start)).expect("the window opens on an unclosed runner");
    assert!(control.close().is_err(), "the window is open");
    drop(window);
    tokio::time::timeout(WAIT, control.window_closed())
        .await
        .expect("the close of the window was missed: no permit was stored for a later wait");
}

#[tokio::test(start_paused = true)]
async fn a_detached_stop_leaves_the_runner_closed_to_new_windows() {
    let held = held_in(Step::Start).await;
    let end = held.runner.stop(BOUND, std::future::ready(())).await;
    assert_eq!(end, StopEnd::Detached(claimed("s1", Step::Start)));
    assert!(
        held.control.enter(claimed("s2", Step::Write)).is_none(),
        "the abandoned pass could still open a window for a deferral or a failure write"
    );
    held.release.notify_one();
}

/// A scheduler over `store` whose runner a stop has already closed: every write window it asks for is refused.
fn closed_scheduler(store: &Store, next_fire: Arc<dyn NextFire>, caps: Caps) -> Scheduler<Parked> {
    let scheduler =
        Scheduler::new(store.clone(), Parked::default(), next_fire, Arc::new(Clear), Arc::new(Clear), caps, CancellationToken::new());
    assert!(scheduler.control.close().is_ok());
    scheduler
}

#[tokio::test]
async fn a_closed_runner_writes_no_deferral_and_no_event() {
    let (store, _home) = world("closed-defer").await;
    insert(&store, schedule("s1", "* * * * *")).await;
    let caps = Caps { managers: 0.0, auditors: 0.0 };
    let report = closed_scheduler(&store, Arc::new(Far), caps).tick(now_ms()).await.unwrap();
    assert_eq!(report.deferred, Vec::<String>::new());
    assert_eq!(row(&store, "s1").await.last_deferred_reason, None, "a closed runner wrote a deferral");
    assert!(events(&store, "schedule_fire_deferred").await.is_empty());
    let open =
        Scheduler::new(store.clone(), Parked::default(), Arc::new(Far), Arc::new(Clear), Arc::new(Clear), caps, CancellationToken::new());
    assert_eq!(
        open.tick(now_ms()).await.unwrap().deferred,
        ["s1"],
        "the same pass on an open runner does defer, so the check above can see a write"
    );
    assert_eq!(events(&store, "schedule_fire_deferred").await.len(), 1);
}

#[tokio::test]
async fn a_closed_runner_writes_no_failure_deferral_and_no_event_for_a_schedule_whose_next_slot_cannot_be_computed() {
    let (store, _home) = world("closed-unfirable").await;
    insert(&store, schedule("s1", "* * * * *")).await;
    let report = closed_scheduler(&store, Arc::new(Unfirable), Caps::default()).tick(now_ms()).await.unwrap();
    assert_eq!(report.failed, Vec::<String>::new());
    assert_eq!(row(&store, "s1").await.last_deferred_reason, None, "a closed runner wrote a failure deferral");
    assert!(events(&store, "schedule_fire_failed").await.is_empty());
    let open = Scheduler::new(
        store.clone(),
        Parked::default(),
        Arc::new(Unfirable),
        Arc::new(Clear),
        Arc::new(Clear),
        Caps::default(),
        CancellationToken::new(),
    );
    assert_eq!(open.tick(now_ms()).await.unwrap().failed, ["s1"], "the same pass on an open runner does record it");
    assert_eq!(events(&store, "schedule_fire_failed").await.len(), 1);
}

#[tokio::test]
async fn a_closed_runner_moves_no_missed_slot_and_files_no_missed_event() {
    let (store, _home) = world("closed-reconcile").await;
    insert(&store, schedule("s1", "* * * * *")).await;
    closed_scheduler(&store, Arc::new(Far), Caps::default()).reconcile_missed(now_ms()).await.unwrap();
    assert_eq!(row(&store, "s1").await.next_fire_at, PAST, "a closed runner moved a missed slot with nothing to record it");
    assert!(events(&store, "schedule_fire_missed").await.is_empty());
    let open = Scheduler::new(
        store.clone(),
        Parked::default(),
        Arc::new(Far),
        Arc::new(Clear),
        Arc::new(Clear),
        Caps::default(),
        CancellationToken::new(),
    );
    open.reconcile_missed(now_ms()).await.unwrap();
    assert_ne!(row(&store, "s1").await.next_fire_at, PAST, "the same reconcile on an open runner does move the slot");
    assert_eq!(events(&store, "schedule_fire_missed").await.len(), 1);
}

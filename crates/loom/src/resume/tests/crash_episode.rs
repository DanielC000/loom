//! The exit recorder, the real store and the watcher over one session's life (card 8d661ee4): a crash is resumed, a stop the human asked for ends the
//! episode and is not resumed, and a crash after that is a new episode with a fresh cap. Only the resume itself is a stand-in.

use std::sync::atomic::{AtomicUsize, Ordering};

use loom_gateway::ControlFuture;
use loom_session::{ExitReason, ExitRecord, SessionRecorder};
use loom_store::Store;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use super::unpark::{event_rows, manager, worker_of};
use super::*;
use crate::crash_watch::{AlwaysTell, CrashWatcher, Recoverer, ResumeRecoverer, StoreWorld};
use crate::nudge::{Nudges, Pause, RecordOnly};
use crate::recycle::Recovery;
use crate::resume::{FleetResumer, ResumeError};
use crate::session_recorder::StoreRecorder;

/// A resume that makes the row live and counts itself.
struct Stub {
    store: Store,
    calls: AtomicUsize,
}

impl FleetResumer for Stub {
    fn resume_decided(&self, session_id: &str, _: crate::wake::KillEpoch) -> ControlFuture<Result<(), ResumeError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let (store, id) = (self.store.clone(), session_id.to_owned());
        Box::pin(async move { set_state(&store, &id, "live").await.map_err(|_| ResumeError::NotFound) })
    }

    fn kill_epoch(&self) -> crate::wake::KillEpoch {
        crate::wake::KillEpoch::default()
    }

    fn wait_released(&self, _: &str) -> ControlFuture<()> {
        Box::pin(async {})
    }
}

impl Recoverer for Stub {
    fn paused(&self, _: &Session) -> bool {
        false
    }

    fn second_live_manager(&self, _: &Session) -> ControlFuture<Option<String>> {
        Box::pin(async { None })
    }

    fn task_claim_refusal(&self, _: &Session) -> ControlFuture<Option<String>> {
        Box::pin(async { None })
    }
}

async fn set_state(store: &Store, id: &str, state: &str) -> Result<(), loom_store::StoreError> {
    let (id, state) = (id.to_owned(), state.to_owned());
    store.call(move |c| Ok(c.execute("UPDATE sessions SET process_state = ? WHERE id = ?", [state, id]).map(|_| ())?)).await
}

const CRASH: ExitRecord = ExitRecord { reason: ExitReason::Exited, code: Some(1), intended: false };
const STOP: ExitRecord = ExitRecord { reason: ExitReason::Exited, code: Some(0), intended: true };

struct Life {
    rig: Rig,
    recorder: StoreRecorder,
    stub: Arc<Stub>,
    sink: Arc<RecordOnly>,
}

impl Life {
    async fn begin(name: &str, draining: CancellationToken) -> Self {
        let rig = rig(name).await;
        manager(&rig).await;
        let recorder = StoreRecorder::new(rig.store.clone()).with_crash_filing(draining);
        let stub = Arc::new(Stub { store: rig.store.clone(), calls: AtomicUsize::new(0) });
        Self { rig, recorder, stub, sink: Arc::new(RecordOnly::default()) }
    }

    async fn exit(&self, exit: ExitRecord) {
        self.exit_of("m1", exit).await;
    }

    async fn exit_of(&self, id: &str, exit: ExitRecord) {
        self.recorder.record_exit(id, exit).await.unwrap();
    }

    /// A worker `w1` of the manager, crashed twice with one auto-resume between, so its episode is open with an attempt and a banner on its row.
    async fn crashed_worker(&self) {
        seed(&self.rig, worker_of(&self.rig, "w1", "m1", Some("t1"))).await;
        self.exit_of("w1", CRASH).await;
        self.tick().await;
        assert_eq!(self.stub.calls.load(Ordering::SeqCst), 1, "the first crash is resumed");
        self.exit_of("w1", CRASH).await;
        let banner = "[loom:crash-loop] worker w1 died 3x after auto-resume".to_owned();
        self.rig
            .store
            .call(move |c| Ok(c.execute("UPDATE sessions SET last_error = ? WHERE id = 'w1'", [banner]).map(|_| ())?))
            .await
            .unwrap();
    }

    async fn tick(&self) {
        let world = StoreWorld::new(self.rig.store.clone(), self.rig.svc.inner.env.clone());
        let watcher =
            CrashWatcher::new(Arc::new(world), Arc::clone(&self.stub), Arc::clone(&self.sink) as Arc<dyn Nudges>, Arc::new(AlwaysTell));
        watcher.tick(i64::MAX / 2, &CancellationToken::new()).await;
    }

    async fn kinds(&self) -> Vec<String> {
        let events = self.rig.store.events_for_worker("m1".to_owned()).await.unwrap();
        events.into_iter().map(|e| e.kind).collect()
    }
}

#[tokio::test]
async fn a_stop_the_human_asked_for_ends_the_episode_so_the_watcher_does_not_resume_it_and_a_new_crash_starts_a_fresh_cap() {
    let life = Life::begin("crash-episode", CancellationToken::new()).await;
    life.exit(CRASH).await;
    life.tick().await;
    assert_eq!((life.stub.calls.load(Ordering::SeqCst), life.sink.sent().len()), (1, 1), "a crash is resumed and the session is told");

    life.exit(STOP).await;
    life.tick().await;
    assert_eq!(
        (life.stub.calls.load(Ordering::SeqCst), life.sink.sent().len(), event_rows(&life.rig, "session_resume_attempt").await.len()),
        (1, 1, 1),
        "an intended stop after the resume is not one more re-death: no attempt, no nudge"
    );
    assert_eq!(life.rig.store.session_get("m1".to_owned()).await.unwrap().unwrap().last_error, None, "and no banner");

    life.exit(CRASH).await;
    life.tick().await;
    let attempts = event_rows(&life.rig, "session_resume_attempt").await;
    assert_eq!(life.stub.calls.load(Ordering::SeqCst), 2, "a genuine crash after the stop is resumed");
    assert_eq!(
        attempts.last().and_then(|e| e.detail.as_ref()).map(|d| d["attempt"].clone()),
        Some(json!(1)),
        "the cap restarts with the new episode"
    );
    assert_eq!(life.kinds().await.iter().filter(|k| *k == "session_died").count(), 2);
}

/// The two production readers of the human pause (the watcher's recoverer and the recovery question a halted recycle asks) share ONE latch: a pause on
/// the session's own scope, on the global scope or on its parent's scope holds both, and `ignore_pause` lifts it only for the question.
#[tokio::test]
async fn the_watchers_recoverer_and_the_recovery_question_read_one_latch_for_a_session_the_global_scope_and_its_parent() {
    let life = Life::begin("pause-latch", CancellationToken::new()).await;
    life.exit(CRASH).await;
    let session = life.rig.store.session_get("m1".to_owned()).await.unwrap().unwrap();
    let mut child = session.clone();
    child.parent_session_id = Some("mgr".to_owned());
    let latch = Arc::new(loom_gateway::PauseLatch::new());
    let recoverer = ResumeRecoverer::new(life.rig.svc.clone(), latch.clone());
    let recovery = Recovery::new(life.rig.store.clone(), life.rig.svc.clone(), life.rig.svc.inner.env.clone(), latch.clone());
    for who in [&session, &child] {
        assert!(!recoverer.paused(who), "nothing is paused");
        assert!(recovery.will_recover(who, false).await.unwrap(), "a recorded crash on an eligible session will be recovered");
    }
    for (scope, who) in [("m1", &session), ("global", &session), ("mgr", &child)] {
        latch.pause(scope);
        assert!(recoverer.paused(who), "the recoverer reads a pause on {scope}");
        assert!(!recovery.will_recover(who, false).await.unwrap(), "the recovery question reads a pause on {scope}");
        assert!(
            recovery.will_recover(who, true).await.unwrap(),
            "ignore_pause lifts it for the question, as a keep-waiting decision needs"
        );
        latch.resume(scope);
        assert!(!recoverer.paused(who), "resuming {scope} lifts the recoverer's hold");
        assert!(recovery.will_recover(who, false).await.unwrap(), "and the question's");
    }
    latch.pause("another-manager");
    assert!(!recoverer.paused(&session), "another manager's scope pauses nothing here");
}

/// Pins only the window between the draining cancel and `end_all`: once `end_all` has set `closed`, `RunEndRecorder` skips the exit write entirely
/// (run_end.rs:68), so a session killed at shutdown reaches no recorder at all and a mid-episode session keeps its attempt cap across the restart.
#[tokio::test]
async fn an_exit_between_the_draining_cancel_and_end_all_is_the_daemons_own_and_files_no_death() {
    let draining = CancellationToken::new();
    let life = Life::begin("crash-draining", draining.clone()).await;
    draining.cancel();
    life.exit(CRASH).await;
    assert!(life.kinds().await.is_empty(), "a shutdown never files a death");
    life.tick().await;
    assert_eq!(life.stub.calls.load(Ordering::SeqCst), 0);
}

/// Whether the log's latest crash trigger has no `session_recovered` after it.
fn episode_open(events: &[loom_contract::event::OrchestrationEvent]) -> bool {
    let Some(trigger) = events.iter().rposition(|e| loom_store::CRASH_TRIGGERS.contains(&e.kind.as_str())) else { return false };
    !events[trigger..].iter().any(|e| e.kind == "session_recovered")
}

/// The intended stop's exit row and its episode close are one write: a watcher that reads in between must never see a stopped session whose episode is
/// still open (it would resume what the human stopped, a spend). The pause sits right after the exit write has committed, where the two writes met
/// before they were one job (RED at 84a0798ef: the exit row was committed and the episode still open).
#[tokio::test]
async fn a_watcher_read_never_sees_an_intended_stop_exited_with_its_episode_still_open() {
    let rig = rig("crash-atomic-stop").await;
    manager(&rig).await;
    let store = rig.store.clone();
    let recorder = || StoreRecorder::new(store.clone()).with_crash_filing(CancellationToken::new());
    recorder().record_exit("m1", CRASH).await.unwrap();
    set_state(&store, "m1", "live").await.unwrap();
    let (reached, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let pause: Pause = {
        let (reached, release) = (Arc::clone(&reached), Arc::clone(&release));
        Arc::new(move || {
            let (reached, release) = (Arc::clone(&reached), Arc::clone(&release));
            Box::pin(async move {
                reached.notify_one();
                release.notified().await;
            })
        })
    };
    let stopping = recorder().pausing_after_the_exit_write(pause);
    let stop = tokio::spawn(async move { stopping.record_exit("m1", STOP).await });
    reached.notified().await;
    let seen = store.crash_read("m1".to_owned()).await.unwrap().unwrap();
    release.notify_one();
    stop.await.unwrap().unwrap();
    assert!(
        seen.session.process_state == "exited" && !episode_open(&seen.events),
        "a read after the stop's one write must see the session exited AND its episode closed, saw {} with the episode open: {}",
        seen.session.process_state,
        episode_open(&seen.events)
    );
}

#[tokio::test]
async fn an_unexpected_exit_of_a_resumable_manager_files_the_death_the_watcher_acts_on() {
    let life = Life::begin("crash-died", CancellationToken::new()).await;
    life.exit(CRASH).await;
    assert_eq!(life.kinds().await, ["session_died"]);
}

async fn stopped(life: &Life, id: &str) {
    SessionControl::stop(&life.rig.svc, id.to_owned(), StopMode::Hard).await.unwrap();
}

/// The card's case: the stop of an ALREADY-DEAD worker never reaches the exit recorder, so only the stop path can end its episode.
#[tokio::test]
async fn stopping_a_dead_worker_closes_its_episode_so_the_watcher_neither_resumes_it_nor_pages_the_manager() {
    let life = Life::begin("crash-dead-worker", CancellationToken::new()).await;
    life.crashed_worker().await;
    let paged = life.sink.sent().len();

    stopped(&life, "w1").await;
    life.tick().await;
    life.tick().await;

    assert_eq!(life.stub.calls.load(Ordering::SeqCst), 1, "a stopped worker is not resumed again");
    assert_eq!(life.sink.sent().len(), paged, "the manager that stopped it is not paged");
    assert!(event_rows(&life.rig, "session_recovery_abandoned").await.is_empty());
    let closed = event_rows(&life.rig, "session_recovered").await;
    assert_eq!(closed.len(), 1);
    assert_eq!(closed[0].detail, Some(json!({ "afterAttempts": 1, "reason": "intended-stop" })));
    assert_eq!(life.rig.store.session_get("w1".to_owned()).await.unwrap().unwrap().last_error, None, "the crash-loop banner is gone");

    stopped(&life, "w1").await;
    assert_eq!(event_rows(&life.rig, "session_recovered").await.len(), 1, "a second stop files nothing");

    life.exit_of("w1", CRASH).await;
    life.tick().await;
    assert_eq!(life.stub.calls.load(Ordering::SeqCst), 2, "a genuine crash after the stop is resumed");
    let attempts = event_rows(&life.rig, "session_resume_attempt").await;
    assert_eq!(
        attempts.last().and_then(|e| e.detail.as_ref()).map(|d| d["attempt"].clone()),
        Some(json!(1)),
        "its cap counts from the marker"
    );
}

#[tokio::test]
async fn stopping_a_dead_manager_closes_its_episode_so_the_watcher_does_not_resume_it() {
    let life = Life::begin("crash-dead-manager", CancellationToken::new()).await;
    life.exit(CRASH).await;
    life.tick().await;
    life.exit(CRASH).await;
    assert_eq!(life.stub.calls.load(Ordering::SeqCst), 1);

    stopped(&life, "m1").await;
    life.tick().await;

    assert_eq!(life.stub.calls.load(Ordering::SeqCst), 1, "a stopped manager is not resumed again");
    let closed = event_rows(&life.rig, "session_recovered").await;
    assert_eq!(closed.len(), 1);
    assert_eq!(closed[0].detail, Some(json!({ "afterAttempts": 1, "reason": "intended-stop" })));
}

/// A stop with nothing open files no marker: it is not an event on every ordinary stop.
#[tokio::test]
async fn stopping_a_session_with_no_open_episode_files_no_marker() {
    let life = Life::begin("crash-nothing-open", CancellationToken::new()).await;
    stopped(&life, "m1").await;
    assert!(event_rows(&life.rig, "session_recovered").await.is_empty());
}

const NO_CLOSE: &str =
    "CREATE TRIGGER no_close BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'session_recovered' BEGIN SELECT RAISE(ABORT, 'no'); END";

/// TS swallows a failed close (recordIntendedStop's catch): a stop of a manager answers ok, and the episode stays open for the watcher.
#[tokio::test]
async fn a_close_that_cannot_be_filed_never_fails_the_stop_of_a_manager() {
    let life = Life::begin("crash-close-fails-manager", CancellationToken::new()).await;
    life.exit(CRASH).await;
    life.rig.store.call(|c| Ok(c.execute_batch(NO_CLOSE)?)).await.unwrap();
    SessionControl::stop(&life.rig.svc, "m1".to_owned(), StopMode::Hard).await.expect("the stop answers ok though its close was refused");
    assert!(event_rows(&life.rig, "session_recovered").await.is_empty());
}

/// A worker's retirement and close are one transaction (fail closed, a declared divergence from TS): a refused close leaves no `worker_retired` and no
/// cancelled wake, and the stop reports the fault.
#[tokio::test]
async fn a_close_that_cannot_be_filed_fails_the_stop_of_a_worker_and_retires_nothing() {
    let life = Life::begin("crash-close-fails-worker", CancellationToken::new()).await;
    life.crashed_worker().await;
    life.rig.store.wake_insert(super::unpark::wake_row("w-wake", "w1")).await.unwrap();
    life.rig.store.call(|c| Ok(c.execute_batch(NO_CLOSE)?)).await.unwrap();
    SessionControl::stop(&life.rig.svc, "w1".to_owned(), StopMode::Hard).await.expect_err("the retirement is refused with its close");
    assert!(event_rows(&life.rig, "worker_retired").await.is_empty());
    assert!(life.rig.store.wake_get("w-wake".to_owned()).await.unwrap().is_some(), "the wake stays");
}

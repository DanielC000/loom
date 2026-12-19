//! The park-wake host over the real resume service: the order of its checks (pause, then cap, then claim), the once-per-episode deferral, the
//! dropped-wake note, and the current plan of a timed wake (card 2fbc4cf3).

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::AtomicUsize;

use loom_contract::project::Project;
use serde_json::json;

use super::unpark::{event_rows, fill, manager, park, worker_of};
use super::*;
use crate::nudge::{Dispatch, Nudge, NudgeKind, NudgeReceipt, Nudges};
use crate::wake::{ParkWakeHost, PauseControl, PlanBlocks, Presence, WakeFailure, WakeHost, WakeResume};

struct Pause(AtomicBool);

impl PauseControl for Pause {
    fn is_paused(&self, _manager_id: &str) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    fn is_globally_paused(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    fn kill_epoch(&self) -> crate::wake::KillEpoch {
        crate::wake::KillEpoch::default()
    }
}

#[derive(Default)]
struct Sink(Mutex<Vec<Nudge>>);

impl Sink {
    fn all(&self) -> Vec<Nudge> {
        self.0.lock().unwrap().clone()
    }
}

impl Nudges for Sink {
    fn send(&self, nudge: Nudge) -> NudgeReceipt {
        self.0.lock().unwrap().push(nudge);
        NudgeReceipt::known(Dispatch::Dispatched)
    }
}

struct Plans {
    text: Option<String>,
    calls: AtomicUsize,
}

impl PlanBlocks for Plans {
    fn block<'a>(&'a self, _project: &'a Project) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { self.text.clone() })
    }
}

struct Parts {
    host: ParkWakeHost,
    pause: Arc<Pause>,
    sink: Arc<Sink>,
    plans: Arc<Plans>,
}

fn parts(rig: &Rig, plan: Option<&str>) -> Parts {
    let (pause, sink) = (Arc::new(Pause(AtomicBool::new(false))), Arc::new(Sink::default()));
    let plans = Arc::new(Plans { text: plan.map(str::to_owned), calls: AtomicUsize::new(0) });
    let host = ParkWakeHost::new(rig.store.clone(), rig.svc.clone(), pause.clone(), sink.clone(), plans.clone());
    Parts { host, pause, sink, plans }
}

const CAP_FULL: &str = "park wake deferred: worker cap full";

async fn parked_worker(rig: &Rig) {
    manager(rig).await;
    seed(rig, worker_of(rig, "w1", "m1", Some("t1"))).await;
    park(rig, "w1", "m1", Some("t1"), Some("park-wake")).await;
}

fn seats(rig: &Rig) -> usize {
    rig.svc.inner.start.registry().worker_seats("m1")
}

#[tokio::test]
async fn a_due_wake_of_a_parked_worker_with_a_free_seat_brings_it_back_and_ends_the_park() {
    let rig = rig("pw-resume").await;
    let p = parts(&rig, None);
    parked_worker(&rig).await;
    assert_eq!(p.host.presence("w1"), Presence::Absent);
    p.host.resume("w1").await.unwrap();
    assert_eq!(p.host.presence("w1"), Presence::Running);
    assert_eq!(get(&rig, "w1").await.process_state, "live");
    assert!(!rig.store.session_is_worker_parked("w1".to_owned()).await.unwrap());
    assert_eq!(event_rows(&rig, "worker_unparked").await.len(), 1);
    assert!(p.sink.all().is_empty(), "with no plan set the wake queues nothing of its own: byte-identical to before the plan existed");
    assert_eq!(p.plans.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn the_current_plan_of_a_timed_wake_is_read_after_the_resume_and_queued_alone() {
    let rig = rig("pw-plan").await;
    let p = parts(&rig, Some("PLAN-BLOCK"));
    parked_worker(&rig).await;
    p.host.resume("w1").await.unwrap();
    let sent = p.sink.all();
    assert_eq!(sent.len(), 1, "the plan rides alone: the wake's own note is the scheduler's, queued after it");
    assert_eq!(
        (sent[0].session_id.as_str(), sent[0].text.as_str(), sent[0].kind, sent[0].task_id.as_deref(), sent[0].role.as_deref()),
        ("w1", "PLAN-BLOCK", NudgeKind::Agent, Some("t1"), Some("worker"))
    );
}

#[tokio::test]
async fn a_park_wake_that_lost_the_resume_lock_to_another_start_queues_no_plan_and_is_superseded() {
    let rig = rig("pw-superseded").await;
    let p = parts(&rig, Some("PLAN-BLOCK"));
    parked_worker(&rig).await;
    rig.backend.hold();
    let other = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume("w1", human()).await }
    });
    until("the other path's spawn to be in flight", || spawns_entered(&rig) == 1).await;
    let wake = tokio::spawn(async move {
        let answer = p.host.resume("w1").await;
        (answer, p.plans, p.sink)
    });
    // The wake must be blocked on the resume lock the other path holds before that path ends, or it would read an already-resumed worker.
    until("the wake's resume to reach the lock", || rig.svc.inner.gate_arrivals.load(Ordering::SeqCst) == 2).await;
    rig.backend.open();
    other.await.unwrap().unwrap();
    let (answer, plans, sink) = wake.await.unwrap();
    assert_eq!(answer, Ok(WakeResume::Superseded));
    assert_eq!(plans.calls.load(Ordering::SeqCst), 0, "no plan is read for a resume this wake did not make");
    assert!(sink.all().is_empty());
    assert_eq!(rig.backend.fake.spawns(), 1);
}

/// CR M1: the wake's own pause check ran before it waited for the resume lock, so a pause that lands while it waits is only seen by the claim made after
/// the lock is won. The wake must not spawn.
#[tokio::test]
async fn a_pause_that_lands_while_a_park_wake_waits_for_the_resume_lock_stops_it_spawning() {
    let rig = rig("pw-pause-in-lock-wait").await;
    parked_worker(&rig).await;
    seed(&rig, worker_of(&rig, "w2", "m1", None)).await;
    rig.backend.hold();
    let other = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume("w2", human()).await }
    });
    until("the other path's spawn to be in flight", || spawns_entered(&rig) == 1).await;
    let host = Arc::new(daemon_host(&rig));
    let wake = tokio::spawn({
        let host = Arc::clone(&host);
        async move { host.resume("w1").await }
    });
    until("the wake's resume to reach the lock", || rig.svc.inner.gate_arrivals.load(Ordering::SeqCst) == 2).await;
    assert!(!rig.pause.is_paused("m1"), "the wake passed its own pause check");
    rig.pause.pause("m1");
    rig.backend.open();
    other.await.unwrap().unwrap();
    let outcome = wake.await.unwrap().expect_err("the pause landed before the wake's claim");
    assert!(matches!(&outcome, WakeFailure::Deferred(text) if text.contains("orchestration is paused")), "{outcome:?}");
    assert_eq!(rig.backend.fake.spawns(), 1, "only the other path spawned");
    assert!(rig.store.session_is_worker_parked("w1".to_owned()).await.unwrap(), "the worker is still parked");
}

/// CR M2: a daemon that is stopping refuses every start; the wake waits for the next boot on BOTH paths and is never dropped, nor is the manager
/// told it is gone.
#[tokio::test]
async fn a_start_refused_because_the_daemon_is_stopping_defers_the_wake_on_both_paths() {
    let rig = rig("pw-closed").await;
    let p = parts(&rig, None);
    parked_worker(&rig).await;
    seed(&rig, worker_of(&rig, "w2", "m1", None)).await;
    rig.svc.inner.start.registry().end_all(loom_pty::KillMode::Graceful, std::time::Duration::from_secs(5)).await;
    for id in ["w1", "w2"] {
        let answer = p.host.resume(id).await;
        assert!(matches!(answer, Err(WakeFailure::Deferred(_))), "{id}: {answer:?}");
    }
    assert_eq!(rig.backend.fake.spawns(), 0);
    assert!(p.sink.all().is_empty(), "no `wake is gone` note to the manager");
    assert!(rig.store.session_is_worker_parked("w1".to_owned()).await.unwrap());
}

/// RPR m6: a session whose run has ended while its exit row is still being written is neither resumed nor reported live (a parked wake would be
/// spent on a session that never comes back): the wake waits.
#[tokio::test]
async fn a_wake_for_a_session_inside_its_exit_window_defers_on_both_paths() {
    let rig = rig("pw-exit-window").await;
    let p = parts(&rig, None);
    parked_worker(&rig).await;
    seed(&rig, worker_of(&rig, "w2", "m1", None)).await;
    for id in ["w1", "w2"] {
        rig.svc.resume(id, human()).await.unwrap();
    }
    let window = rig.exit_gate.lock().await;
    rig.backend.fake.handle(0).expect("the first spawn").exit(0);
    rig.backend.fake.handle(1).expect("the second spawn").exit(0);
    until("both exit writes to be in flight", || rig.exits_entered.load(Ordering::SeqCst) == 2).await;
    for id in ["w1", "w2"] {
        assert_eq!(p.host.presence(id), Presence::Exiting);
        let answer = p.host.resume(id).await;
        assert!(matches!(answer, Err(WakeFailure::Deferred(_))), "{id}: {answer:?}");
    }
    assert_eq!(rig.backend.fake.spawns(), 2, "no third pty");
    drop(window);
}

#[tokio::test]
async fn a_wake_that_is_not_for_a_parked_worker_reads_no_plan() {
    let rig = rig("pw-plain").await;
    let p = parts(&rig, Some("PLAN-BLOCK"));
    seed(&rig, worker_of(&rig, "w1", "m1", None)).await;
    seed(&rig, row(&rig, "m9", Some("manager"))).await;
    for id in ["w1", "m9"] {
        p.host.resume(id).await.unwrap();
    }
    assert_eq!(p.plans.calls.load(Ordering::SeqCst), 0);
    assert!(p.sink.all().is_empty());
}

#[tokio::test]
async fn a_pause_holds_the_wake_before_the_cap_is_even_looked_at() {
    let rig = rig("pw-pause").await;
    let p = parts(&rig, None);
    fill(&rig, 3).await;
    parked_worker(&rig).await;
    p.pause.0.store(true, Ordering::SeqCst);
    let held = p.host.resume("w1").await.expect_err("held");
    assert_eq!(held, WakeFailure::Deferred("park wake deferred: orchestration paused".to_owned()));
    assert!(event_rows(&rig, "worker_park_wake_deferred").await.is_empty(), "a pause is not a cap episode");
    assert!(p.sink.all().is_empty());
    assert_eq!(get(&rig, "w1").await.process_state, "exited");
    p.pause.0.store(false, Ordering::SeqCst);
    let full = p.host.resume("w1").await.expect_err("full");
    assert_eq!(full, WakeFailure::Deferred(CAP_FULL.to_owned()), "an unpause hands it on to the next check");
}

/// Parity with the reference, on purpose (card 0cce76a6): only a PARKED worker's wake checks the pause. A plain wake is a session's own note-to-self, and
/// `resume()` has no pause check; a worker that was killed is refused by its retirement or the kill epoch, not by the latch. This runs over a fake pause, so
/// it pins the host's own check only; the claim-level exemption is pinned in `kill_in_flight`.
#[tokio::test]
async fn a_plain_wake_resumes_while_orchestration_is_paused() {
    let rig = rig("pw-plain-paused").await;
    let p = parts(&rig, None);
    seed(&rig, worker_of(&rig, "w1", "m1", None)).await;
    seed(&rig, row(&rig, "m9", Some("manager"))).await;
    p.pause.0.store(true, Ordering::SeqCst);
    for id in ["w1", "m9"] {
        p.host.resume(id).await.unwrap_or_else(|failure| panic!("a plain wake for {id} was held by the pause: {failure:?}"));
        assert_eq!(p.host.presence(id), Presence::Running);
    }
}

/// The wake host the way the daemon makes it, over the one latch the gateway's `/pause` mutates and the resume service's claims read.
fn daemon_host(rig: &Rig) -> ParkWakeHost {
    let plans = Arc::new(Plans { text: None, calls: AtomicUsize::new(0) });
    rig.orchestration.wake_host(rig.store.clone(), &rig.svc, Arc::new(Sink::default()), plans)
}

/// The real latch (the one the gateway's `/pause` mutates) holds a parked worker's wake and its resume releases it.
#[tokio::test]
async fn the_gateways_pause_latch_holds_a_parked_workers_wake_and_the_resume_releases_it() {
    let rig = rig("pw-latch").await;
    let host = daemon_host(&rig);
    parked_worker(&rig).await;
    rig.pause.pause(loom_gateway::GLOBAL_SCOPE);
    assert_eq!(host.resume("w1").await.expect_err("held"), WakeFailure::Deferred("park wake deferred: orchestration paused".to_owned()));
    assert_eq!(get(&rig, "w1").await.process_state, "exited");
    rig.pause.resume(loom_gateway::GLOBAL_SCOPE);
    host.resume("w1").await.unwrap();
    assert_eq!(get(&rig, "w1").await.process_state, "live");
}

/// RPR M2: the host decides at the kill epoch of the latch the claims read. A host over any other latch decides at epoch 0, so once a kill-all has run
/// (and been lifted) every later wake, parked or plain, would be refused as killed forever.
#[tokio::test]
async fn a_wake_decided_after_a_kill_all_that_was_lifted_resumes_a_parked_worker_and_a_plain_one() {
    let rig = rig("pw-after-kill").await;
    let host = daemon_host(&rig);
    parked_worker(&rig).await;
    seed(&rig, worker_of(&rig, "w2", "m1", None)).await;
    rig.pause.kill();
    rig.pause.resume(loom_gateway::GLOBAL_SCOPE);
    assert_ne!(rig.pause.kill_epoch(), 0, "the kill moved the epoch");
    for id in ["w1", "w2"] {
        host.resume(id).await.unwrap_or_else(|failure| panic!("the wake for {id} decided after the kill was refused: {failure:?}"));
        assert_eq!(get(&rig, id).await.process_state, "live", "{id}");
    }
}

#[tokio::test]
async fn a_full_cap_defers_the_wake_and_tells_the_manager_once_per_episode() {
    let rig = rig("pw-episode").await;
    let p = parts(&rig, None);
    fill(&rig, 3).await;
    parked_worker(&rig).await;
    for _ in 0..3 {
        assert_eq!(p.host.resume("w1").await.expect_err("full"), WakeFailure::Deferred(CAP_FULL.to_owned()));
    }
    let filed = event_rows(&rig, "worker_park_wake_deferred").await;
    assert_eq!(filed.len(), 1, "one event for the episode, however many ticks it spans");
    assert_eq!(
        (filed[0].manager_session_id.as_str(), filed[0].worker_session_id.as_deref(), filed[0].task_id.as_deref(), filed[0].detail.clone()),
        ("m1", Some("w1"), Some("t1"), Some(json!({ "phase": "cap_full", "cap": 3, "live": 3 })))
    );
    let sent = p.sink.all();
    assert_eq!(sent.len(), 1, "and one nudge");
    assert_eq!((sent[0].session_id.as_str(), sent[0].kind, sent[0].task_id.as_deref()), ("m1", NudgeKind::Warning, None));
    assert_eq!(
        sent[0].text,
        "[loom:park-wake-deferred] parked worker w1 (task t1) is due to resume but your worker cap (3) is full — its wake is deferred and retried each tick. Free a slot (worker_stop/worker_park another) or worker_unpark it once one frees."
    );
    assert!(rig.store.session_is_worker_parked("w1".to_owned()).await.unwrap(), "a deferral leaves it parked");
}

#[tokio::test]
async fn the_episode_ends_when_the_worker_resumes_so_a_later_full_cap_tells_the_manager_again() {
    let rig = rig("pw-episode-reset").await;
    let p = parts(&rig, None);
    fill(&rig, 3).await;
    parked_worker(&rig).await;
    p.host.resume("w1").await.expect_err("full");
    rig.backend.fake.handle(0).expect("a seat's process").exit(0);
    until("a seat to free", || seats(&rig) == 2).await;
    p.host.resume("w1").await.unwrap();
    assert_eq!(seats(&rig), 3, "the resumed worker holds the seat");
    rig.backend.fake.handle(3).expect("the resumed worker's process").exit(0);
    until("the worker's seat to free", || seats(&rig) == 2).await;
    seed(&rig, worker_of(&rig, "extra", "m1", None)).await;
    rig.svc.resume("extra", auto()).await.unwrap();
    park(&rig, "w1", "m1", Some("t1"), Some("park-wake-2")).await;
    p.host.resume("w1").await.expect_err("full again");
    assert_eq!(event_rows(&rig, "worker_park_wake_deferred").await.len(), 2, "a new episode is a new event");
    assert_eq!(p.sink.all().len(), 2);
}

#[tokio::test]
async fn a_failure_no_later_tick_can_fix_drops_the_wake_and_tells_the_manager() {
    let rig = rig("pw-dropped").await;
    let p = parts(&rig, Some("PLAN-BLOCK"));
    parked_worker(&rig).await;
    rig.backend.fail.store(true, Ordering::SeqCst);
    let WakeFailure::Dropped(reason) = p.host.resume("w1").await.expect_err("fails") else { panic!("a spawn failure is not a wait") };
    let sent = p.sink.all();
    assert_eq!(sent.len(), 1, "only the manager's note: no plan is read for a worker that did not come back");
    assert_eq!((sent[0].session_id.as_str(), sent[0].kind), ("m1", NudgeKind::Warning));
    assert_eq!(
        sent[0].text,
        format!("[loom:park-wake-dropped] parked worker w1 (task t1) could not be resumed at its timed wake ({reason}); the wake is gone and the worker is still parked. Fix the cause and worker_unpark it, or worker_stop it.")
    );
    assert_eq!(p.plans.calls.load(Ordering::SeqCst), 0);
    assert!(rig.store.session_is_worker_parked("w1".to_owned()).await.unwrap());
}

#[tokio::test]
async fn a_wake_for_a_session_that_cannot_be_resumed_at_all_is_dropped_without_a_manager_note() {
    let rig = rig("pw-ghost").await;
    let p = parts(&rig, None);
    let WakeFailure::Dropped(reason) = p.host.resume("ghost").await.expect_err("no such session") else { panic!("dropped") };
    assert_eq!(reason, "session not found");
    assert!(p.sink.all().is_empty());
}

//! The hand-back's completion marker, its retry, the tracked recycle tasks and the lock's liveness re-check (fix round 3 of the halted recycle).

use loom_mcp::{ManagerRecycler, STORE_FAULT};

use super::*;

/// Refuses `recycle_fleet_recovered` until a `judge_fault_lifted` event exists.
pub(super) const PLANT_RECOVERED: &str = "CREATE TRIGGER judge_recovered BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'recycle_fleet_recovered' AND NOT EXISTS (SELECT 1 FROM orchestration_events WHERE kind = 'judge_fault_lifted') BEGIN SELECT RAISE(ABORT, 'planted'); END";

pub(super) async fn lift_fault(rig: &Rig, session: &str) {
    let lifted = loom_store::EventInput {
        manager_session_id: session.to_owned(),
        kind: "judge_fault_lifted".to_owned(),
        detail: serde_json::json!({}),
        worker_session_id: None,
        task_id: None,
    };
    rig.store.event_append(lifted).await.unwrap();
}

pub(super) async fn died_nudges(rig: &Rig, session: &str) -> usize {
    queued_for(rig, session).await.into_iter().filter(|(text, ..)| text.contains("died before becoming ready")).count()
}

#[tokio::test]
async fn a_hand_back_whose_completion_marker_cannot_be_filed_is_tried_again_and_files_everything_once() {
    let rig = rig_in("hand-back-marker-retry", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    sql(&rig, PLANT_RECOVERED).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    let (queue, timings) = settler_parts(&rig);
    let settler = Settler {
        store: &rig.store,
        registry: rig.svc.inner.start.registry(),
        cap_queue: &queue,
        timings,
        lineages: &Default::default(),
        boot_seq: 0,
        nudges: &*rig.nudges,
    };
    assert!(settler.reclaim(&old.id, &fresh).await.is_err(), "a hand-back whose marker was refused is not done");
    assert!(get(&rig, &fresh).await.archived_at.is_some(), "the retirement committed before the hand-back's steps");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty(), "the marker is refused");
    assert_eq!(died_nudges(&rig, &old.id).await, 0, "no died nudge for an unfinished hand-back");
    lift_fault(&rig, &old.id).await;
    assert_eq!(settler.reclaim(&old.id, &fresh).await.unwrap(), Reclaimed::Done, "the next actor finishes it");
    assert_eq!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.len(), 1, "the retry filed the marker once");
    assert_eq!(died_nudges(&rig, &old.id).await, 1, "the died nudge follows the marker and is filed once");
    assert_eq!(settler.reclaim(&old.id, &fresh).await.unwrap(), Reclaimed::Settled, "a finished hand-back is never run again");
    assert_eq!(died_nudges(&rig, &old.id).await, 1);
}

/// The WATCH meets a refused marker: it keeps trying on its next ticks, raises the degraded `timeout` alert at its bound while the fault stands, and once the
/// fault lifts finishes with one marker and one died nudge. The alert is filed in the tick AFTER that tick's reclaim attempt, so seeing it proves an attempt failed.
#[tokio::test]
async fn the_watch_retries_a_refused_hand_back_marker_on_its_next_tick_and_files_everything_once() {
    let rig = rig_in("watch-marker-retry", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    sql(&rig, PLANT_RECOVERED).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    let mut env = rig.svc.inner.env.clone();
    env.recycle_successor_settle_timeout_ms = 100.0;
    let queue = Arc::new(StdMutex::new(CapQueue::new(Arc::new(loom_session::SystemClock), None)));
    let bounded = Recycler::new(
        rig.svc.clone(),
        rig.store.clone(),
        Arc::clone(&rig.svc.inner.start),
        queue,
        &env,
        Lifecycle { draining: CancellationToken::new(), boot_seq: 0, pause: Arc::new(loom_gateway::PauseLatch::new()) },
        durable(&rig),
    );
    let watching = bounded.clone();
    let (watched_old, watched_fresh) = (old.id.clone(), fresh.clone());
    let task = tokio::spawn(async move { watching.watch_halted(&watched_old, &watched_fresh).await });
    until("the degraded alert or the watch's end", || async {
        !events_of(&rig, "recycle_fleet_unresolved", &old.id).await.is_empty() || task.is_finished()
    })
    .await;
    assert!(!task.is_finished(), "the watch does not give up on a hand-back whose marker was refused");
    assert!(get(&rig, &fresh).await.archived_at.is_some(), "the retirement committed before the hand-back's steps");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty(), "the marker is refused");
    assert_eq!(died_nudges(&rig, &old.id).await, 0, "no died nudge for an unfinished hand-back");
    lift_fault(&rig, &old.id).await;
    assert_eq!(task.await.unwrap(), crate::recycle::Watched::Reclaimed, "the next tick finishes the hand-back");
    assert_eq!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.len(), 1, "one marker");
    assert_eq!(died_nudges(&rig, &old.id).await, 1, "one died nudge");
    assert_eq!(
        events_of(&rig, "recycle_fleet_unresolved", &old.id).await,
        [serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": true, "reason": "timeout", "halted": true })],
        "the one degraded alert"
    );
}

#[tokio::test]
async fn a_reattempt_whose_hand_back_marker_cannot_be_filed_answers_the_store_fault() {
    let rig = rig_in("reattempt-marker-fails", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    sql(&rig, PLANT_RECOVERED).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    let refusal = recycler(&rig).reattempt(&old.id, "note").await.expect_err("an unfinished hand-back is no answer");
    assert_eq!(refusal.message, STORE_FAULT);
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    assert_eq!(died_nudges(&rig, &old.id).await, 0, "no died nudge for a hand-back that did not finish");
}

#[tokio::test]
async fn an_already_retired_successor_of_a_dead_predecessor_with_an_unfinished_hand_back_is_reported() {
    let rig = rig_in("reclaim-unfinished-dead-predecessor", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    plant_question(&rig, "qf", &fresh, "2999-01-01T00:00:00.000Z").await;
    sql(&rig, "CREATE TRIGGER judge_questions BEFORE UPDATE OF session_id ON questions BEGIN SELECT RAISE(ABORT, 'planted'); END").await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the successor's death", || async { !alive(&rig, &fresh) }).await;
    let (queue, timings) = settler_parts(&rig);
    let settler = Settler {
        store: &rig.store,
        registry: rig.svc.inner.start.registry(),
        cap_queue: &queue,
        timings,
        lineages: &Default::default(),
        boot_seq: 0,
        nudges: &*rig.nudges,
    };
    assert!(settler.reclaim(&old.id, &fresh).await.is_err(), "the questions step is planted to fail, after the retirement committed");
    assert!(get(&rig, &fresh).await.archived_at.is_some(), "the retirement committed before the hand-back's steps");
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    assert_eq!(settler.reclaim(&old.id, &fresh).await.unwrap(), Reclaimed::PredecessorGone);
    assert_eq!(
        events_of(&rig, "recycle_fleet_unresolved", &old.id).await,
        [serde_json::json!({ "deadSuccessorId": fresh, "oldStillLive": false, "reason": "successor-died" })],
        "nothing will finish the half-done hand-back, so it is reported"
    );
}

#[tokio::test]
async fn a_store_fault_inside_a_recycle_answers_the_store_fault_through_the_tool() {
    let rig = rig_in("recycle-store-fault", &FAST, false).await;
    let halting = recycler(&rig);
    let (_old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    // The guard's first read of the caller's own row cannot decode it: a read fault, whatever the tool path.
    sql(&rig, &format!("UPDATE sessions SET turn_seq = 'not a number' WHERE id = '{fresh}'")).await;
    let refusal = ManagerRecycler::recycle_manager(&recycler(&rig), fresh.clone(), "again".to_owned()).await.expect_err("a refusal");
    assert_eq!(refusal.message, STORE_FAULT, "the cause stays in the daemon log");
    assert!(!refusal.barred);
}

#[tokio::test]
async fn a_reattempt_runs_on_a_tracked_task_that_a_stop_waits_for() {
    let rig = rig_in("reattempt-tracked", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, _fresh) = halted(&rig, &halting).await;
    let before = halting.settles_running();
    let first = halting.hold_lineage(&old.id).await;
    let reattempt = tokio::spawn(ManagerRecycler::reattempt_manager(&halting, old.id.clone(), "note".to_owned()));
    until("the reattempt to queue on the lineage", || async { halting.lineage_actors(&old.id) == 2 }).await;
    assert_eq!(halting.settles_running(), before + 1, "the reattempt is one of the tracked tasks a stop waits for");
    drop(first);
    assert!(reattempt.await.unwrap().is_err(), "the successor has not reached SessionStart");
    until("the tracked task's end", || async { halting.settles_running() == before }).await;
}

#[tokio::test]
async fn a_recycle_runs_on_a_tracked_task_that_a_stop_waits_for() {
    let rig = rig_in("recycle-tracked", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    halting.stop().await;
    rig.backend.fake.handle(0).unwrap().exit(1);
    until("the predecessor's death", || async { !alive(&rig, &old.id) }).await;
    let recycling = recycler(&rig);
    let first = recycling.hold_lineage(&old.id).await;
    let recycle = tokio::spawn(ManagerRecycler::recycle_manager(&recycling, fresh.clone(), "again".to_owned()));
    until("the forward settle to queue on the lineage", || async { recycling.lineage_actors(&old.id) == 2 }).await;
    assert_eq!(recycling.settles_running(), 1, "the recycle is a tracked task");
    drop(first);
    assert!(recycle.await.unwrap().is_err(), "the planted fault still stops the forward settle");
    until("the tracked task's end", || async { recycling.settles_running() == 0 }).await;
}

#[tokio::test]
async fn a_successor_brought_back_while_the_watch_waits_for_the_lineage_is_never_reclaimed() {
    let rig = rig_in("watch-alive-under-the-lock", &FAST, false).await;
    let halting = recycler(&rig);
    let (old, fresh) = halted(&rig, &halting).await;
    let first = halting.hold_lineage(&old.id).await;
    rig.backend.fake.handle(1).unwrap().exit(1);
    until("the watch to queue its reclaim", || async { halting.lineage_actors(&old.id) == 2 }).await;
    let registry = rig.svc.inner.start.registry().clone();
    registry.wait_released(&fresh).await;
    let backend = Arc::new(HeldStart {
        fake: Arc::new(FakeBackend::new()),
        entered: AtomicBool::new(false),
        held: StdMutex::new(true),
        release: std::sync::Condvar::new(),
    });
    let _opens = OpenHeldStart(Arc::clone(&backend));
    let starting = tokio::spawn({
        let (registry, backend, id) = (registry.clone(), Arc::clone(&backend), fresh.clone());
        async move { registry.start(&id, backend, SpawnSpec::new("engine", "."), loom_session::SessionConfig::default()).await }
    });
    until("the start reaching the backend", || async { backend.entered.load(Ordering::SeqCst) }).await;
    drop(first);
    until("the watch to let the lineage go", || async { halting.lineage_actors(&old.id) == 0 }).await;
    assert!(get(&rig, &fresh).await.archived_at.is_none(), "a successor that is alive again is not retired");
    assert!(events_of(&rig, "recycle_fleet_recovered", &old.id).await.is_empty());
    backend.open();
    starting.await.unwrap().expect("the start completes once released");
    halting.stop().await;
}

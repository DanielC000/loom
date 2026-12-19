//! The emergency kill against a worker whose start is in flight (card 2f667dc3): the registry holds what the rows cannot show, and a start that decided
//! before the kill is refused at its claim. A start is parked at its engine-transcript probe (before the row flip and the registry claim) or at its
//! spawn (slot in place, engine not up), a kill fires, and the park is released: every wait is an observable count, never a sleep.

use loom_gateway::{StartFailure, StartKind};
use loom_session::ClaimRefusal;

use super::stop::{until, OpenBackendOnDrop, BOUND};
use super::unpark::{event_rows, manager, park, worker_of};
use super::*;
use crate::nudge::{Dispatch, Nudge, NudgeReceipt, Nudges};
use crate::resume::{resume_fleet_as, resume_fleet_decided, FleetEntry, Pass, RetryPolicy};
use crate::wake::{ParkWakeHost, PlanBlocks, WakeFailure, WakeHost};

/// What the kill route does, in its order: the latch (the global pause and the new kill epoch), then the stop walk. The count the walk answers.
async fn kill_all(rig: &Rig) -> usize {
    rig.pause.kill();
    tokio::time::timeout(BOUND, SessionControl::kill_all_workers(&rig.svc)).await.expect("answered").expect("the rows were read").stopped
}

/// Parks the next resume at its engine-transcript probe; the returned guard opens the probe again when dropped, so a failing test never hangs.
fn hold_probe(rig: &Rig) -> OpenOnDrop {
    rig.answers.hold();
    OpenOnDrop(Arc::clone(&rig.answers))
}

async fn until_probed(rig: &Rig) {
    until("the start is parked at its probe", || rig.answers.entered.load(Ordering::SeqCst) == 1).await;
}

async fn worker_row(rig: &Rig, id: &str) {
    manager(rig).await;
    seed(rig, worker_of(rig, id, "m1", Some("t1"))).await;
}

fn claim_refusal(error: ResumeError) -> loom_session::ClaimRefused {
    match error {
        ResumeError::Claim(refused) => refused,
        other => panic!("expected a refused claim, got {other:?}"),
    }
}

#[tokio::test]
async fn a_start_whose_slot_is_in_place_is_retired_and_stopped_the_moment_it_is_up_even_with_an_archived_row_the_count_leaves_out() {
    let rig = rig("kill-in-flight-archived").await;
    worker_row(&rig, "w1").await;
    rig.backend.hold();
    let _opens = OpenBackendOnDrop(Arc::clone(&rig.backend));
    let resumed = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume("w1", human()).await }
    });
    until("the spawn is in flight", || spawns_entered(&rig) == 1).await;
    rig.store.session_archive("w1".to_owned(), Some("2026-02-02T00:00:00.000Z".to_owned())).await.unwrap();
    assert!(rig.svc.is_live_or_starting("w1"), "the registry holds the start");
    assert!(rig.store.session_workers_all().await.unwrap().is_empty(), "the row walk cannot see an archived row");

    let stopped = kill_all(&rig).await;

    assert_eq!(stopped, 0, "the count stays the rows that said live, as in the reference");
    assert_eq!(event_rows(&rig, "worker_retired").await.len(), 1, "the worker the registry held is retired");
    rig.backend.open();
    resumed.await.unwrap().expect("the start itself succeeded");
    let child = rig.backend.fake.handle(0).expect("the engine came up");
    until("the engine was stopped the moment it was up", || child.killed()).await;
}

#[tokio::test]
async fn a_non_worker_the_registry_holds_survives_the_kill() {
    let rig = rig("kill-in-flight-plain").await;
    seed(&rig, row(&rig, "plain", None)).await;
    rig.svc.resume("plain", human()).await.unwrap();
    let child = rig.backend.fake.handle(0).expect("the session's engine");

    kill_all(&rig).await;

    assert!(rig.svc.is_live_or_starting("plain") && !child.killed(), "kill-all stops workers only");
    assert!(event_rows(&rig, "worker_retired").await.is_empty());
}

#[tokio::test]
async fn an_unattended_resume_that_decided_before_a_kill_is_refused_at_its_claim_even_after_the_pause_is_lifted() {
    let rig = rig("kill-in-flight-unattended").await;
    worker_row(&rig, "w1").await;
    let opens = hold_probe(&rig);
    let resumed = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume("w1", auto()).await }
    });
    until_probed(&rig).await;

    assert_eq!(kill_all(&rig).await, 0, "the row is not live yet and the registry holds nothing: nothing to stop");
    rig.pause.resume("global");
    drop(opens);

    let refused = claim_refusal(resumed.await.unwrap().expect_err("the start is refused"));
    assert_eq!(refused.kind, ClaimRefusal::Killed);
    assert_eq!(rig.backend.fake.spawns(), 0, "no engine was ever started");
    assert_eq!(get(&rig, "w1").await.process_state, "exited", "the row is put back as it was");
}

#[tokio::test]
async fn an_unattended_resume_that_passed_its_own_pause_check_is_held_by_a_pause_latched_before_its_claim() {
    let rig = rig("kill-in-flight-paused").await;
    worker_row(&rig, "w1").await;
    let opens = hold_probe(&rig);
    let resumed = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume("w1", auto()).await }
    });
    until_probed(&rig).await;

    rig.pause.pause("m1");
    drop(opens);

    let refused = claim_refusal(resumed.await.unwrap().expect_err("the start is refused"));
    assert_eq!(refused.kind, ClaimRefusal::Paused);
    assert_eq!(rig.backend.fake.spawns(), 0);
}

#[tokio::test]
async fn a_human_resume_decided_before_the_kill_is_refused_and_one_decided_after_it_starts() {
    let rig = rig("kill-in-flight-human").await;
    worker_row(&rig, "w1").await;
    let opens = hold_probe(&rig);
    let clicked = tokio::spawn({
        let svc = rig.svc.clone();
        async move { SessionControl::resume(&svc, "w1".to_owned()).await }
    });
    until_probed(&rig).await;

    kill_all(&rig).await;
    drop(opens);

    let refused = clicked.await.unwrap().expect_err("the click that came before the kill is refused");
    assert!(matches!(&refused, ResumeFailure::Refusal(text) if text.contains("kill-all")), "{refused:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);

    let again = SessionControl::resume(&rig.svc, "w1".to_owned()).await.expect("a human resume after the kill is legitimate, pause or not");
    assert_eq!(again.process_state, "live");
    assert!(rig.pause.is_globally_paused(), "the pause is still latched");
    assert_eq!(rig.backend.fake.spawns(), 1);
}

#[tokio::test]
async fn a_restore_decided_before_the_kill_is_refused_too() {
    let rig = rig("kill-in-flight-restore").await;
    worker_row(&rig, "w1").await;
    let opens = hold_probe(&rig);
    let restored = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.restore("w1").await }
    });
    until_probed(&rig).await;

    kill_all(&rig).await;
    drop(opens);

    let refused = claim_refusal(restored.await.unwrap().expect_err("refused"));
    assert_eq!(refused.kind, ClaimRefusal::Killed);
    assert_eq!(rig.backend.fake.spawns(), 0);
}

/// The click decides at the call to `SessionControl::restore`, before its future is polled and before the route's own reads of the row; a kill between the
/// two refuses it.
#[tokio::test]
async fn a_restore_clicked_before_the_kill_is_refused_even_when_it_first_runs_after_the_kill() {
    let rig = rig("kill-in-flight-restore-click").await;
    worker_row(&rig, "w1").await;
    let restoring = SessionControl::restore(&rig.svc, "w1".to_owned());

    kill_all(&rig).await;
    rig.pause.resume("global");

    let refused = restoring.await.expect_err("the click that came before the kill is refused");
    assert!(matches!(&refused, ResumeFailure::Refusal(text) if text.contains("kill-all")), "{refused:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);
}

fn entry(id: &str) -> FleetEntry {
    FleetEntry { session_id: id.to_owned(), role: Some(loom_contract::enums::SessionRole::Worker) }
}

fn live() -> tokio_util::sync::CancellationToken {
    tokio_util::sync::CancellationToken::new()
}

#[tokio::test]
async fn a_boot_or_crash_recovery_pass_that_decided_before_a_kill_skips_the_worker_and_never_counts_a_crash() {
    let rig = rig("kill-in-flight-fleet").await;
    worker_row(&rig, "w1").await;
    let decided = rig.svc.kill_epoch();
    kill_all(&rig).await;
    rig.pause.resume("global");

    let report = resume_fleet_decided(Pass::CrashRecovery, &rig.svc, &[entry("w1")], RetryPolicy::default(), &live(), decided).await;

    assert_eq!(report.task_claim_skipped.len(), 1, "{report:?}");
    assert!(report.failed.is_empty() && report.resumed.is_empty(), "{report:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);

    let later = resume_fleet_as(Pass::Restart, &rig.svc, &[entry("w1")], RetryPolicy::default(), &live()).await;
    assert!(
        later.resumed.is_empty(),
        "the kill refused this worker's start, so it is retired and no later automatic pass brings it back: {later:?}"
    );
    assert_eq!(rig.backend.fake.spawns(), 0);
    rig.svc.resume("w1", human()).await.expect("a human resume lifts the retirement");
    assert_eq!(rig.backend.fake.spawns(), 1);
}

/// The boot recovery over the real service: the pass reads the kill epoch once when it begins (`Plan::decided_at`), so a kill-all that fires after that
/// refuses the worker's resume even though the pause is lifted again, while the manager (never stopped by a kill-all) is resumed as ever.
#[tokio::test]
async fn a_boot_recovery_that_began_before_a_kill_resumes_its_manager_and_skips_its_worker() {
    use crate::nudge::RecordOnly;
    use crate::recover::{recover_crash_orphaned, Boot, CrashOrphanedWorker, Plan};
    let rig = rig("kill-in-flight-recovery").await;
    rig.store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO tasks (id, project_id, title, column_key, position, created_at, updated_at)
                 VALUES ('t1', 'p', 't', 'in_progress', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');",
            )?)
        })
        .await
        .unwrap();
    seed(&rig, row(&rig, "m1", Some("manager"))).await;
    seed(&rig, worker_of(&rig, "w1", "m1", Some("t1"))).await;
    let workers = [CrashOrphanedWorker {
        worker_session_id: "w1".to_owned(),
        manager_session_id: "m1".to_owned(),
        reported_state: None,
        awaiting_review: false,
    }];
    let boot =
        Boot { clean_stop: false, had_crash_log: true, booted_at: "2026-01-01T00:00:00.000Z".to_owned(), supervisor_iteration: None };
    let empty = Default::default();
    let decided_at = rig.svc.kill_epoch();
    rig.pause.kill();
    rig.pause.resume("global");
    let plan = Plan {
        workers: &workers,
        solo_managers: &[],
        retired: &empty,
        consolidated: &empty,
        nul: &Default::default(),
        busy_at_crash: &Default::default(),
        boot: &boot,
        now_ms: 0,
        decided_at,
        policy: RetryPolicy::default(),
    };

    let out = recover_crash_orphaned(&rig.svc, &rig.store, &RecordOnly::default(), &plan, &live()).await;

    assert!(
        out.resumed.is_empty() && out.failed.is_empty() && out.interrupted.is_empty(),
        "the worker is skipped, never counted a failure: {out:?}"
    );
    assert!(rig.svc.is_live_or_starting("m1") && !rig.svc.is_live_or_starting("w1"), "the manager came back and the worker did not");
    assert_eq!(rig.backend.fake.spawns(), 1);
}

#[tokio::test]
async fn a_boot_pass_with_no_pause_check_of_its_own_is_held_by_the_pause_at_the_claim() {
    let rig = rig("kill-in-flight-fleet-paused").await;
    worker_row(&rig, "w1").await;
    rig.pause.pause("global");

    let report = resume_fleet_as(Pass::Restart, &rig.svc, &[entry("w1")], RetryPolicy::default(), &live()).await;

    assert_eq!(report.task_claim_skipped.len(), 1, "{report:?}");
    assert!(report.failed.is_empty() && report.resumed.is_empty(), "{report:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);
}

/// The crash recoverer is the one the watcher and the boot recovery decide through. It must hand the pass the REAL epoch and carry the pass's epoch to the
/// claim: a wrapper that read epoch 0 forever, or dropped the epoch it was given, would refuse every start after the first kill, or none decided before one.
#[tokio::test]
async fn the_crash_recoverer_reads_the_real_epoch_and_carries_the_epoch_it_was_given_to_the_claim() {
    use crate::crash_watch::ResumeRecoverer;
    use crate::resume::FleetResumer;
    let rig = rig("kill-in-flight-recoverer").await;
    worker_row(&rig, "w1").await;
    seed(&rig, worker_of(&rig, "w2", "m1", None)).await;
    let recoverer = ResumeRecoverer::new(rig.svc.clone(), rig.pause.clone());
    let before = FleetResumer::kill_epoch(&recoverer);

    kill_all(&rig).await;
    rig.pause.resume("global");

    assert_ne!(FleetResumer::kill_epoch(&recoverer), before, "the recoverer reads the latch's own epoch");
    let refused = recoverer.resume_decided("w1", before).await.expect_err("a pass that decided before the kill is refused");
    assert!(refused.is_killed(), "{refused:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);
    recoverer.resume_decided("w2", FleetResumer::kill_epoch(&recoverer)).await.expect("a pass that decided after the kill starts");
    assert_eq!(rig.backend.fake.spawns(), 1);
}

/// The crash watcher over the real service: its resume decided before a kill and the claim refused it, so the worker is retired. The retirement also closes the
/// worker's open crash episode (an intended stop); without that, every later tick's attempt would be refused as retired, counted, and walked to a false give-up
/// (the abandon event, the banner on the row and the parent's notice) once the pause lifts.
#[tokio::test]
async fn a_crash_recovery_the_kill_refused_closes_its_episode_so_no_later_tick_gives_up() {
    use crate::crash_watch::{CrashWatcher, ResumeRecoverer, StoreWorld, TellOnStake};
    use crate::nudge::RecordOnly;
    let rig = rig("kill-in-flight-episode").await;
    worker_row(&rig, "w1").await;
    let died = loom_store::EventInput {
        manager_session_id: "m1".to_owned(),
        kind: "session_died".to_owned(),
        worker_session_id: Some("w1".to_owned()),
        ..Default::default()
    };
    rig.store.event_append(died).await.unwrap();
    let sink = Arc::new(RecordOnly::default());
    let watcher = Arc::new(CrashWatcher::new(
        Arc::new(StoreWorld::new(rig.store.clone(), rig.env.clone())),
        Arc::new(ResumeRecoverer::new(rig.svc.clone(), rig.pause.clone())),
        Arc::clone(&sink) as Arc<dyn Nudges>,
        Arc::new(TellOnStake),
    ));
    let opens = hold_probe(&rig);
    let first = tokio::spawn({
        let watcher = Arc::clone(&watcher);
        async move { watcher.tick(0, &live()).await }
    });
    until_probed(&rig).await;

    kill_all(&rig).await;
    rig.pause.resume("global");
    drop(opens);
    first.await.unwrap();
    for _ in 0..6 {
        watcher.tick(0, &live()).await;
    }

    assert_eq!(rig.backend.fake.spawns(), 0, "the killed worker is never brought back");
    assert!(event_rows(&rig, "session_recovery_abandoned").await.is_empty(), "no false give-up");
    assert_eq!(get(&rig, "w1").await.last_error, None, "no banner on the row");
    assert!(sink.sent().is_empty(), "no notice to the manager");
    let closed = event_rows(&rig, "session_recovered").await;
    assert_eq!(closed.len(), 1, "the episode was closed once, as an intended stop: {closed:?}");
    assert_eq!(closed[0].detail.as_ref().unwrap()["reason"], "intended-stop");
}

/// A retirement the store refuses leaves the claim refusal unanswered by a halt: the start fails as a store fault, so a wake is dropped, never put back.
#[tokio::test]
async fn a_kill_refused_start_whose_retirement_cannot_be_filed_fails_closed_and_its_wake_is_dropped() {
    let rig = rig("kill-in-flight-retire-fails").await;
    worker_row(&rig, "w1").await;
    let died = loom_store::EventInput {
        manager_session_id: "m1".to_owned(),
        kind: "session_died".to_owned(),
        worker_session_id: Some("w1".to_owned()),
        ..Default::default()
    };
    rig.store.event_append(died).await.unwrap();
    rig.store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO wakes (id, session_id, wake_at, note, created_at, route)
                 VALUES ('wk1', 'w1', '2026-12-03T00:00:00.000Z', 'later', '2026-12-01T00:00:00.000Z', NULL);",
            )?)
        })
        .await
        .unwrap();
    let host = wake_host(&rig);
    let opens = hold_probe(&rig);
    let waking = tokio::spawn(async move { host.resume("w1").await });
    until_probed(&rig).await;
    rig.pause.kill();
    rig.pause.resume("global");
    rig.store
        .call(|conn| {
            Ok(conn.execute_batch(
                "CREATE TRIGGER refuse_retirement BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'worker_retired'
                 BEGIN SELECT RAISE(ABORT, 'retirement refused'); END;",
            )?)
        })
        .await
        .unwrap();
    drop(opens);

    let outcome = waking.await.unwrap().expect_err("the wake is refused");
    assert!(matches!(&outcome, WakeFailure::Dropped(_)), "an unretired killed worker's wake is dropped, not deferred: {outcome:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);
    assert!(retired_ids(&rig).await.is_empty(), "nothing was half-written");
    let wakes = rig.store.call(|conn| Ok(conn.query_row("SELECT COUNT(*) FROM wakes", [], |row| row.get::<_, i64>(0))?)).await.unwrap();
    assert_eq!(wakes, 1, "the retirement is one transaction: the failed write took the wake cancel back with it");
    assert!(event_rows(&rig, "session_recovered").await.is_empty(), "the failed write took the episode close back with it");
}

struct Quiet;

impl Nudges for Quiet {
    fn send(&self, _nudge: Nudge) -> NudgeReceipt {
        NudgeReceipt::known(Dispatch::Dispatched)
    }
}

struct NoPlans;

impl PlanBlocks for NoPlans {
    fn block<'a>(
        &'a self,
        _project: &'a loom_contract::project::Project,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(async { None })
    }
}

/// The wake host the way the daemon makes it, over the rig's own latch: its pause check, its kill epoch and the claim's are the one the kill route sets.
fn wake_host(rig: &Rig) -> ParkWakeHost {
    rig.orchestration.wake_host(rig.store.clone(), &rig.svc, Arc::new(Quiet), Arc::new(NoPlans))
}

#[tokio::test]
async fn a_park_wake_that_passed_its_pause_check_is_deferred_when_a_kill_lands_before_its_claim() {
    let rig = rig("kill-in-flight-park-wake").await;
    worker_row(&rig, "w1").await;
    park(&rig, "w1", "m1", Some("t1"), Some("park-wake")).await;
    let host = Arc::new(wake_host(&rig));
    let opens = hold_probe(&rig);
    let waking = tokio::spawn({
        let host = Arc::clone(&host);
        async move { host.resume("w1").await }
    });
    until_probed(&rig).await;

    // Only the route's latch, not its walk: the walk would retire this parked worker, and a retired worker's wake is dropped by the retirement bar
    // (which is the walk's own safeguard). This is the window between the latch and the walk, which the claim must hold.
    rig.pause.kill();
    rig.pause.resume("global");
    drop(opens);

    let outcome = waking.await.unwrap().expect_err("the wake is held back");
    assert!(matches!(&outcome, WakeFailure::Deferred(text) if text.contains("kill-all")), "a wake waits, it is never dropped: {outcome:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);
    assert_eq!(retired_ids(&rig).await, ["w1"], "the kill refused this start, so its worker is retired");

    let second = host.resume("w1").await.expect_err("the next tick finds the retirement");
    assert!(matches!(&second, WakeFailure::Dropped(text) if text.contains("administratively retired")), "{second:?}");
    assert_eq!(rig.backend.fake.spawns(), 0, "the put-back wake never resumes the worker");
}

#[tokio::test]
async fn a_park_wake_in_flight_when_the_whole_kill_ran_is_dropped_by_the_retirement_the_walk_filed() {
    let rig = rig("kill-in-flight-park-wake-retired").await;
    worker_row(&rig, "w1").await;
    park(&rig, "w1", "m1", Some("t1"), Some("park-wake")).await;
    let host = wake_host(&rig);
    let opens = hold_probe(&rig);
    let waking = tokio::spawn(async move { host.resume("w1").await });
    until_probed(&rig).await;

    kill_all(&rig).await;
    drop(opens);

    let outcome = waking.await.unwrap().expect_err("the wake does not start the worker");
    assert!(matches!(&outcome, WakeFailure::Dropped(text) if text.contains("administratively retired")), "{outcome:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);
}

/// The park wake's claim holds a pause latched after the host's own pause check (the "check, then await the gate lock" window); a plain wake is exempt from
/// the pause (reference parity: wake.ts:203-204 resumes through `sessions.resume`, which reads no pause), and only a kill-all refuses it.
#[tokio::test]
async fn a_park_wake_is_held_by_a_pause_latched_after_its_own_check_and_a_plain_wake_is_not() {
    let rig = rig("kill-in-flight-wake-pause").await;
    worker_row(&rig, "w1").await;
    park(&rig, "w1", "m1", Some("t1"), Some("park-wake")).await;
    let host = wake_host(&rig);
    let opens = hold_probe(&rig);
    let parked = tokio::spawn({
        let host = wake_host(&rig);
        async move { host.resume("w1").await }
    });
    until_probed(&rig).await;
    rig.pause.pause("m1");
    drop(opens);
    let outcome = parked.await.unwrap().expect_err("the pause holds the parked worker's wake");
    assert!(matches!(&outcome, WakeFailure::Deferred(text) if text.contains("orchestration is paused")), "{outcome:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);

    seed(&rig, worker_of(&rig, "w2", "m1", None)).await;
    host.resume("w2").await.expect("a plain wake resumes while orchestration is paused");
    assert_eq!(rig.backend.fake.spawns(), 1);
    assert!(rig.pause.is_paused("m1"), "the pause is still latched");
}

/// The crash watcher's recoverer is the only pause gate on resuming a crashed MANAGER (the claim's halt fact applies to workers only), so its pause is the
/// gateway's latch: a manager's own scope and the global one hold it, and a resume releases it.
#[tokio::test]
async fn the_crash_recoverer_is_held_by_the_latch_the_gateway_pauses() {
    use crate::crash_watch::Recoverer;
    let rig = rig("kill-in-flight-recoverer-pause").await;
    let recoverer = rig.orchestration.recoverer(&rig.svc);
    let crashed = row(&rig, "m1", Some("manager"));
    assert!(!recoverer.paused(&crashed), "nothing is paused yet");
    rig.pause.pause("m1");
    assert!(recoverer.paused(&crashed), "the manager's own pause holds its resume");
    rig.pause.resume("m1");
    assert!(!recoverer.paused(&crashed), "a resume releases it");
    rig.pause.pause(loom_gateway::GLOBAL_SCOPE);
    assert!(recoverer.paused(&crashed), "the global pause holds it too");
    rig.pause.resume(loom_gateway::GLOBAL_SCOPE);
    assert!(!recoverer.paused(&crashed), "and its resume releases it");
}

/// The kill refused this worker's start at its claim, so the worker is retired like one the walk stopped: the wake that is put back finds the retirement on
/// the next tick, with the pause still latched, and never resumes it.
#[tokio::test]
async fn a_wake_of_an_unparked_worker_that_a_kill_refused_is_deferred_once_and_the_next_tick_never_resumes_it() {
    let rig = rig("kill-in-flight-plain-wake").await;
    worker_row(&rig, "w1").await;
    let host = Arc::new(wake_host(&rig));
    let opens = hold_probe(&rig);
    let waking = tokio::spawn({
        let host = Arc::clone(&host);
        async move { host.resume("w1").await }
    });
    until_probed(&rig).await;

    kill_all(&rig).await;
    drop(opens);

    let outcome = waking.await.unwrap().expect_err("the wake is held back");
    assert!(matches!(&outcome, WakeFailure::Deferred(_)), "{outcome:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);
    assert_eq!(retired_ids(&rig).await, ["w1"], "the worker whose start the kill refused is retired");

    let second = host.resume("w1").await.expect_err("the put-back wake is dropped by the retirement, not resumed");
    assert!(matches!(&second, WakeFailure::Dropped(text) if text.contains("administratively retired")), "{second:?}");
    assert!(rig.pause.is_globally_paused(), "the pause is still latched on the second tick");
    assert_eq!(rig.backend.fake.spawns(), 0, "no engine on either tick");
}

async fn retired_ids(rig: &Rig) -> Vec<String> {
    let mut ids: Vec<String> = event_rows(rig, "worker_retired").await.into_iter().filter_map(|event| event.worker_session_id).collect();
    ids.sort();
    ids
}

/// The fresh start (`POST /api/agents/:id/sessions`, a profile that confers the worker role) has no resume's checks to catch a kill: it flips its row live
/// and awaits its recall before it claims. It decided at the call and is awaited only after a kill; the claim refuses it, so no engine ever starts and the
/// row it inserted is retired.
#[tokio::test]
async fn a_fresh_worker_start_that_decided_before_a_kill_is_refused_at_its_claim_and_its_worker_is_retired() {
    let rig = rig("kill-in-flight-fresh").await;
    rig.store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO profiles (id, name, role) VALUES ('rig-worker', 'rig', 'worker');
                 INSERT INTO agents (id, project_id, name, profile_id) VALUES ('bound', 'p', 'bound', 'rig-worker');",
            )?)
        })
        .await
        .unwrap();
    // The click decides at the call: its epoch is read there, before the future is polled. The future is not polled until after the kill (the m24 pattern),
    // so a start that read its epoch inside the future would decide after the kill and start its engine.
    let starting = SessionControl::start(&rig.svc, "bound".to_owned(), StartKind::Auto);

    rig.pause.kill();
    rig.pause.resume("global");

    let refused = starting.await.expect_err("the fresh start is refused at its claim");
    assert!(matches!(&refused, StartFailure::Refused(text) if text.contains("kill-all")), "a refusal is a 409, not a 500: {refused:?}");
    assert_eq!(rig.backend.fake.spawns(), 0, "no engine was ever started");
    let fresh: String =
        rig.store.call(|conn| Ok(conn.query_row("SELECT id FROM sessions WHERE agent_id = 'bound'", [], |row| row.get(0))?)).await.unwrap();
    assert_eq!(get(&rig, &fresh).await.process_state, "exited", "the row it inserted is not left live");
    assert!(retired_ids(&rig).await.contains(&fresh), "the worker the kill refused is retired");
}

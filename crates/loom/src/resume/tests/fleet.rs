//! The fleet resume core (card 0a9c4778): over a scripted resumer for the retry rules, and over the real service, registry and prepare step for what a
//! boot resume starts and what it skips.

use std::collections::VecDeque;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;

use loom_session::{ClaimMode, ClaimRefused};
use tokio_util::sync::CancellationToken;

use super::*;

/// Answers each `resume` from a script and counts the calls and the waits. A wait returns at once, or never when `stuck`.
struct Scripted {
    answers: Mutex<VecDeque<Result<(), ResumeError>>>,
    calls: AtomicUsize,
    waits: AtomicUsize,
    stuck: bool,
    /// Cancelled by the first `resume`, as the daemon's stop does while an attempt is in flight.
    stops_during_attempt: Option<CancellationToken>,
}

impl Scripted {
    fn new(answers: Vec<Result<(), ResumeError>>, stuck: bool) -> Self {
        Self {
            answers: Mutex::new(answers.into()),
            calls: AtomicUsize::new(0),
            waits: AtomicUsize::new(0),
            stuck,
            stops_during_attempt: None,
        }
    }

    fn stopped_by_its_first_attempt(mut self, stop: &CancellationToken) -> Self {
        self.stops_during_attempt = Some(stop.clone());
        self
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl FleetResumer for Scripted {
    fn resume_decided(&self, _: &str, _: crate::wake::KillEpoch) -> ControlFuture<Result<(), ResumeError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if let Some(stop) = &self.stops_during_attempt {
            stop.cancel();
        }
        let answer = self.answers.lock().unwrap().pop_front().expect("a scripted answer");
        Box::pin(async move { answer })
    }

    fn kill_epoch(&self) -> crate::wake::KillEpoch {
        crate::wake::KillEpoch::default()
    }

    fn wait_released(&self, _: &str) -> ControlFuture<()> {
        self.waits.fetch_add(1, Ordering::SeqCst);
        let stuck = self.stuck;
        Box::pin(async move {
            if stuck {
                std::future::pending::<()>().await;
            }
        })
    }
}

fn pending() -> ResumeError {
    ResumeError::Start(StartError::ExitPending("w1".to_owned()))
}

fn worker(id: &str) -> FleetEntry {
    FleetEntry { session_id: id.to_owned(), role: Some(SessionRole::Worker) }
}

fn policy(attempts: u32, seconds: u64) -> RetryPolicy {
    RetryPolicy { attempts, deadline: Duration::from_secs(seconds) }
}

fn live() -> CancellationToken {
    CancellationToken::new()
}

#[tokio::test]
async fn an_exit_pending_refusal_is_retried_after_the_id_is_released_and_then_resumes() {
    let resumer = Scripted::new(vec![Err(pending()), Ok(())], false);
    let report = resume_fleet(&resumer, &[worker("w1")], policy(5, 30), &live()).await;
    assert_eq!(report, FleetReport { resumed: vec!["w1".to_owned()], ..FleetReport::default() });
    assert_eq!((resumer.calls(), resumer.waits.load(Ordering::SeqCst)), (2, 1), "one wait, anchored on the release, between the two tries");
}

#[tokio::test]
async fn the_retry_stops_at_the_attempt_limit_and_the_entry_is_failed() {
    let resumer = Scripted::new(vec![Err(pending()), Err(pending()), Err(pending())], false);
    let report = resume_fleet(&resumer, &[worker("w1")], policy(3, 30), &live()).await;
    assert_eq!(report.failed.iter().map(|f| f.session_id.as_str()).collect::<Vec<_>>(), ["w1"]);
    assert_eq!((resumer.calls(), resumer.waits.load(Ordering::SeqCst)), (3, 2), "three tries, a wait between each pair");
    assert!(report.resumed.is_empty() && report.task_claim_skipped.is_empty());
}

/// The wait for a release that never comes ends at the deadline: the clock is paused, so only the deadline can end it.
#[tokio::test(start_paused = true)]
async fn the_retry_stops_at_the_wall_clock_deadline_when_the_id_is_never_released() {
    let resumer = Scripted::new(vec![Err(pending()), Err(pending())], true);
    let begun = tokio::time::Instant::now();
    let report = resume_fleet(&resumer, &[worker("w1")], policy(5, 10), &live()).await;
    assert_eq!(begun.elapsed(), Duration::from_secs(10));
    assert_eq!(report.failed.len(), 1);
    assert_eq!(resumer.calls(), 1, "no second try after a wait that ran out");
}

#[tokio::test(start_paused = true)]
async fn a_stop_during_the_wait_interrupts_the_entry_and_it_is_not_a_failure() {
    let resumer = Scripted::new(vec![Err(pending())], true);
    let cancel = live();
    let stopper = cancel.clone();
    let stop = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(1)).await;
        stopper.cancel();
    });
    let report = resume_fleet(&resumer, &[worker("w1"), worker("w2")], policy(5, 30), &cancel).await;
    stop.await.unwrap();
    assert_eq!(report.interrupted, ["w1".to_owned(), "w2".to_owned()], "the entry waiting, then the one never attempted");
    assert_eq!(resumer.calls(), 1, "the second entry was never tried");
    assert!(report.failed.is_empty(), "{report:?}");
}

/// The release is ready at once, so only the stop can keep a new attempt from starting: with the stop already requested the entry is interrupted
/// after exactly one call, whichever branch of a race a `select!` would have taken.
#[tokio::test]
async fn a_stop_that_lands_during_an_attempt_starts_no_new_one_even_when_the_release_is_ready() {
    for _ in 0..50 {
        let stop = live();
        let resumer = Scripted::new(vec![Err(pending()), Ok(())], false).stopped_by_its_first_attempt(&stop);
        let report = resume_fleet(&resumer, &[worker("w1"), worker("w2")], policy(5, 30), &stop).await;
        assert_eq!(report.interrupted, ["w1".to_owned(), "w2".to_owned()], "{report:?}");
        assert_eq!((resumer.calls(), resumer.waits.load(Ordering::SeqCst)), (1, 0), "no wait, no second attempt");
        assert!(report.resumed.is_empty() && report.failed.is_empty());
    }
}

/// An attempt in flight when the stop closes the registry fails with `Closed`: the stop's own doing, so interrupted, never failed.
#[tokio::test]
async fn an_attempt_refused_as_closed_after_a_stop_is_interrupted_and_before_a_stop_is_a_failure() {
    let stop = live();
    let closed = || ResumeError::Start(StartError::Closed);
    let resumer = Scripted::new(vec![Err(closed())], false).stopped_by_its_first_attempt(&stop);
    let report = resume_fleet(&resumer, &[worker("w1")], policy(5, 30), &stop).await;
    assert_eq!(report.interrupted, ["w1".to_owned()]);
    assert!(report.failed.is_empty(), "{report:?}");
    let resumer = Scripted::new(vec![Err(closed())], false);
    let report = resume_fleet(&resumer, &[worker("w1")], policy(5, 30), &live()).await;
    assert_eq!(report.failed.len(), 1, "a Closed with no stop requested is an ordinary failure: {report:?}");
}

#[tokio::test]
async fn a_stop_before_an_entry_leaves_it_and_the_rest_unattempted() {
    let resumer = Scripted::new(vec![Ok(())], false);
    let cancel = live();
    cancel.cancel();
    let report = resume_fleet(&resumer, &[worker("w1"), worker("w2")], policy(5, 30), &cancel).await;
    assert_eq!(report.interrupted, ["w1".to_owned(), "w2".to_owned()]);
    assert_eq!(resumer.calls(), 0);
}

#[tokio::test]
async fn a_live_duplicate_and_an_ordinary_refusal_are_failures_tried_once() {
    for refused in [ResumeError::Start(StartError::Duplicate("w1".to_owned())), ResumeError::NoEngineId, ResumeError::TranscriptMissing] {
        let resumer = Scripted::new(vec![Err(refused)], false);
        let report = resume_fleet(&resumer, &[worker("w1")], policy(5, 30), &live()).await;
        assert_eq!(report.failed.len(), 1, "{report:?}");
        assert_eq!((resumer.calls(), resumer.waits.load(Ordering::SeqCst)), (1, 0));
    }
}

/// O26: the recycle's and the spawn's "already has a spawn or recycle in flight" refusals are transient in the shared classifier a retry reads
/// (`StartError::is_transient`); a held-by-another-worker claim is not. The boot resume itself never retries a refused claim: it skips a worker.
#[test]
fn a_spawn_or_recycle_in_flight_refusal_is_transient_and_a_live_holder_is_not() {
    for mode in [ClaimMode::Recycle, ClaimMode::Spawn, ClaimMode::Resume] {
        let in_flight = StartError::Refused(ClaimRefused::spawn_in_flight(mode, Some("t1".to_owned())));
        assert!(in_flight.is_transient(), "{mode:?}");
    }
    let recycle = ClaimRefused::spawn_in_flight(ClaimMode::Recycle, Some("t1".to_owned())).message();
    assert_eq!(recycle, "worker_recycle: taskId 't1' already has a spawn or recycle in flight; retry once it settles");
    let holder = StartError::Refused(ClaimRefused::live_worker(ClaimMode::Resume, Some("t1".to_owned()), "w9".to_owned()));
    assert!(!holder.is_transient());
    assert!(pending().is_transient());
    assert!(!ResumeError::Start(StartError::Duplicate("w1".to_owned())).is_transient());
    assert!(
        !ResumeError::Claim(ClaimRefused::spawn_in_flight(ClaimMode::Resume, None)).is_transient(),
        "a boot pass skips a refused claim, it does not retry it"
    );
}

fn held_by_a_live_worker() -> ResumeError {
    ResumeError::Claim(ClaimRefused::live_worker(ClaimMode::Resume, Some("t1".to_owned()), "w9".to_owned()))
}

#[tokio::test]
async fn a_codex_row_is_refused_by_name_never_retried_and_never_listed_as_a_plain_failure() {
    let codex = ResumeError::Resolve(crate::spawn::resolve::ResolveError::CodexNotSupported);
    let resumer = Scripted::new(vec![Err(codex), Ok(())], false);
    let report = resume_fleet(&resumer, &[worker("w1"), worker("w2")], policy(5, 30), &live()).await;
    assert_eq!(report.refused.iter().map(|r| r.session_id.as_str()).collect::<Vec<_>>(), ["w1"]);
    assert_eq!(report.refused[0].reason, "the resolved harness is codex, which this daemon cannot start yet");
    assert_eq!(report.resumed, ["w2".to_owned()]);
    assert!(report.failed.is_empty() && report.task_claim_skipped.is_empty() && report.interrupted.is_empty(), "{report:?}");
    assert_eq!((resumer.calls(), resumer.waits.load(Ordering::SeqCst)), (2, 0), "a refusal is not transient: no wait, no second try");
}

#[tokio::test]
async fn a_worker_refused_by_the_task_claim_is_skipped_never_failed_and_any_other_role_is_a_failure() {
    let resumer = Scripted::new(vec![Err(held_by_a_live_worker()), Err(held_by_a_live_worker()), Err(ResumeError::NoEngineId)], false);
    let manager = FleetEntry { session_id: "m1".to_owned(), role: Some(SessionRole::Manager) };
    let report = resume_fleet(&resumer, &[worker("w1"), manager, worker("w2")], policy(5, 30), &live()).await;
    let reason = "cannot resume this worker: its task already has a live worker (w9); stop or recycle it before resuming";
    assert_eq!(report.task_claim_skipped, [Skipped { session_id: "w1".to_owned(), reason: reason.to_owned() }]);
    assert_eq!(
        report.failed.iter().map(|f| f.session_id.as_str()).collect::<Vec<_>>(),
        ["m1", "w2"],
        "a non-worker refusal and an ordinary one fail"
    );
    assert!(report.resumed.is_empty() && report.interrupted.is_empty());
}

#[tokio::test]
async fn the_boot_resume_starts_through_the_registry_so_the_task_claim_refuses_a_second_worker_of_the_task() {
    let rig = rig("fleet-claim").await;
    for id in ["w1", "w2"] {
        let mut worker_row = row(&rig, id, Some("worker"));
        worker_row.task_id = Some("t1".to_owned());
        seed(&rig, worker_row).await;
    }
    let report = resume_fleet(&rig.svc, &[worker("w1"), worker("w2")], RetryPolicy::default(), &live()).await;
    assert_eq!(report.resumed, ["w1".to_owned()], "{report:?}");
    assert_eq!(report.task_claim_skipped.iter().map(|s| s.session_id.as_str()).collect::<Vec<_>>(), ["w2"]);
    assert!(report.failed.is_empty(), "a skip is never a failure: {report:?}");
    assert!(loom_session::is_task_claim_skip(true, &report.task_claim_skipped[0].reason));
    assert!(rig.svc.inner.start.registry().get("w1").is_some(), "the registry holds the resumed session");
    assert_eq!(rig.backend.fake.spawns(), 1, "the refused worker spawned nothing");
    let kept = get(&rig, "w2").await;
    assert_eq!((kept.process_state.as_str(), kept.last_error), ("exited", None), "a skipped row is untouched");
}

/// Ruling A (card 579bb935): a resume ends at the spawn and never waits on the engine's SessionStart hook. The fake backend never delivers one, so a
/// pass that waited on a hook would hit the bound; it returns, with both sessions in the registry, in order.
#[tokio::test]
async fn a_crash_recovery_over_the_real_service_resumes_manager_then_worker_and_never_waits_on_a_hook() {
    use crate::nudge::RecordOnly;
    use crate::recover::{recover_crash_orphaned, Boot, CrashOrphanedWorker, Plan};
    let rig = rig("crash-exec").await;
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
    let mut worker_row = row(&rig, "w1", Some("worker"));
    (worker_row.parent_session_id, worker_row.task_id) = (Some("m1".to_owned()), Some("t1".to_owned()));
    seed(&rig, worker_row).await;
    let workers = [CrashOrphanedWorker {
        worker_session_id: "w1".to_owned(),
        manager_session_id: "m1".to_owned(),
        reported_state: None,
        awaiting_review: false,
    }];
    let boot =
        Boot { clean_stop: false, had_crash_log: true, booted_at: "2026-01-01T00:00:00.000Z".to_owned(), supervisor_iteration: None };
    let empty = Default::default();
    let plan = Plan {
        workers: &workers,
        solo_managers: &[],
        retired: &empty,
        consolidated: &empty,
        nul: &Default::default(),
        busy_at_crash: &Default::default(),
        boot: &boot,
        now_ms: 0,
        decided_at: rig.svc.kill_epoch(),
        policy: RetryPolicy::default(),
    };
    let sink = RecordOnly::default();
    let cancel = live();
    let pass = recover_crash_orphaned(&rig.svc, &rig.store, &sink, &plan, &cancel);
    let out = tokio::time::timeout(Duration::from_secs(60), pass).await.expect("a pass that waited on a hook never returns");
    assert_eq!(out.resumed, ["w1".to_owned()], "{out:?}");
    assert!(out.failed.is_empty() && out.managers_failed.is_empty() && out.interrupted.is_empty(), "{out:?}");
    assert!(rig.svc.inner.start.registry().get("m1").is_some() && rig.svc.inner.start.registry().get("w1").is_some());
    assert_eq!(rig.backend.fake.spawns(), 2);
    let roles: Vec<_> = sink.sent().into_iter().map(|i| (i.session_id, i.role)).collect();
    assert_eq!(roles, [("w1".to_owned(), Some("worker".to_owned())), ("m1".to_owned(), Some("manager".to_owned()))]);
}

#[tokio::test]
async fn an_entry_that_cannot_be_resumed_is_failed_and_the_pass_goes_on_to_the_next() {
    let rig = rig("fleet-failed").await;
    let mut no_engine = row(&rig, "w1", Some("worker"));
    no_engine.engine_session_id = None;
    seed(&rig, no_engine).await;
    seed(&rig, row(&rig, "w2", Some("worker"))).await;
    let report = resume_fleet(&rig.svc, &[worker("w1"), worker("w2"), worker("absent")], RetryPolicy::default(), &live()).await;
    assert_eq!(report.resumed, ["w2".to_owned()]);
    assert_eq!(report.failed.iter().map(|f| f.session_id.as_str()).collect::<Vec<_>>(), ["w1", "absent"]);
    assert_eq!(report.failed[0].reason, "session has no engine id to resume");
    assert_eq!(get(&rig, "w2").await.process_state, "live");
}

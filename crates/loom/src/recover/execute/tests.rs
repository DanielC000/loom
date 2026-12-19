//! The crash-recovery executor over a scripted resumer, a fake store and the record-only sink: what is resumed in what order, what is filed, what is
//! said, and what a stop leaves alone.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use loom_session::{ClaimMode, ClaimRefused};
use loom_store::millis_from_iso;

use super::*;
use crate::nudge::RecordOnly;
use crate::spawn::resolve::ResolveError;

/// What the old kinds said: a nudge to a worker, and one to anything else the pass resumed (a manager or a platform lead).
fn is_worker(nudge: &Nudge) -> bool {
    nudge.role.as_deref() == Some("worker")
}

fn is_manager(nudge: &Nudge) -> bool {
    !is_worker(nudge)
}

type Hook = Box<dyn Fn(&str) + Send + Sync>;

/// Answers each `resume` from a per-id script (success when none is left), records the call order, and runs a hook on every call.
#[derive(Default)]
struct Script {
    answers: Mutex<HashMap<String, VecDeque<Result<(), crate::resume::ResumeError>>>>,
    calls: Mutex<Vec<String>>,
    hook: Mutex<Option<Hook>>,
    /// Ids whose resume panics inside its future.
    panics: Mutex<HashSet<String>>,
}

impl Script {
    fn panicking(self, id: &str) -> Self {
        self.panics.lock().unwrap().insert(id.to_owned());
        self
    }

    fn answer(self, id: &str, error: crate::resume::ResumeError) -> Self {
        self.answers.lock().unwrap().entry(id.to_owned()).or_default().push_back(Err(error));
        self
    }

    fn hooked(self, hook: impl Fn(&str) + Send + Sync + 'static) -> Self {
        *self.hook.lock().unwrap() = Some(Box::new(hook));
        self
    }

    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

impl FleetResumer for Script {
    fn resume_decided(&self, id: &str, _: crate::wake::KillEpoch) -> ControlFuture<Result<(), crate::resume::ResumeError>> {
        self.calls.lock().unwrap().push(id.to_owned());
        if let Some(hook) = self.hook.lock().unwrap().as_ref() {
            hook(id);
        }
        let answer = self.answers.lock().unwrap().get_mut(id).and_then(VecDeque::pop_front).unwrap_or(Ok(()));
        let panics = self.panics.lock().unwrap().contains(id);
        Box::pin(async move {
            assert!(!panics, "the scripted resume panicked");
            answer
        })
    }

    fn kill_epoch(&self) -> crate::wake::KillEpoch {
        crate::wake::KillEpoch::default()
    }

    fn wait_released(&self, _: &str) -> ControlFuture<()> {
        Box::pin(async {})
    }
}

#[derive(Default)]
struct World {
    rows: Mutex<HashMap<String, SessionFacts>>,
    events: Mutex<Vec<EventInput>>,
    fail_kind: Mutex<Option<String>>,
    /// Worker id to the reason it must not be resumed now: what a fresh read would find once the world moved after `prepare`.
    bars: Arc<Mutex<HashMap<String, String>>>,
}

impl World {
    fn barred(self, id: &str, reason: &str) -> Self {
        self.bars.lock().unwrap().insert(id.to_owned(), reason.to_owned());
        self
    }

    fn row(self, id: &str, task: Option<&str>, role: Option<&str>, until: Option<&str>) -> Self {
        let facts =
            SessionFacts { task_id: task.map(str::to_owned), role: role.map(str::to_owned), rate_limited_until: until.map(str::to_owned) };
        self.rows.lock().unwrap().insert(id.to_owned(), facts);
        self
    }

    fn failing_appends_of(self, kind: &str) -> Self {
        *self.fail_kind.lock().unwrap() = Some(kind.to_owned());
        self
    }

    fn events_of(&self, kind: &str) -> Vec<EventInput> {
        self.events.lock().unwrap().iter().filter(|e| e.kind == kind).cloned().collect()
    }
}

impl RecoveryStore for World {
    fn facts(&self, id: &str) -> ControlFuture<SessionFacts> {
        let facts = self.rows.lock().unwrap().get(id).cloned().unwrap_or_default();
        Box::pin(async move { facts })
    }

    fn append(&self, event: EventInput) -> ControlFuture<Result<(), String>> {
        let refused = self.fail_kind.lock().unwrap().as_deref() == Some(event.kind.as_str());
        if !refused {
            self.events.lock().unwrap().push(event);
        }
        Box::pin(async move {
            if refused {
                Err("the append failed".to_owned())
            } else {
                Ok(())
            }
        })
    }

    fn worker_bar(&self, worker_id: &str, _: &str) -> ControlFuture<Option<String>> {
        let bar = self.bars.lock().unwrap().get(worker_id).cloned();
        Box::pin(async move { bar })
    }
}

const NOW: &str = "2026-06-01T00:00:00.000Z";
const LATER: &str = "2026-06-02T00:00:00.000Z";
const EARLIER: &str = "2026-05-31T00:00:00.000Z";

fn boot(clean_stop: bool) -> Boot {
    Boot { clean_stop, had_crash_log: true, booted_at: "2026-01-01T00:00:00.000Z".to_owned(), supervisor_iteration: None }
}

fn cw(worker: &str, manager: &str, state: Option<ReportedState>, awaiting: bool) -> CrashOrphanedWorker {
    CrashOrphanedWorker {
        worker_session_id: worker.to_owned(),
        manager_session_id: manager.to_owned(),
        reported_state: state,
        awaiting_review: awaiting,
    }
}

#[derive(Default)]
struct Case {
    workers: Vec<CrashOrphanedWorker>,
    solo: Vec<String>,
    retired: HashSet<String>,
    consolidated: HashSet<String>,
    nul: HashMap<String, NulScan>,
    busy: HashMap<String, bool>,
    clean_stop: bool,
}

impl Case {
    fn workers(mut self, workers: Vec<CrashOrphanedWorker>) -> Self {
        self.workers = workers;
        self
    }

    fn solo(mut self, ids: &[&str]) -> Self {
        self.solo = ids.iter().map(|id| (*id).to_owned()).collect();
        self
    }

    async fn run(&self, script: &Script, world: &World, cancel: &CancellationToken) -> (Recovered, RecordOnly) {
        let boot = boot(self.clean_stop);
        let plan = Plan {
            workers: &self.workers,
            solo_managers: &self.solo,
            retired: &self.retired,
            consolidated: &self.consolidated,
            nul: &self.nul,
            busy_at_crash: &self.busy,
            boot: &boot,
            now_ms: millis_from_iso(NOW).unwrap(),
            decided_at: Default::default(),
            policy: RetryPolicy::default(),
        };
        let sink = RecordOnly::default();
        let out = recover_crash_orphaned(script, world, &sink, &plan, cancel).await;
        (out, sink)
    }
}

fn ids(list: &[&str]) -> Vec<String> {
    list.iter().map(|id| (*id).to_owned()).collect()
}

fn held() -> crate::resume::ResumeError {
    crate::resume::ResumeError::Claim(ClaimRefused::live_worker(ClaimMode::Resume, Some("t1".to_owned()), "w9".to_owned()))
}

fn spawn_failure() -> crate::resume::ResumeError {
    crate::resume::ResumeError::Store(loom_store::StoreError::ThreadGone)
}

fn live() -> CancellationToken {
    CancellationToken::new()
}

#[tokio::test]
async fn a_manager_is_resumed_before_each_of_its_workers_and_each_manager_in_turn() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "m2", None, false), cw("w3", "m1", None, false)]);
    let (script, world) = (Script::default(), World::default());
    let (out, _) = case.run(&script, &world, &live()).await;
    assert_eq!(script.calls(), ["m1", "w1", "w3", "m2", "w2"]);
    assert_eq!(out.resumed, ids(&["w1", "w3", "w2"]));
    assert!(out.failed.is_empty() && out.managers_failed.is_empty() && out.interrupted.is_empty(), "{out:?}");
}

#[tokio::test]
async fn a_failed_manager_leaves_its_workers_unattempted_and_files_the_event_with_the_workers_array() {
    let case = Case::default().workers(vec![cw("w1", "m1", Some(ReportedState::Blocked), true), cw("w2", "m1", None, false)]);
    let script = Script::default().answer("m1", crate::resume::ResumeError::NoEngineId);
    let world = World::default().row("w1", Some("t1"), None, None).row("w2", None, None, None);
    let (out, sink) = case.run(&script, &world, &live()).await;
    assert_eq!(script.calls(), ["m1"], "the workers of a failed manager are never attempted");
    assert_eq!((out.failed.clone(), out.managers_failed.clone()), (ids(&["w1", "w2"]), ids(&["m1"])));
    let filed = world.events_of("manager_crash_resume_failed");
    assert_eq!(filed.len(), 1);
    assert_eq!(filed[0].manager_session_id, "m1");
    assert_eq!(
        filed[0].detail,
        json!({
            "workerCount": 2, "reason": "session has no engine id to resume",
            "workers": [
                {"workerSessionId": "w1", "taskId": "t1", "reportedState": "blocked", "awaitingReview": true},
                {"workerSessionId": "w2", "taskId": null, "reportedState": null, "awaitingReview": false},
            ],
        })
    );
    assert!(sink.sent().is_empty(), "a manager that did not come back is sent nothing");
}

#[tokio::test]
async fn a_failing_event_append_never_stops_the_later_managers() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "m2", None, false)]);
    let script = Script::default().answer("m1", crate::resume::ResumeError::NoEngineId);
    let world = World::default().failing_appends_of("manager_crash_resume_failed");
    let (out, _) = case.run(&script, &world, &live()).await;
    assert_eq!(script.calls(), ["m1", "m2", "w2"]);
    assert_eq!(out.resumed, ids(&["w2"]));
    assert!(world.events_of("manager_crash_resume_failed").is_empty());
}

#[tokio::test]
async fn an_error_text_outside_the_allowlist_never_reaches_a_durable_event() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false)]);
    let script = Script::default().answer("m1", spawn_failure());
    let world = World::default();
    let (_, _) = case.run(&script, &world, &live()).await;
    let filed = world.events_of("manager_crash_resume_failed");
    assert_eq!(filed[0].detail["reason"], json!("unexpected error during resume"));
}

#[tokio::test]
async fn a_worker_refused_by_the_task_claim_is_counted_nowhere_and_a_real_failure_is_named() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "m1", None, false), cw("w3", "m1", None, false)]);
    let script = Script::default().answer("w1", held()).answer("w2", crate::resume::ResumeError::CwdMissing);
    let world = World::default().row("w2", Some("t2"), None, None);
    let (out, sink) = case.run(&script, &world, &live()).await;
    assert_eq!((out.resumed.clone(), out.failed.clone()), (ids(&["w3"]), ids(&["w2"])));
    let summary = sink.sent().into_iter().find(is_manager).unwrap().text;
    assert!(summary.contains("1 of your 3 in-flight worker(s) were recovered"), "{summary}");
    assert!(summary.contains("1 could not be resumed (check worker_list / logs)"), "{summary}");
}

#[tokio::test]
async fn a_parked_manager_is_read_before_its_resume_gets_no_summary_and_has_its_failed_workers_filed() {
    let case = Case::default().workers(vec![cw("w1", "m1", Some(ReportedState::Done), true), cw("w2", "m1", None, false)]);
    let script = Script::default().answer("w1", crate::resume::ResumeError::TranscriptMissing);
    let world = World::default().row("m1", None, Some("manager"), Some(LATER)).row("w1", Some("t1"), None, None);
    let (out, sink) = case.run(&script, &world, &live()).await;
    assert_eq!(out.resumed, ids(&["w2"]));
    assert!(sink.sent().iter().all(is_worker), "no summary to a parked manager");
    let filed = world.events_of("parked_manager_workers_unresumed");
    assert_eq!(filed.len(), 1);
    assert_eq!(
        filed[0].detail,
        json!({"workerCount": 1, "workers": [{
            "workerSessionId": "w1", "taskId": "t1", "reportedState": "done", "awaitingReview": true,
            "reason": "session is no longer resumable (engine transcript missing)",
        }]})
    );
}

#[tokio::test]
async fn the_park_is_read_before_the_resume_so_a_resume_that_clears_it_does_not_unpark_the_manager() {
    let world = std::sync::Arc::new(World::default().row("m1", None, Some("manager"), Some(LATER)));
    let clears = std::sync::Arc::clone(&world);
    let script = Script::default().hooked(move |id| {
        if id == "m1" {
            clears.rows.lock().unwrap().insert("m1".to_owned(), SessionFacts::default());
        }
    });
    let case = Case::default().workers(vec![cw("w1", "m1", None, false)]);
    let (_, sink) = case.run(&script, &world, &live()).await;
    assert!(sink.sent().iter().all(is_worker), "the hold read before the resume still holds");
}

#[tokio::test]
async fn a_lapsed_or_unreadable_hold_is_not_a_park() {
    let world = World::default().row("m1", None, Some("manager"), Some(EARLIER)).row("m2", None, Some("manager"), Some("not a time"));
    let case = Case::default().solo(&["m1", "m2"]);
    let (_, sink) = case.run(&Script::default(), &world, &live()).await;
    assert_eq!(sink.sent().iter().map(|i| i.session_id.as_str()).collect::<Vec<_>>(), ["m1", "m2"]);
}

#[tokio::test]
async fn a_parked_worker_is_resumed_and_listed_but_never_nudged() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "m1", None, false)]);
    let world = World::default().row("w1", None, None, Some(LATER));
    let (out, sink) = case.run(&Script::default(), &world, &live()).await;
    assert_eq!((out.resumed.clone(), out.skipped_parked.clone()), (ids(&["w1", "w2"]), ids(&["w1"])));
    let nudged: Vec<_> = sink.sent().into_iter().filter(is_worker).map(|i| i.session_id).collect();
    assert_eq!(nudged, ["w2"]);
}

#[tokio::test]
async fn a_solo_manager_gets_its_own_attempt_and_a_platform_one_its_own_wording() {
    let world = World::default().row("m1", None, Some("manager"), None).row("p1", None, Some("platform"), None);
    let case = Case::default().solo(&["m1", "p1"]);
    let (out, sink) = case.run(&Script::default(), &world, &live()).await;
    assert!(out.resumed.is_empty() && out.failed.is_empty());
    let texts: Vec<_> = sink.sent().into_iter().map(|i| i.text).collect();
    assert!(texts[0].contains("you — re-check your state and continue orchestrating."), "{}", texts[0]);
    assert!(texts[1].contains("you — re-orient from your home board and your living resume doc"), "{}", texts[1]);
}

#[tokio::test]
async fn a_retired_manager_is_never_resumed_and_a_consolidated_one_is_not_attempted_though_its_worker_failed() {
    let mut case = Case::default()
        .workers(vec![cw("w1", "mr", None, false), cw("w2", "mc", None, false), cw("w3", "mc", None, false)])
        .solo(&["sr", "sc", "mr"]);
    case.retired = ["mr", "sr"].iter().map(|s| (*s).to_owned()).collect();
    case.consolidated = ["mc", "sc"].iter().map(|s| (*s).to_owned()).collect();
    let (script, world) = (Script::default(), World::default());
    let (out, sink) = case.run(&script, &world, &live()).await;
    assert!(script.calls().is_empty(), "{:?}", script.calls());
    assert_eq!(out.retired_skipped, ids(&["mr", "sr"]), "a retired manager's worker is dropped, and a solo id is listed once");
    assert_eq!(out.consolidated_skipped, ids(&["mc", "sc"]));
    assert_eq!(out.failed, ids(&["w2", "w3"]), "a consolidated manager's workers are real, so they are failures");
    assert!(world.events.lock().unwrap().is_empty() && sink.sent().is_empty(), "no page and no nudge for a known-unresumable manager");
}

#[tokio::test]
async fn a_done_report_awaiting_review_gets_no_continue_nudge_and_a_blocked_one_gets_its_own() {
    let case = Case::default().workers(vec![
        cw("wd", "m1", Some(ReportedState::Done), true),
        cw("wb", "m1", Some(ReportedState::Blocked), true),
        cw("wc", "m1", Some(ReportedState::Done), false),
    ]);
    let world = World::default().row("m1", None, Some("manager"), None);
    let (_, sink) = case.run(&Script::default(), &world, &live()).await;
    let intents = sink.sent();
    let by = |id: &str| intents.iter().find(|i| i.session_id == id).map(|i| i.text.clone());
    assert_eq!(by("wd"), None, "a done report awaits its manager");
    assert!(by("wb").unwrap().contains("Your last report to your manager was worker_report(blocked)"));
    assert!(by("wc").unwrap().contains("continue your assigned task from where you left off"), "a consumed report reads as still working");
    let summary = by("m1").unwrap();
    assert!(summary.contains("1 of those already reported done and are awaiting your review/merge"), "{summary}");
    assert!(summary.contains("1 of those reported BLOCKED and are waiting on an answer from you"), "{summary}");
}

#[tokio::test]
async fn a_codex_row_is_refused_by_name_and_still_counted_as_not_resumed() {
    let codex = || crate::resume::ResumeError::Resolve(ResolveError::CodexNotSupported);
    let case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "m2", None, false)]);
    let script = Script::default().answer("w1", codex()).answer("m2", codex());
    let world = World::default();
    let (out, _) = case.run(&script, &world, &live()).await;
    assert_eq!(out.refused, ids(&["w1", "m2"]));
    assert_eq!((out.failed.clone(), out.managers_failed.clone()), (ids(&["w1", "w2"]), ids(&["m2"])));
    let filed = world.events_of("manager_crash_resume_failed");
    assert_eq!(filed[0].detail["reason"], json!("the resolved harness is codex, which this daemon cannot start yet"));
}

fn flagged() -> NulScan {
    NulScan { count: 2, tracked_count: 1, untracked_count: 1, paths: ids(&["a.rs"]), untracked_paths: ids(&["b.rs"]) }
}

#[tokio::test]
async fn nul_findings_are_filed_for_every_candidate_even_one_under_a_skipped_manager_and_named_in_the_nudge() {
    let mut case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "mr", None, false)]);
    case.retired = ["mr".to_owned()].into_iter().collect();
    case.nul = [("w1".to_owned(), flagged()), ("w2".to_owned(), flagged())].into_iter().collect();
    let world = World::default().row("w1", Some("t1"), None, None);
    let (_, sink) = case.run(&Script::default(), &world, &live()).await;
    let filed = world.events_of("crash_recovery_nul_filled");
    assert_eq!(filed.iter().filter_map(|e| e.worker_session_id.as_deref()).collect::<Vec<_>>(), ["w1", "w2"]);
    assert_eq!(filed[0].manager_session_id, "m1");
    assert_eq!(filed[0].task_id.as_deref(), Some("t1"));
    assert_eq!(filed[0].detail, json!({"count": 2, "trackedCount": 1, "untrackedCount": 1, "paths": ["a.rs"], "untrackedPaths": ["b.rs"]}));
    let worker = sink.sent().into_iter().find(|i| i.session_id == "w1").unwrap().text;
    assert!(
        worker.contains("1 modified file looks NUL-filled after the crash: a.rs; restore from HEAD and re-apply; 1 untracked file looks"),
        "{worker}"
    );
    let summary = sink.sent().into_iter().find(is_manager).unwrap().text;
    assert!(summary.contains("NUL-filled worktree files after the crash (worker w1:"), "{summary}");
}

#[tokio::test]
async fn a_clean_stop_neither_files_nor_names_a_nul_finding() {
    let mut case = Case::default().workers(vec![cw("w1", "m1", None, false)]);
    case.clean_stop = true;
    case.nul = [("w1".to_owned(), flagged())].into_iter().collect();
    let world = World::default();
    let (_, sink) = case.run(&Script::default(), &world, &live()).await;
    assert!(world.events.lock().unwrap().is_empty());
    assert!(sink.sent().iter().all(|i| !i.text.contains("NUL-filled")));
}

#[tokio::test]
async fn a_failing_nul_append_is_logged_and_the_recovery_goes_on() {
    let mut case = Case::default().workers(vec![cw("w1", "m1", None, false)]);
    case.nul = [("w1".to_owned(), flagged())].into_iter().collect();
    let world = World::default().failing_appends_of("crash_recovery_nul_filled");
    let (out, _) = case.run(&Script::default(), &world, &live()).await;
    assert_eq!(out.resumed, ids(&["w1"]));
}

#[tokio::test]
async fn a_stop_before_the_pass_attempts_nothing_and_a_stop_in_an_attempt_fails_nothing() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "m2", None, false)]);
    let before = live();
    before.cancel();
    let (script, world) = (Script::default(), World::default());
    let (out, _) = case.run(&script, &world, &before).await;
    assert!(script.calls().is_empty());
    assert_eq!(out.interrupted, ids(&["m1", "w1", "m2", "w2"]));

    let during = live();
    let stopper = during.clone();
    let script = Script::default().answer("m1", crate::resume::ResumeError::NoEngineId).hooked(move |_| stopper.cancel());
    let (out, sink) = case.run(&script, &world, &during).await;
    assert_eq!(script.calls(), ["m1"], "no attempt starts after the stop");
    assert!(out.failed.is_empty() && out.managers_failed.is_empty(), "a stop is not a failure: {out:?}");
    assert_eq!(out.interrupted, ids(&["m1", "w1", "m2", "w2"]));
    assert!(world.events.lock().unwrap().is_empty() && sink.sent().is_empty());
}

#[tokio::test]
async fn a_stop_between_workers_leaves_the_rest_interrupted_and_the_manager_unannounced() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "m1", None, false), cw("w3", "m2", None, false)]);
    let stop = live();
    let stopper = stop.clone();
    let script = Script::default().answer("w2", crate::resume::ResumeError::NoEngineId).hooked(move |id| {
        if id == "w2" {
            stopper.cancel();
        }
    });
    let (out, sink) = case.run(&script, &World::default(), &stop).await;
    assert_eq!(out.resumed, ids(&["w1"]));
    assert!(out.failed.is_empty(), "{out:?}");
    assert_eq!(out.interrupted, ids(&["w2", "m2", "w3"]));
    assert!(sink.sent().iter().all(is_worker));
}

fn exit_pending() -> crate::resume::ResumeError {
    crate::resume::ResumeError::Start(loom_session::StartError::ExitPending("w1".to_owned()))
}

#[tokio::test]
async fn a_task_that_landed_after_prepare_is_not_resumed_and_counts_as_not_resumed() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "m1", None, false)]);
    let (script, world) = (Script::default(), World::default().barred("w1", "its task is done"));
    let (out, sink) = case.run(&script, &world, &live()).await;
    assert_eq!(script.calls(), ["m1", "w2"], "the landed worker's resume is never called");
    assert_eq!((out.resumed.clone(), out.failed.clone()), (ids(&["w2"]), ids(&["w1"])));
    assert!(sink.sent().iter().any(is_manager), "the manager still hears of it");
    assert!(world.events.lock().unwrap().is_empty(), "no new durable event kind: {:?}", world.events.lock().unwrap());
}

#[tokio::test]
async fn a_manager_stopped_after_its_resume_leaves_its_workers_unresumed() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "m1", None, false)]);
    let world = World::default();
    let bars = Arc::clone(&world.bars);
    let script = Script::default().hooked(move |id| {
        if id == "m1" {
            let mut held = bars.lock().unwrap();
            held.insert("w1".to_owned(), "its manager is no longer live".to_owned());
            held.insert("w2".to_owned(), "its manager is no longer live".to_owned());
        }
    });
    let (out, _) = case.run(&script, &world, &live()).await;
    assert_eq!(script.calls(), ["m1"]);
    assert!(out.resumed.is_empty() && out.managers_failed.is_empty(), "{out:?}");
    assert_eq!(out.failed, ids(&["w1", "w2"]));
}

#[tokio::test]
async fn a_human_stop_between_an_attempt_and_its_retry_ends_the_retries() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false)]);
    let world = World::default();
    let bars = Arc::clone(&world.bars);
    let script = Script::default().answer("w1", exit_pending()).hooked(move |id| {
        if id == "w1" {
            bars.lock().unwrap().insert("w1".to_owned(), "it was stopped since the crash".to_owned());
        }
    });
    let (out, _) = case.run(&script, &world, &live()).await;
    assert_eq!(script.calls(), ["m1", "w1"], "the retry is never made against a stop that landed after the first attempt");
    assert_eq!(out.failed, ids(&["w1"]));
}

#[tokio::test]
async fn a_resume_that_panics_is_that_workers_failure_and_the_pass_goes_on() {
    let case = Case::default().workers(vec![cw("w1", "m1", None, false), cw("w2", "m1", None, false), cw("w3", "m2", None, false)]);
    let script = Script::default().panicking("w1");
    let (out, sink) = case.run(&script, &World::default(), &live()).await;
    assert_eq!(script.calls(), ["m1", "w1", "w2", "m2", "w3"], "the later entries are still attempted");
    assert_eq!((out.resumed.clone(), out.failed.clone()), (ids(&["w2", "w3"]), ids(&["w1"])));
    assert_eq!(sink.sent().iter().filter(|i| is_manager(i)).count(), 2, "both managers still get their summary");
}

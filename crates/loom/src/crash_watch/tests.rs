//! The watcher's tick over an in-memory world: what is filed and when, what is resumed and what is said, and how a stop ends a tick that is mid-call.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use loom_gateway::ControlFuture;
use tokio::sync::Notify;

use super::*;
use crate::nudge::RecordOnly;
use crate::recover::RESUME_NUDGE_TAIL;
use crate::resume::{FleetResumer, ResumeError};

const NOW: i64 = 1_800_000_000_000;

fn session(id: &str, role: &str, state: &str) -> Session {
    Session {
        id: id.to_owned(),
        project_id: "p".to_owned(),
        agent_id: "a".to_owned(),
        engine_session_id: Some("eng".to_owned()),
        title: None,
        reached_ready_at: None,
        cwd: ".".to_owned(),
        process_state: state.to_owned(),
        resumability: "resumable".to_owned(),
        busy: false,
        created_at: "2026-01-01T00:00:00.000Z".to_owned(),
        last_activity: "2026-01-01T00:00:00.000Z".to_owned(),
        last_error: None,
        role: Some(role.to_owned()),
        browser_testing: false,
        document_conversion: false,
        restricted_tools: false,
        no_commit: false,
        skills: None,
        connections: Vec::new(),
        vault_write: false,
        companion_lead_mode: false,
        scheduled_spawn: false,
        capabilities: Vec::new(),
        harness: None,
        codex_provider: None,
        parent_session_id: None,
        task_id: None,
        worktree_path: None,
        branch: None,
        review_base_sha: None,
        cut_base_sha: None,
        review_of_task_id: None,
        repo_key: None,
        gen: 0,
        recycled_from: None,
        ctx_input_tokens: None,
        ctx_turns: None,
        turn_seq: 0,
        ctx_updated_at: None,
        model: None,
        rate_limited_until: None,
        rate_limit_deadline: None,
        rate_limit_bailed_at: None,
        context_exhausted_at: None,
        archived_at: None,
        forced_plain: None,
    }
}

fn stamp(minute: usize) -> String {
    format!("2026-01-01T00:{minute:02}:00.000Z")
}

fn event(kind: &str, minute: usize, detail: Option<Value>) -> OrchestrationEvent {
    OrchestrationEvent {
        id: format!("{kind}-{minute}"),
        ts: stamp(minute),
        manager_session_id: "m".to_owned(),
        worker_session_id: Some("s".to_owned()),
        task_id: None,
        kind: kind.to_owned(),
        detail,
    }
}

/// A store that holds one subject (`s`), and can hold a read until released.
#[derive(Default)]
struct World {
    sessions: Mutex<HashMap<String, Session>>,
    events: Mutex<Vec<OrchestrationEvent>>,
    filed: Mutex<Vec<EventInput>>,
    errors: Mutex<HashMap<String, Option<String>>>,
    max: Mutex<Option<f64>>,
    live_workers: AtomicUsize,
    /// How many candidate reads the watcher has made: what the fake kill epoch counts, so WHEN the epoch is read shows in its value.
    reads: AtomicUsize,
    /// The `last_seq` of each `file_recovered` call, and whether the store refuses it (a death landed after the read).
    recovered_calls: Mutex<Vec<i64>>,
    recovered_refused: AtomicBool,
    /// The next `read` panics once (a tick that dies).
    panic_next_read: AtomicBool,
    /// The first `read` says it entered, then waits for `release`.
    hold: Mutex<Option<Arc<Gate>>>,
    in_flight: Arc<AtomicUsize>,
    /// Something that happens to the session right after the next `read` took its snapshot, before anything else of the tick: a human acting on it.
    act_after_read: Mutex<Option<Act>>,
}

type Act = Box<dyn FnOnce(&World) + Send>;

#[derive(Default)]
struct Gate {
    entered: Notify,
    release: Notify,
}

impl World {
    fn with(session: Session, events: Vec<OrchestrationEvent>, max: f64) -> Arc<Self> {
        let world = Arc::new(Self::default());
        world.sessions.lock().unwrap().insert(session.id.clone(), session);
        *world.events.lock().unwrap() = events;
        *world.max.lock().unwrap() = Some(max);
        world
    }

    fn kinds(&self) -> Vec<String> {
        self.filed.lock().unwrap().iter().map(|e| e.kind.clone()).collect()
    }

    fn count(&self, kind: &str) -> usize {
        self.filed.lock().unwrap().iter().filter(|e| e.kind == kind).count()
    }
}

impl WatchStore for World {
    fn trigger_ids(&self) -> ControlFuture<Result<Vec<String>, String>> {
        Box::pin(async { Ok(vec!["s".to_owned()]) })
    }

    fn session(&self, id: &str) -> ControlFuture<Result<Option<Session>, String>> {
        let row = self.sessions.lock().unwrap().get(id).cloned();
        Box::pin(async move { Ok(row) })
    }

    fn max_attempts(&self, _: &str) -> ControlFuture<Result<Option<f64>, String>> {
        let max = *self.max.lock().unwrap();
        Box::pin(async move { Ok(max) })
    }

    fn read(&self, id: &str) -> ControlFuture<Result<Option<CrashRead>, String>> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        assert!(!self.panic_next_read.swap(false, Ordering::SeqCst), "a seeded panic inside a tick");
        let gate = self.hold.lock().unwrap().take();
        let session = self.sessions.lock().unwrap().get(id).cloned();
        let events = self.events.lock().unwrap().clone();
        let in_flight = Arc::clone(&self.in_flight);
        if let Some(act) = self.act_after_read.lock().unwrap().take() {
            act(self);
        }
        Box::pin(async move {
            if let Some(gate) = gate {
                in_flight.fetch_add(1, Ordering::SeqCst);
                gate.entered.notify_one();
                gate.release.notified().await;
                in_flight.fetch_sub(1, Ordering::SeqCst);
            }
            let last_seq = i64::try_from(events.len()).unwrap_or_default();
            Ok(session.map(|session| CrashRead { session, events, last_seq }))
        })
    }

    fn unfile_attempt(&self, _: &str, _: i64) -> ControlFuture<Result<bool, String>> {
        let removed = self.take_back();
        Box::pin(async move { Ok(removed) })
    }

    fn file_recovered(&self, event: EventInput, last_seq: i64) -> ControlFuture<Result<bool, String>> {
        self.recovered_calls.lock().unwrap().push(last_seq);
        if self.recovered_refused.load(Ordering::SeqCst) {
            return Box::pin(async { Ok(false) });
        }
        self.errors.lock().unwrap().insert(event.worker_session_id.clone().unwrap_or_default(), None);
        drop(self.append(event));
        Box::pin(async { Ok(true) })
    }

    fn file_abandoned(&self, event: EventInput, banner: String) -> ControlFuture<Result<(), String>> {
        self.errors.lock().unwrap().insert(event.worker_session_id.clone().unwrap_or_default(), Some(banner));
        drop(self.append(event));
        Box::pin(async { Ok(()) })
    }

    fn superseded(&self, _: &str) -> ControlFuture<Result<bool, String>> {
        Box::pin(async { Ok(false) })
    }

    fn live_workers(&self, _: &str) -> ControlFuture<Result<usize, String>> {
        let live = self.live_workers.load(Ordering::SeqCst);
        Box::pin(async move { Ok(live) })
    }

    /// The store's attempt guard in memory: filed only while the row still says the state the read saw and no event is newer than the read.
    fn file_attempt(&self, input: EventInput, last_seq: i64, expected_state: &str) -> ControlFuture<Result<bool, String>> {
        let id = input.worker_session_id.clone().unwrap_or_default();
        let unchanged = self.sessions.lock().unwrap().get(&id).is_some_and(|session| session.process_state == expected_state);
        let newer = i64::try_from(self.events.lock().unwrap().len()).unwrap_or_default() > last_seq;
        let filed = unchanged && !newer;
        if filed {
            drop(self.append(input));
        }
        Box::pin(async move { Ok(filed) })
    }
}

impl World {
    /// The store's take-back of the attempt just filed, in memory: the newest attempt event only.
    fn take_back(&self) -> bool {
        let mut events = self.events.lock().unwrap();
        let Some(at) = events.iter().rposition(|event| event.kind == "session_resume_attempt") else { return false };
        events.remove(at);
        let mut filed = self.filed.lock().unwrap();
        if let Some(at) = filed.iter().rposition(|event| event.kind == "session_resume_attempt") {
            filed.remove(at);
        }
        true
    }

    fn append(&self, input: EventInput) -> ControlFuture<Result<(), String>> {
        let minute = 10 + self.filed.lock().unwrap().len();
        let mut stored = event(&input.kind, minute, Some(input.detail.clone()));
        stored.worker_session_id = input.worker_session_id.clone();
        self.events.lock().unwrap().push(stored);
        self.filed.lock().unwrap().push(input);
        Box::pin(async { Ok(()) })
    }
}

/// Resumes `s` when told to, and notes whether the attempt was already on file at that moment.
struct Resumer {
    world: Arc<World>,
    calls: AtomicUsize,
    attempt_was_filed: AtomicBool,
    fails: AtomicBool,
    /// The claim refuses the resume for the pause (or a kill), as the registry does for a start that decided before the latch.
    halted: AtomicBool,
    paused: AtomicBool,
    holder: Option<String>,
    claim: Option<String>,
    /// The kill epoch each resume was told it decided at.
    decided: Mutex<Vec<u64>>,
}

impl Resumer {
    fn new(world: &Arc<World>) -> Arc<Self> {
        Arc::new(Self {
            world: Arc::clone(world),
            calls: AtomicUsize::new(0),
            attempt_was_filed: AtomicBool::new(false),
            fails: AtomicBool::new(false),
            halted: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            holder: None,
            claim: None,
            decided: Mutex::new(Vec::new()),
        })
    }
}

impl FleetResumer for Resumer {
    fn kill_epoch(&self) -> KillEpoch {
        KillEpoch(u64::try_from(self.world.reads.load(Ordering::SeqCst)).unwrap_or_default())
    }

    fn resume_decided(&self, session_id: &str, decided_at: KillEpoch) -> ControlFuture<Result<(), ResumeError>> {
        let _ = session_id;
        self.decided.lock().unwrap().push(decided_at.0);
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.attempt_was_filed.store(self.world.count("session_resume_attempt") > 0, Ordering::SeqCst);
        let fails = self.fails.load(Ordering::SeqCst);
        let halted = self.halted.load(Ordering::SeqCst);
        Box::pin(async move {
            if halted {
                Err(ResumeError::Claim(loom_session::ClaimRefused::paused(loom_session::ClaimMode::Resume, None)))
            } else if fails {
                Err(ResumeError::NotFound)
            } else {
                Ok(())
            }
        })
    }

    fn wait_released(&self, _: &str) -> ControlFuture<()> {
        Box::pin(async {})
    }
}

impl Recoverer for Resumer {
    fn paused(&self, _: &Session) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    fn second_live_manager(&self, _: &Session) -> ControlFuture<Option<String>> {
        let holder = self.holder.clone();
        Box::pin(async move { holder })
    }

    fn task_claim_refusal(&self, _: &Session) -> ControlFuture<Option<String>> {
        let claim = self.claim.clone();
        Box::pin(async move { claim })
    }
}

struct Quiet;

impl WakeImpact for Quiet {
    fn is_no_op(&self, _: &Session, _: usize, _: usize) -> ControlFuture<bool> {
        Box::pin(async { true })
    }
}

fn watcher(world: &Arc<World>, resumer: &Arc<Resumer>, sink: &Arc<RecordOnly>) -> CrashWatcher<World, Resumer> {
    CrashWatcher::new(Arc::clone(world), Arc::clone(resumer), Arc::clone(sink) as Arc<dyn Nudges>, Arc::new(AlwaysTell))
}

fn died() -> Vec<OrchestrationEvent> {
    vec![event("session_died", 0, None)]
}

async fn tick(watcher: &CrashWatcher<World, Resumer>) {
    watcher.tick(NOW, &CancellationToken::new()).await;
}

#[tokio::test]
async fn the_attempt_is_filed_before_the_resume_and_counts_even_when_the_resume_fails() {
    let world = World::with(session("s", "worker", "exited"), died(), 3.0);
    let resumer = Resumer::new(&world);
    resumer.fails.store(true, Ordering::SeqCst);
    let sink = Arc::new(RecordOnly::default());
    tick(&watcher(&world, &resumer, &sink)).await;
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 1);
    assert!(resumer.attempt_was_filed.load(Ordering::SeqCst), "a resume that instantly re-crashes must still count");
    assert_eq!(world.kinds(), ["session_resume_attempt"]);
    assert!(sink.sent().is_empty(), "a resume that failed says nothing to the session");
    let attempt = world.filed.lock().unwrap()[0].detail.clone();
    assert_eq!(attempt, json!({ "attempt": 1, "maxAttempts": 3 }), "the cap is written as JavaScript writes it, 3 and not 3.0");
}

/// Card 2f667dc3: a kill-all that fires anywhere after the candidate was picked refuses the resume at its claim, so the epoch it decides at is the one read
/// BEFORE the candidate's own reads.
#[tokio::test]
async fn the_resume_decides_at_the_kill_epoch_read_when_the_candidate_is_picked_not_later() {
    let world = World::with(session("s", "worker", "exited"), died(), 3.0);
    let resumer = Resumer::new(&world);
    let sink = Arc::new(RecordOnly::default());

    tick(&watcher(&world, &resumer, &sink)).await;

    assert_eq!(world.reads.load(Ordering::SeqCst), 1, "the candidate was read, so the world moved on after the pick");
    let decided = resumer.decided.lock().unwrap().clone();
    assert_eq!(decided, [0], "the epoch is read before the candidate's first read of the world, not after it");
}

#[tokio::test]
async fn at_the_cap_it_gives_up_once_with_an_event_a_banner_and_a_notice_to_the_live_manager() {
    let mut worker = session("s", "worker", "exited");
    (worker.parent_session_id, worker.task_id) = (Some("m".to_owned()), Some("task-0001-abcd".to_owned()));
    let world = World::with(
        worker,
        vec![event("session_died", 0, None), event("session_resume_attempt", 1, None), event("session_resume_attempt", 2, None)],
        2.0,
    );
    world.sessions.lock().unwrap().insert("m".to_owned(), session("m", "manager", "live"));
    let resumer = Resumer::new(&world);
    let sink = Arc::new(RecordOnly::default());
    let watcher = watcher(&world, &resumer, &sink);
    tick(&watcher).await;
    tick(&watcher).await;
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 0, "never resumed past the cap");
    assert_eq!(world.count("session_recovery_abandoned"), 1, "escalated once per episode");
    assert_eq!(world.filed.lock().unwrap()[0].detail, json!({ "role": "worker", "attempts": 2 }));
    let banner = world.errors.lock().unwrap().get("s").cloned().flatten().unwrap();
    assert!(banner.starts_with("[loom:crash-loop] worker s died 2× after auto-resume"), "{banner}");
    let told = sink.sent();
    assert_eq!(told.len(), 1, "the manager hears of it once: {told:?}");
    assert_eq!((told[0].session_id.as_str(), told[0].role.as_deref()), ("m", Some("manager")));
    assert!(told[0].text.contains("(task task-000)"), "{}", told[0].text);
}

#[tokio::test]
async fn a_session_that_stayed_live_is_recovered_its_counter_resets_and_its_banner_clears() {
    let world =
        World::with(session("s", "worker", "live"), vec![event("session_died", 0, None), event("session_resume_attempt", 1, None)], 3.0);
    let resumer = Resumer::new(&world);
    let sink = Arc::new(RecordOnly::default());
    let watcher = watcher(&world, &resumer, &sink).with_stability(Duration::from_secs(60));
    let attempt_ms = millis_from_iso(&stamp(1)).unwrap();
    watcher.tick(attempt_ms + 59_999, &CancellationToken::new()).await;
    assert!(world.kinds().is_empty(), "still inside the window");
    watcher.tick(attempt_ms + 60_000, &CancellationToken::new()).await;
    assert_eq!(world.kinds(), ["session_recovered"]);
    assert_eq!(world.filed.lock().unwrap()[0].detail, json!({ "afterAttempts": 1 }));
    assert_eq!(world.errors.lock().unwrap().get("s"), Some(&None), "the crash-loop banner is cleared");
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 0, "a live session is never resumed");
}

#[tokio::test]
async fn a_structural_refusal_or_a_pause_skips_the_candidate_before_any_attempt_is_filed() {
    let manager = World::with(session("s", "manager", "exited"), died(), 3.0);
    let mut held = Arc::try_unwrap(Resumer::new(&manager)).ok().unwrap();
    held.holder = Some("other".to_owned());
    let sink = Arc::new(RecordOnly::default());
    let held = Arc::new(held);
    tick(&watcher(&manager, &held, &sink)).await;
    assert_eq!((held.calls.load(Ordering::SeqCst), manager.kinds().len()), (0, 0), "a second live manager is not a crash");

    let worker = World::with(session("s", "worker", "exited"), died(), 3.0);
    let mut claimed = Arc::try_unwrap(Resumer::new(&worker)).ok().unwrap();
    claimed.claim = Some("another worker holds the task".to_owned());
    let claimed = Arc::new(claimed);
    tick(&watcher(&worker, &claimed, &sink)).await;
    assert_eq!((claimed.calls.load(Ordering::SeqCst), worker.kinds().len()), (0, 0), "a held task is not a crash");

    let paused = World::with(session("s", "worker", "exited"), died(), 3.0);
    let resumer = Resumer::new(&paused);
    resumer.paused.store(true, Ordering::SeqCst);
    tick(&watcher(&paused, &resumer, &sink)).await;
    assert_eq!((resumer.calls.load(Ordering::SeqCst), paused.kinds().len()), (0, 0), "a human pause is never overridden");
    assert!(sink.sent().is_empty());
}

#[tokio::test]
async fn a_resumed_worker_is_told_what_its_last_report_allows() {
    let report = |status: &str| event("worker_report", 1, Some(json!({ "status": status })));
    for (events, expect) in [
        (died(), Some("continue your assigned task from where you left off")),
        (vec![event("session_died", 0, None), report("blocked")], Some("Re-state your blocker to your manager")),
        (vec![event("session_died", 0, None), report("done")], None),
    ] {
        let world = World::with(session("s", "worker", "exited"), events, 3.0);
        let (resumer, sink) = (Resumer::new(&world), Arc::new(RecordOnly::default()));
        tick(&watcher(&world, &resumer, &sink)).await;
        let sent = sink.sent();
        match expect {
            Some(words) => {
                assert_eq!(sent.len(), 1);
                assert!(sent[0].text.contains(words) && sent[0].text.ends_with(RESUME_NUDGE_TAIL), "{}", sent[0].text);
                assert_eq!(sent[0].role.as_deref(), Some("worker"));
            }
            None => assert!(sent.is_empty(), "a done report awaiting its manager has nothing to continue: {sent:?}"),
        }
    }
}

#[tokio::test]
async fn a_resumed_manager_is_told_unless_its_wake_has_nothing_to_recheck_and_a_stranded_report_points_at_the_review() {
    let world = World::with(session("s", "manager", "exited"), vec![event("worker_report_undelivered", 0, None)], 3.0);
    let (resumer, sink) = (Resumer::new(&world), Arc::new(RecordOnly::default()));
    tick(&watcher(&world, &resumer, &sink)).await;
    assert!(sink.sent()[0].text.contains("Call worker_list: one or more workers are awaiting your review"), "{}", sink.sent()[0].text);

    let platform = World::with(session("s", "platform", "exited"), died(), 3.0);
    let (resumer, sink) = (Resumer::new(&platform), Arc::new(RecordOnly::default()));
    tick(&watcher(&platform, &resumer, &sink)).await;
    assert!(sink.sent()[0].text.contains("re-orient from your home board"), "{}", sink.sent()[0].text);

    let silent = World::with(session("s", "manager", "exited"), died(), 3.0);
    let (resumer, sink) = (Resumer::new(&silent), Arc::new(RecordOnly::default()));
    let quiet = CrashWatcher::new(Arc::clone(&silent), Arc::clone(&resumer), Arc::clone(&sink) as Arc<dyn Nudges>, Arc::new(Quiet));
    tick(&quiet).await;
    assert_eq!((resumer.calls.load(Ordering::SeqCst), sink.sent().len()), (1, 0), "resumed, and silently (decision c9e51581)");
}

#[tokio::test]
async fn a_stop_waits_for_the_tick_that_is_mid_call_and_no_call_starts_after_it() {
    let world = World::with(session("s", "worker", "exited"), died(), 3.0);
    let gate = Arc::new(Gate::default());
    *world.hold.lock().unwrap() = Some(Arc::clone(&gate));
    let (resumer, sink) = (Resumer::new(&world), Arc::new(RecordOnly::default()));
    let handle = start(watcher(&world, &resumer, &sink), Duration::from_millis(5), &CancellationToken::new());
    gate.entered.notified().await;
    assert_eq!(world.in_flight.load(Ordering::SeqCst), 1, "the tick is inside a store read");
    let mut stopping = Box::pin(handle.stop(Duration::from_secs(30)));
    assert!(tokio::time::timeout(Duration::from_millis(200), &mut stopping).await.is_err(), "the stop waits for the read in flight");
    gate.release.notify_one();
    assert!(stopping.await, "the tick ended on its own");
    assert_eq!(world.in_flight.load(Ordering::SeqCst), 0, "nothing is left in the store when the stop returns");
    assert_eq!(resumer.calls.load(Ordering::SeqCst), 0, "a cancelled tick files no attempt and resumes nothing");
    assert!(world.kinds().is_empty());
}

#[tokio::test]
async fn a_recovery_is_filed_against_the_events_it_was_judged_on_and_left_for_the_next_tick_when_the_store_refuses_it() {
    let world =
        World::with(session("s", "worker", "live"), vec![event("session_died", 0, None), event("session_resume_attempt", 1, None)], 3.0);
    let (resumer, sink) = (Resumer::new(&world), Arc::new(RecordOnly::default()));
    let watcher = watcher(&world, &resumer, &sink).with_stability(Duration::from_secs(60));
    let past_window = millis_from_iso(&stamp(1)).unwrap() + 60_000;
    world.recovered_refused.store(true, Ordering::SeqCst);
    watcher.tick(past_window, &CancellationToken::new()).await;
    assert_eq!(*world.recovered_calls.lock().unwrap(), [2], "the write carries the seq of the read it judged on");
    assert!(world.kinds().is_empty(), "a death that landed after the read is not buried under a recovery");
    world.recovered_refused.store(false, Ordering::SeqCst);
    watcher.tick(past_window, &CancellationToken::new()).await;
    assert_eq!(world.kinds(), ["session_recovered"], "the next tick judges it again and files it");
}

/// An attempt is a spend: it is filed only if nothing happened to the session after the read it was judged on. A human who resumed and stopped it
/// meanwhile leaves the row exited and the log longer; one who resumed and left it running leaves the row live.
#[tokio::test]
async fn no_attempt_is_filed_and_nothing_is_resumed_when_a_human_acted_on_the_session_after_the_read() {
    let human_resumes_and_stops: Act = Box::new(|world| {
        world.events.lock().unwrap().push(event("session_resumed_by_a_human", 5, None));
        world.events.lock().unwrap().push(event("session_stopped_by_a_human", 6, None));
    });
    let human_resumes: Act = Box::new(|world| {
        world.sessions.lock().unwrap().get_mut("s").unwrap().process_state = "live".to_owned();
    });
    for (name, act) in [("resume and stop", human_resumes_and_stops), ("resume", human_resumes)] {
        let world = World::with(session("s", "worker", "exited"), died(), 3.0);
        *world.act_after_read.lock().unwrap() = Some(act);
        let resumer = Resumer::new(&world);
        let sink = Arc::new(RecordOnly::default());
        tick(&watcher(&world, &resumer, &sink)).await;
        assert_eq!(world.count("session_resume_attempt"), 0, "{name}: no attempt is filed against a session a human just acted on");
        assert_eq!(resumer.calls.load(Ordering::SeqCst), 0, "{name}: and nothing is resumed");
        assert!(sink.sent().is_empty(), "{name}");
    }
}

#[tokio::test]
async fn a_tick_that_panics_ends_only_that_tick_and_the_next_one_runs() {
    let world = World::with(session("s", "worker", "exited"), died(), 3.0);
    world.panic_next_read.store(true, Ordering::SeqCst);
    let gate = Arc::new(Gate::default());
    *world.hold.lock().unwrap() = Some(Arc::clone(&gate));
    let (resumer, sink) = (Resumer::new(&world), Arc::new(RecordOnly::default()));
    let handle = start(watcher(&world, &resumer, &sink), Duration::from_millis(5), &CancellationToken::new());
    tokio::time::timeout(Duration::from_secs(30), gate.entered.notified()).await.expect("the tick after the panic reads again");
    gate.release.notify_one();
    assert!(handle.stop(Duration::from_secs(30)).await);
}

#[tokio::test]
async fn a_manager_with_no_live_worker_and_no_replayed_work_resumes_silently_and_one_with_a_stake_is_told() {
    for (live, trigger, told) in [(0, "session_died", 0), (1, "session_died", 1), (0, "worker_report_undelivered", 1)] {
        let world = World::with(session("s", "manager", "exited"), vec![event(trigger, 0, None)], 3.0);
        world.live_workers.store(live, Ordering::SeqCst);
        let (resumer, sink) = (Resumer::new(&world), Arc::new(RecordOnly::default()));
        let watcher =
            CrashWatcher::new(Arc::clone(&world), Arc::clone(&resumer), Arc::clone(&sink) as Arc<dyn Nudges>, Arc::new(TellOnStake));
        tick(&watcher).await;
        assert_eq!((resumer.calls.load(Ordering::SeqCst), sink.sent().len()), (1, told), "{live} live workers, {trigger}");
    }
}

/// Card 2f667dc3: an attempt the pause or a kill-all refused at its claim never began, so it is taken back and never counts toward the cap: with a
/// cap of 2, three halted ticks must not abandon the worker, and the next tick that the claim lets through is attempt 1, not attempt 4.
#[tokio::test]
async fn an_attempt_refused_by_a_halt_is_taken_back_and_never_walks_the_worker_to_a_false_give_up() {
    let world = World::with(session("s", "worker", "exited"), died(), 2.0);
    let (resumer, sink) = (Resumer::new(&world), Arc::new(RecordOnly::default()));
    resumer.halted.store(true, Ordering::SeqCst);
    let watcher = watcher(&world, &resumer, &sink);

    for _ in 0..3 {
        tick(&watcher).await;
    }

    assert_eq!(resumer.calls.load(Ordering::SeqCst), 3, "every tick tried again");
    assert_eq!(world.count("session_recovery_abandoned"), 0, "a halt is no crash: {:?}", world.kinds());
    assert_eq!(
        world.events.lock().unwrap().iter().filter(|event| event.kind == "session_resume_attempt").count(),
        0,
        "no attempt stays on file"
    );

    resumer.halted.store(false, Ordering::SeqCst);
    tick(&watcher).await;
    assert_eq!(world.kinds(), ["session_resume_attempt"], "the first real attempt counts as attempt 1");
    assert_eq!(world.filed.lock().unwrap()[0].detail, json!({ "attempt": 1, "maxAttempts": 2 }));
}

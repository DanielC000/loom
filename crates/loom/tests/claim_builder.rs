//! The claim each worker start builds, over a real store and a real registry: what its facts closures read (a merge in flight, a parked worker)
//! and what its key hands the registry (the held task, the manager, the cap, the excluded row).

#![allow(clippy::disallowed_methods, reason = "a test makes and removes its own temp home synchronously")]

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use loom::spawn::claim::{Admission, ClaimBuilder, MergeTracker, TrackerUnreadable};
use loom_contract::session::Session;
use loom_gateway::PauseLatch;
use loom_pty::fake::FakeBackend;
use loom_pty::{PtyBackend, SpawnSpec};
use loom_session::{
    ClaimKey, ClaimMode, ClaimRefusal, ClaimRefused, ExitRecord, RecordFuture, SessionConfig, SessionRecorder, SessionRegistry, StartError,
    StartWithError,
};
use loom_store::{EventInput, Store};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

struct Home(PathBuf);

impl Drop for Home {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

async fn booted(tag: &str) -> TestResult<(Store, Home)> {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("cb-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    let home = Home(dir);
    Ok((Store::boot(&home.0).await?, home))
}

#[derive(Default)]
struct Merges {
    tasks: Mutex<HashMap<String, String>>,
    sessions: Mutex<HashMap<String, String>>,
    unreadable: AtomicBool,
}

impl Merges {
    fn start(&self, task: &str, op: &str) {
        self.tasks.lock().unwrap_or_else(PoisonError::into_inner).insert(task.to_owned(), op.to_owned());
    }

    fn gate(&self, session: &str, op: &str) {
        self.sessions.lock().unwrap_or_else(PoisonError::into_inner).insert(session.to_owned(), op.to_owned());
    }

    fn read(&self, map: &Mutex<HashMap<String, String>>, key: &str) -> Result<Option<String>, TrackerUnreadable> {
        if self.unreadable.load(Ordering::SeqCst) {
            return Err(TrackerUnreadable);
        }
        Ok(map.lock().unwrap_or_else(PoisonError::into_inner).get(key).cloned())
    }
}

impl MergeTracker for Merges {
    fn op_for_task(&self, task_id: &str) -> Result<Option<String>, TrackerUnreadable> {
        self.read(&self.tasks, task_id)
    }

    fn op_for_session(&self, session_id: &str) -> Result<Option<String>, TrackerUnreadable> {
        self.read(&self.sessions, session_id)
    }
}

struct Quiet;

impl SessionRecorder for Quiet {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        Box::pin(async { Ok(()) })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: loom_session::SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

/// The builder as these tests have always called it: an admission that holds a start to nothing (no pause on the latch, no kill since it decided).
/// The halt fact has its own tests, which use `World::inner` and name the admission.
struct Builder(ClaimBuilder);

impl Builder {
    fn admission(&self) -> Admission {
        Admission { pause_exempt: false, decided_at: self.0.kill_epoch() }
    }

    fn resume(&self, session: &Session) -> ClaimKey {
        self.0.resume(session, self.admission())
    }

    fn worker_resume(&self, session: &Session, limit: usize) -> ClaimKey {
        self.0.worker_resume(session, limit, self.admission())
    }

    fn park_wake(&self, session: &Session, limit: usize) -> ClaimKey {
        self.0.park_wake(session, limit, self.admission())
    }

    fn spawn(&self, task_id: Option<&str>, manager_id: &str, limit: usize) -> ClaimKey {
        self.0.spawn(task_id, manager_id, limit, self.admission())
    }

    fn recycle(&self, predecessor: &Session) -> ClaimKey {
        self.0.recycle(predecessor, self.admission())
    }
}

struct World {
    store: Store,
    merges: Arc<Merges>,
    builder: Builder,
    pause: Arc<PauseLatch>,
    _home: Home,
}

async fn world(tag: &str) -> TestResult<World> {
    let (store, home) = booted(tag).await?;
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
                 INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');",
            )?)
        })
        .await?;
    let merges = Arc::new(Merges::default());
    let pause = Arc::new(PauseLatch::new());
    let builder = Builder(ClaimBuilder::new(store.clone(), tokio::runtime::Handle::current(), merges.clone(), pause.clone()));
    Ok(World { store, merges, builder, pause, _home: home })
}

fn fixture(id: &str, role: Option<&str>, task: Option<&str>, parent: Option<&str>) -> Session {
    Session {
        id: id.to_owned(),
        project_id: "p".to_owned(),
        agent_id: "a".to_owned(),
        engine_session_id: Some("engine".to_owned()),
        title: None,
        reached_ready_at: None,
        cwd: "/w".to_owned(),
        process_state: "exited".to_owned(),
        resumability: "resumable".to_owned(),
        busy: false,
        created_at: "2026-01-01T00:00:00.000Z".to_owned(),
        last_activity: "2026-01-01T00:00:00.000Z".to_owned(),
        last_error: None,
        role: role.map(str::to_owned),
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
        parent_session_id: parent.map(str::to_owned),
        task_id: task.map(str::to_owned),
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

fn worker(id: &str, task: Option<&str>, parent: Option<&str>) -> Session {
    fixture(id, Some("worker"), task, parent)
}

/// Runs a key's facts the way the registry does, on a blocking thread.
async fn run_facts(mut key: ClaimKey) -> TestResult<Option<ClaimRefused>> {
    let Some(facts) = key.facts.take() else { return Ok(None) };
    Ok(tokio::task::spawn_blocking(facts).await?)
}

async fn park(store: &Store, id: &str, task: &str) -> TestResult {
    let (id, task) = (id.to_owned(), task.to_owned());
    store
        .call({
            let (id, task) = (id.clone(), task.clone());
            move |conn| {
                Ok(conn.execute(
                    "INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, resumability, role, task_id, created_at, last_activity)
                     VALUES (?1, 'p', 'a', '/w', 'exited', 'resumable', 'worker', ?2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                    [id.as_str(), task.as_str()],
                )?)
            }
        })
        .await?;
    store
        .event_append(EventInput {
            manager_session_id: id.clone(),
            kind: "worker_parked".to_owned(),
            worker_session_id: Some(id),
            task_id: Some(task),
            ..EventInput::default()
        })
        .await?;
    Ok(())
}

#[tokio::test]
async fn a_plain_resume_holds_the_rows_task_and_manager_and_excludes_its_own_row_with_no_cap() -> TestResult {
    let w = world("resume-key").await?;
    let key = w.builder.resume(&worker("w1", Some("t1"), Some("m1")));
    assert_eq!(key.mode, ClaimMode::Resume);
    assert_eq!((key.held.task_id.as_deref(), key.held.manager_id.as_deref()), (Some("t1"), Some("m1")));
    assert_eq!(key.exclude.as_deref(), Some("w1"));
    assert!(key.cap.is_none(), "a plain resume is never capped");
    Ok(())
}

#[tokio::test]
async fn only_a_worker_row_with_a_task_claims_a_task() -> TestResult {
    let w = world("resume-none").await?;
    let manager = w.builder.resume(&fixture("m1", Some("manager"), Some("t1"), None));
    assert_eq!(manager.mode, ClaimMode::Plain, "a manager's row claims nothing");
    let taskless = w.builder.resume(&worker("w1", None, Some("m1")));
    assert!(taskless.held.task_id.is_none(), "a taskless worker holds no task");
    assert_eq!(taskless.held.manager_id.as_deref(), Some("m1"), "but it is still a seat of its manager");
    assert_eq!(run_facts(taskless).await?, None, "and has no merge to judge: the halt fact it carries passes");
    let empty = w.builder.resume(&worker("w2", Some(""), Some("m1")));
    assert!(empty.held.task_id.is_none(), "an empty task id is no task");
    Ok(())
}

#[tokio::test]
async fn a_manager_resume_and_a_park_wake_carry_the_rows_own_manager_as_cap_and_seat() -> TestResult {
    let w = world("capped").await?;
    for (key, mode) in [
        (w.builder.worker_resume(&worker("w1", Some("t1"), Some("m1")), 3), ClaimMode::WorkerResume),
        (w.builder.park_wake(&worker("w1", Some("t1"), Some("m1")), 3), ClaimMode::ParkWake),
    ] {
        assert_eq!(key.mode, mode);
        let cap = key.cap.as_ref().ok_or("no cap")?;
        assert_eq!((cap.manager_id.as_str(), cap.limit), ("m1", 3), "the cap is the row's parent's, never a caller's");
        assert_eq!(key.held.manager_id.as_deref(), Some("m1"), "the seat is the same manager's");
        assert_eq!(key.exclude.as_deref(), Some("w1"));
        assert_eq!(key.held.task_id.as_deref(), Some("t1"));
    }
    Ok(())
}

#[tokio::test]
async fn a_worker_with_no_parent_or_no_worker_role_resumes_plain_with_no_cap_to_judge() -> TestResult {
    let w = world("uncapped").await?;
    for session in [worker("w1", Some("t1"), None), fixture("a1", Some("assistant"), None, Some("m1"))] {
        for key in [w.builder.park_wake(&session, 3), w.builder.worker_resume(&session, 3)] {
            assert!(key.cap.is_none(), "{}: nothing to count against", session.id);
            assert_ne!(key.mode, ClaimMode::ParkWake);
            assert_ne!(key.mode, ClaimMode::WorkerResume);
        }
    }
    Ok(())
}

#[tokio::test]
async fn a_recycle_excludes_its_predecessor_and_carries_no_cap() -> TestResult {
    let w = world("recycle-key").await?;
    let key = w.builder.recycle(&worker("old", Some("t1"), Some("m1")));
    assert_eq!(key.mode, ClaimMode::Recycle);
    assert_eq!(key.exclude.as_deref(), Some("old"));
    assert!(key.cap.is_none());
    assert_eq!((key.held.task_id.as_deref(), key.held.manager_id.as_deref()), (Some("t1"), Some("m1")));
    Ok(())
}

#[tokio::test]
async fn a_spawn_is_capped_for_its_manager_and_a_taskless_spawn_needs_no_fact() -> TestResult {
    let w = world("spawn-key").await?;
    let key = w.builder.spawn(Some("t1"), "m1", 2);
    assert_eq!(key.mode, ClaimMode::Spawn);
    let cap = key.cap.as_ref().ok_or("no cap")?;
    assert_eq!((cap.manager_id.as_str(), cap.limit), ("m1", 2));
    assert!(key.facts.is_some());
    w.merges.start("t1", "op9");
    assert_eq!(run_facts(w.builder.spawn(None, "m1", 2)).await?, None, "a taskless spawn has no merge to judge");
    assert_eq!(run_facts(w.builder.spawn(Some(""), "m1", 2)).await?, None, "an empty task id is no task");
    assert!(run_facts(w.builder.spawn(Some("t1"), "m1", 2)).await?.is_some(), "while a task's own spawn is refused by the merge");
    Ok(())
}

/// The halt fact of every worker claim (card 2f667dc3): the pause and the kill epoch, judged where the registry runs the facts.
#[tokio::test]
async fn every_worker_claim_refuses_a_start_held_by_the_pause_or_decided_before_a_kill_all() -> TestResult {
    let w = world("halt-fact").await?;
    let session = worker("w1", Some("t1"), Some("m1"));
    let b = &w.builder.0;
    let decided = b.kill_epoch();
    let held = Admission { pause_exempt: false, decided_at: decided };
    let claims = |admission: Admission| {
        [
            (b.resume(&session, admission), ClaimMode::Resume),
            (b.worker_resume(&session, 3, admission), ClaimMode::WorkerResume),
            (b.park_wake(&session, 3, admission), ClaimMode::ParkWake),
            (b.spawn(Some("t1"), "m1", 3, admission), ClaimMode::Spawn),
            (b.recycle(&session, admission), ClaimMode::Recycle),
        ]
    };
    for (key, mode) in claims(held) {
        assert_eq!(run_facts(key).await?, None, "{mode:?}: nothing is paused and nothing was killed");
    }
    w.pause.pause("m1");
    for (key, mode) in claims(held) {
        let refused = run_facts(key).await?.ok_or(format!("{mode:?}: the manager's own pause must refuse"))?;
        assert_eq!((refused.kind, refused.mode, refused.transient), (ClaimRefusal::Paused, mode, true));
    }
    for (key, mode) in claims(Admission { pause_exempt: true, ..held }) {
        assert_eq!(run_facts(key).await?, None, "{mode:?}: the human's own start is not held by the pause");
    }
    w.pause.resume("m1");
    w.pause.pause("m2");
    for (key, mode) in claims(held) {
        assert_eq!(run_facts(key).await?, None, "{mode:?}: another manager's pause holds nothing of m1's");
    }
    w.pause.resume("m2");
    w.pause.kill();
    w.pause.resume("global");
    for admission in [held, Admission { pause_exempt: true, ..held }] {
        for (key, mode) in claims(admission) {
            let refused = run_facts(key).await?.ok_or(format!("{mode:?}: a start decided before the kill must be refused"))?;
            assert_eq!((refused.kind, refused.mode), (ClaimRefusal::Killed, mode), "the pause is lifted, the human's own start included");
        }
    }
    let after = Admission { pause_exempt: true, decided_at: b.kill_epoch() };
    for (key, mode) in claims(after) {
        assert_eq!(run_facts(key).await?, None, "{mode:?}: a start that decided after the kill is a new decision");
    }
    Ok(())
}

#[tokio::test]
async fn the_halt_fact_runs_before_the_tasks_own_facts_and_a_workerless_row_has_none() -> TestResult {
    let w = world("halt-order").await?;
    let b = &w.builder.0;
    w.merges.start("t1", "op9");
    w.pause.pause("global");
    let held = Admission { pause_exempt: false, decided_at: b.kill_epoch() };
    let refused = run_facts(b.resume(&worker("w1", Some("t1"), Some("m1")), held)).await?.ok_or("refused")?;
    assert_eq!(refused.kind, ClaimRefusal::Paused, "the pause is named before the merge in flight");
    let parentless = run_facts(b.resume(&worker("w2", None, None), held)).await?;
    assert_eq!(parentless.map(|refused| refused.kind), Some(ClaimRefusal::Paused), "a worker with no manager answers to the global scope");
    w.pause.resume("global");
    w.pause.pause("m1");
    let others = run_facts(b.resume(&worker("w2", None, None), held)).await?;
    assert_eq!(others, None, "a manager's own scope holds only that manager's workers");
    let manager = b.resume(&fixture("m1", Some("manager"), None, None), held);
    assert!(manager.facts.is_none(), "a manager's row is no worker start: neither the pause nor a kill-all reaches it");
    Ok(())
}

#[tokio::test]
async fn a_merge_in_flight_refuses_each_path_with_that_paths_own_text() -> TestResult {
    let w = world("merge").await?;
    w.merges.start("t1", "op9");
    let resumed = worker("w1", Some("t1"), Some("m1"));
    let cases = [
        (
            w.builder.resume(&resumed),
            "cannot resume this worker: its task has a merge for this task in flight [op op9]; resume after it settles",
        ),
        (w.builder.worker_resume(&resumed, 3), "a merge or gate for that worker's task is in flight; retry after it settles"),
        (
            w.builder.park_wake(&resumed, 3),
            "cannot resume this worker: its task has a merge for this task in flight [op op9]; resume after it settles",
        ),
        (
            w.builder.spawn(Some("t1"), "m1", 3),
            "worker_spawn taskId 't1' has a merge for this task in flight [op op9]; re-spawn after it settles",
        ),
        (
            w.builder.recycle(&resumed),
            "worker_recycle: taskId 't1' has a merge for this task in flight [op op9]; re-spawn after it settles",
        ),
    ];
    for (key, text) in cases {
        let refused = run_facts(key).await?.ok_or("no refusal")?;
        assert_eq!(refused.message(), text);
        assert!(refused.transient, "a merge settles");
    }
    Ok(())
}

#[tokio::test]
async fn a_task_with_no_merge_in_flight_passes_every_fact() -> TestResult {
    let w = world("no-merge").await?;
    w.merges.start("other", "op1");
    let resumed = worker("w1", Some("t1"), Some("m1"));
    assert_eq!(run_facts(w.builder.resume(&resumed)).await?, None);
    assert_eq!(run_facts(w.builder.spawn(Some("t1"), "m1", 3)).await?, None);
    assert_eq!(run_facts(w.builder.recycle(&resumed)).await?, None);
    Ok(())
}

#[tokio::test]
async fn a_parked_worker_refuses_a_spawn_and_a_recycle_but_never_a_resume() -> TestResult {
    let w = world("parked").await?;
    park(&w.store, "parked-w", "t1").await?;
    let spawn = run_facts(w.builder.spawn(Some("t1"), "m1", 3)).await?.ok_or("a parked worker must refuse a spawn")?;
    assert_eq!(spawn.kind, ClaimRefusal::Parked);
    assert_eq!(spawn.message(), "worker_spawn taskId 't1' has a PARKED worker (parked-w); worker_unpark or worker_stop it first");
    assert!(!spawn.transient, "a park is durable");
    let other = worker("other", Some("t1"), Some("m1"));
    let recycle = run_facts(w.builder.recycle(&other)).await?.ok_or("a parked worker must refuse a recycle")?;
    assert_eq!(recycle.message(), "worker_recycle: taskId 't1' has a PARKED worker (parked-w); worker_unpark or worker_stop it first");
    let parked_row = worker("parked-w", Some("t1"), Some("m1"));
    assert_eq!(run_facts(w.builder.resume(&parked_row)).await?, None, "a resume is the parked row itself");
    assert_eq!(run_facts(w.builder.worker_resume(&parked_row, 3)).await?, None);
    assert_eq!(run_facts(w.builder.park_wake(&parked_row, 3)).await?, None);
    Ok(())
}

#[tokio::test]
async fn a_live_gate_refuses_a_managers_resume_even_for_a_taskless_worker_but_never_a_park_wake() -> TestResult {
    let w = world("gate").await?;
    w.merges.gate("w1", "gate-op");
    let expected = "a merge or gate for that worker's task is in flight; retry after it settles";
    for session in [worker("w1", Some("t1"), Some("m1")), worker("w1", None, Some("m1"))] {
        let refused = run_facts(w.builder.worker_resume(&session, 3)).await?.ok_or("a live gate must refuse worker_resume")?;
        assert_eq!(refused.message(), expected);
        assert!(refused.transient, "a gate settles");
        assert_eq!(run_facts(w.builder.park_wake(&session, 3)).await?, None, "the reference's park wake takes no session-gate fact");
        assert_eq!(run_facts(w.builder.resume(&session)).await?, None, "nor a plain resume");
    }
    assert_eq!(
        run_facts(w.builder.worker_resume(&worker("w2", None, Some("m1")), 3)).await?,
        None,
        "another session's gate is no fact here"
    );
    Ok(())
}

#[tokio::test]
async fn a_tracker_that_cannot_be_read_refuses_every_start_instead_of_passing_it() -> TestResult {
    let w = world("tracker-unreadable").await?;
    w.merges.unreadable.store(true, Ordering::SeqCst);
    let row = worker("w1", Some("t1"), Some("m1"));
    let keys = [
        w.builder.resume(&row),
        w.builder.worker_resume(&row, 3),
        w.builder.park_wake(&row, 3),
        w.builder.spawn(Some("t1"), "m1", 3),
        w.builder.recycle(&row),
        w.builder.worker_resume(&worker("w2", None, Some("m1")), 3),
    ];
    for key in keys {
        let mode = key.mode;
        let refused = run_facts(key).await?.ok_or("an unreadable tracker must refuse")?;
        assert_eq!(refused.kind, ClaimRefusal::FactsUnavailable, "{mode:?}");
        assert!(refused.transient, "{mode:?}: a later read can succeed");
    }
    Ok(())
}

#[tokio::test]
async fn a_recycle_of_the_parked_worker_itself_is_not_refused_by_it() -> TestResult {
    let w = world("parked-self").await?;
    park(&w.store, "parked-w", "t1").await?;
    assert_eq!(run_facts(w.builder.recycle(&worker("parked-w", Some("t1"), Some("m1")))).await?, None);
    Ok(())
}

#[tokio::test]
async fn a_merge_is_judged_before_a_parked_worker() -> TestResult {
    let w = world("order").await?;
    park(&w.store, "parked-w", "t1").await?;
    w.merges.start("t1", "op9");
    let refused = run_facts(w.builder.spawn(Some("t1"), "m1", 3)).await?.ok_or("no refusal")?;
    assert!(matches!(refused.kind, ClaimRefusal::MergeInFlight { .. }), "{refused:?}");
    Ok(())
}

#[tokio::test]
async fn a_store_that_cannot_answer_refuses_the_start_instead_of_passing_it() -> TestResult {
    let w = world("unreadable").await?;
    w.store.call(|conn| Ok(conn.execute_batch("DROP TABLE orchestration_events")?)).await?;
    let refused = run_facts(w.builder.spawn(Some("t1"), "m1", 3)).await?.ok_or("an unreadable fact must refuse")?;
    assert_eq!(refused.kind, ClaimRefusal::FactsUnavailable);
    let recycled = run_facts(w.builder.recycle(&worker("old", Some("t1"), Some("m1")))).await?.ok_or("an unreadable fact must refuse")?;
    assert_eq!(recycled.kind, ClaimRefusal::FactsUnavailable);
    Ok(())
}

fn spec() -> SpawnSpec {
    SpawnSpec::new("engine", ".")
}

async fn start(registry: &SessionRegistry, id: &str, key: ClaimKey) -> Result<(), StartError> {
    let backend: Arc<dyn PtyBackend> = Arc::new(FakeBackend::new());
    match registry.start_with(id, key, backend, SessionConfig::default(), |_| Ok::<_, Infallible>(spec())).await {
        Ok(_) => Ok(()),
        Err(StartWithError::Start(error)) => Err(error),
        Err(StartWithError::Prepare(never)) => match never {},
    }
}

fn refusal(result: Result<(), StartError>) -> TestResult<ClaimRefused> {
    match result {
        Err(StartError::Refused(refused)) => Ok(refused),
        other => Err(format!("expected a refusal, got {other:?}").into()),
    }
}

#[tokio::test]
async fn a_resume_beside_a_live_holder_is_refused_with_the_text_the_routes_answer_409_for() -> TestResult {
    let w = world("live-holder").await?;
    let registry = SessionRegistry::new(Arc::new(Quiet));
    start(&registry, "live", w.builder.spawn(Some("t1"), "m1", 3)).await?;
    let refused = refusal(start(&registry, "stopped", w.builder.resume(&worker("stopped", Some("t1"), Some("m1")))).await)?;
    assert_eq!(
        refused.message(),
        "cannot resume this worker: its task already has a live worker (live); stop or recycle it before resuming"
    );
    assert!(loom_session::is_resume_refusal(&refused.message()));
    Ok(())
}

#[tokio::test]
async fn a_resume_through_the_registry_runs_its_merge_fact() -> TestResult {
    let w = world("registry-merge").await?;
    let registry = SessionRegistry::new(Arc::new(Quiet));
    w.merges.start("t1", "op9");
    let refused = refusal(start(&registry, "stopped", w.builder.resume(&worker("stopped", Some("t1"), Some("m1")))).await)?;
    assert!(matches!(refused.kind, ClaimRefusal::MergeInFlight { .. }), "{refused:?}");
    assert!(!registry.is_live_or_starting("stopped"), "a refused start gives its id back");
    Ok(())
}

/// The parked read runs `Handle::block_on` on the registry's blocking thread. It waits on a oneshot the DB thread answers, which needs no runtime
/// worker, so it cannot starve itself on either flavour; both are run through `start_with`.
async fn a_parked_worker_refuses_a_spawn_through_the_registry(tag: &str) -> TestResult {
    let w = world(tag).await?;
    let registry = SessionRegistry::new(Arc::new(Quiet));
    park(&w.store, "parked-w", "t1").await?;
    let refused = refusal(start(&registry, "new", w.builder.spawn(Some("t1"), "m1", 3)).await)?;
    assert_eq!(refused.kind, ClaimRefusal::Parked);
    assert_eq!(refused.holder.as_deref(), Some("parked-w"));
    assert!(!registry.is_live_or_starting("new"), "a refused start gives its id back");
    start(&registry, "other-task", w.builder.spawn(Some("t2"), "m1", 3)).await?;
    Ok(())
}

#[tokio::test]
async fn the_parked_read_through_the_registry_works_on_a_current_thread_runtime() -> TestResult {
    a_parked_worker_refuses_a_spawn_through_the_registry("parked-ct").await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_parked_read_through_the_registry_works_on_a_multi_thread_runtime() -> TestResult {
    a_parked_worker_refuses_a_spawn_through_the_registry("parked-mt").await
}

#[tokio::test]
async fn a_resumed_worker_counts_against_its_own_managers_cap() -> TestResult {
    let w = world("seat").await?;
    let registry = SessionRegistry::new(Arc::new(Quiet));
    start(&registry, "resumed", w.builder.resume(&worker("resumed", Some("t1"), Some("m1")))).await?;
    let refused = refusal(start(&registry, "next", w.builder.spawn(Some("t2"), "m1", 1)).await)?;
    assert_eq!(refused.kind, ClaimRefusal::CapFull { cap: 1 }, "the resumed worker is m1's seat");
    start(&registry, "elsewhere", w.builder.spawn(Some("t3"), "m2", 1)).await?;
    Ok(())
}

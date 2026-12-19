//! The resume service over a real store, a real registry and the real prepare step, with a recording pty backend and named transcript answers.

#![allow(clippy::disallowed_methods, reason = "a test makes and reads its own temp files synchronously")]

use std::ffi::OsString;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use loom_contract::session::Session;
use loom_gateway::project_validate::probe::RealProbe;
use loom_mcp::TokenCheck;
use loom_pty::fake::FakeBackend;
use loom_pty::{PtyBackend, PtyChild, PtyError, SpawnSpec};
use loom_session::{ExitRecord, RecordFuture, SessionRecorder, SessionRegistry, StartError};
use loom_store::{EventInput, Store};
use tokio::runtime::Handle;

use super::*;
use crate::deploy_staleness::StalenessSource;
use crate::mcp_tokens::McpTokens;
use crate::orchestration::Orchestration;
use crate::spawn::claim::NoMerges;
use crate::spawn::prepare::tests::{ctx, Fx};
use crate::spawn::run_end::{LateRegistry, RunEndRecorder};
use crate::spawn::runs::SessionRuns;

/// An exit recorder that counts the exit writes that reached it and holds each while the test holds `gate`: the exit window of the reference,
/// where a run is dead and its exit write is in flight.
struct ExitGate {
    gate: Arc<tokio::sync::Mutex<()>>,
    entered: Arc<std::sync::atomic::AtomicUsize>,
    /// The production store recorder's edges, so a turn of a resumed session reaches the column as it does in the daemon.
    edges: crate::session_recorder::StoreRecorder,
}

impl SessionRecorder for ExitGate {
    fn record_busy(&self, session_id: &str, busy: bool) {
        self.edges.record_busy(session_id, busy);
    }

    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        let (gate, entered) = (Arc::clone(&self.gate), Arc::clone(&self.entered));
        Box::pin(async move {
            entered.fetch_add(1, Ordering::SeqCst);
            drop(gate.lock().await);
            Ok(())
        })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: loom_session::SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

/// What a spawn was given that carries the session's MCP credential: the mcp-config text (read while its file still exists) and the child's environment.
struct SpawnedMcp {
    config: String,
    env: Vec<(String, String)>,
}

/// A backend that remembers the arguments of every spawn, fails them on request, and holds each spawn while `held` is set.
struct Recording {
    fake: Arc<FakeBackend>,
    args: Mutex<Vec<Vec<String>>>,
    mcp: Mutex<Vec<SpawnedMcp>>,
    fail: AtomicBool,
    held: Mutex<bool>,
    release: std::sync::Condvar,
}

impl Recording {
    fn hold(&self) {
        *self.held.lock().unwrap() = true;
    }

    fn open(&self) {
        *self.held.lock().unwrap() = false;
        self.release.notify_all();
    }
}

impl PtyBackend for Recording {
    fn spawn(&self, spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        self.args.lock().unwrap().push(spec.args.clone());
        let at = spec.args.iter().position(|arg| arg == "--mcp-config").expect("an --mcp-config argument");
        let value = &spec.args[at + 1];
        let config = if value.starts_with('{') { value.clone() } else { std::fs::read_to_string(value).expect("the file exists at spawn") };
        self.mcp.lock().unwrap().push(SpawnedMcp { config, env: spec.env.clone() });
        drop(self.release.wait_while(self.held.lock().unwrap(), |held| *held).unwrap());
        if self.fail.load(Ordering::SeqCst) {
            return Err(PtyError::Spawn("refused for the test".into()));
        }
        self.fake.spawn(spec)
    }
}

/// Probe answers a test sets: both facts hold unless it says otherwise.
struct Answers {
    transcript: AtomicBool,
    cwd: AtomicBool,
    panics: AtomicBool,
    held: Mutex<bool>,
    release: std::sync::Condvar,
    entered: std::sync::atomic::AtomicUsize,
}

impl Answers {
    fn hold(&self) {
        *self.held.lock().unwrap() = true;
    }

    fn open(&self) {
        *self.held.lock().unwrap() = false;
        self.release.notify_all();
    }
}

impl Probes for Answers {
    fn transcript_exists(&self, _: &str) -> bool {
        assert!(!self.panics.load(Ordering::SeqCst), "the probe fails for the test");
        self.entered.fetch_add(1, Ordering::SeqCst);
        drop(self.release.wait_while(self.held.lock().unwrap(), |held| *held).unwrap());
        self.transcript.load(Ordering::SeqCst)
    }

    fn cwd_exists(&self, _: &str) -> bool {
        self.cwd.load(Ordering::SeqCst)
    }
}

/// Opens the probe's hold when dropped, so a test that fails while the probe is held fails instead of hanging its blocking thread.
struct OpenOnDrop(Arc<Answers>);

impl Drop for OpenOnDrop {
    fn drop(&mut self) {
        self.0.open();
    }
}

struct Rig {
    svc: ResumeService,
    store: Store,
    fx: Arc<Fx>,
    backend: Arc<Recording>,
    answers: Arc<Answers>,
    exit_gate: Arc<tokio::sync::Mutex<()>>,
    exits_entered: Arc<std::sync::atomic::AtomicUsize>,
    tokens: McpTokens,
    /// The production nudge sink over this rig's store and registry, with no wait for an MCP: what a settle or a reattempt sends goes through it.
    nudges: Arc<crate::nudge::DurableNudges>,
    /// The latch the claim builder reads: a test pauses or kills through it.
    pause: Arc<loom_gateway::PauseLatch>,
    /// The owner of that latch, and the maker of every other consumer of it a test builds.
    orchestration: Orchestration,
    env: Env,
}

async fn rig_in(name: &str, vars: &[(&str, &str)], reserved: bool) -> Rig {
    rig_with(name, vars, reserved, Arc::new(crate::deploy_staleness::Packaged)).await
}

async fn rig_with(name: &str, vars: &[(&str, &str)], reserved: bool, staleness: Arc<dyn StalenessSource>) -> Rig {
    let fx = Arc::new(Fx::new(name));
    std::fs::write(fx.claude_bin(), "").unwrap();
    let store = Store::boot(&fx.loom_home).await.unwrap();
    let (cwd, reserved) = (fx.cwd.to_string_lossy().into_owned(), i32::from(reserved));
    store
        .call(move |conn| {
            Ok(conn.execute_batch(&format!(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at, reserved) VALUES ('p', 'p', '{}', '/v', '2026-01-01T00:00:00.000Z', {reserved});
                 INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');",
                cwd.replace('\'', "''")
            ))?)
        })
        .await
        .unwrap();
    let mut env_vars: Vec<(OsString, OsString)> =
        vec![("LOOM_HOME".into(), fx.loom_home.clone().into_os_string()), ("LOOM_CLAUDE_BIN".into(), fx.claude_bin().into_os_string())];
    env_vars.extend(vars.iter().map(|(k, v)| (OsString::from(*k), OsString::from(*v))));
    let env = Env::from_vars(env_vars, Some(fx.claude_home.clone())).unwrap();
    let runs = Arc::new(SessionRuns::default());
    let late: LateRegistry = Arc::new(OnceLock::new());
    let exit_gate = Arc::new(tokio::sync::Mutex::new(()));
    let exits_entered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let exits = ExitGate {
        gate: Arc::clone(&exit_gate),
        entered: Arc::clone(&exits_entered),
        edges: crate::session_recorder::StoreRecorder::new(store.clone()),
    };
    let recorder: Arc<dyn SessionRecorder> = Arc::new(RunEndRecorder::new(Arc::new(exits), Arc::clone(&runs), Arc::clone(&late)));
    let registry = SessionRegistry::new(recorder);
    late.set(registry.downgrade()).ok();
    let backend = Arc::new(Recording {
        fake: Arc::new(FakeBackend::new()),
        args: Mutex::new(Vec::new()),
        mcp: Mutex::new(Vec::new()),
        fail: AtomicBool::new(false),
        held: Mutex::new(false),
        release: std::sync::Condvar::new(),
    });
    let tokens = McpTokens::new(Arc::clone(&runs), false, &fx.loom_home.join("slice-mcp-tokens.json"));
    let start = Arc::new(StartCtx::new(registry, backend.clone(), ctx(&fx), runs, store.clone()));
    let sources = Arc::new(SpawnSources::new(&env, &store).with_hook_assets(fx.assets.clone()));
    let orchestration = Orchestration::with_check(&env, store.clone(), Handle::current(), crate::usage::open_check());
    let pause = orchestration.pause();
    let claims = orchestration.claims(store.clone(), Handle::current(), Arc::new(NoMerges));
    let answers = Arc::new(Answers {
        transcript: AtomicBool::new(true),
        cwd: AtomicBool::new(true),
        panics: AtomicBool::new(false),
        held: Mutex::new(false),
        release: std::sync::Condvar::new(),
        entered: std::sync::atomic::AtomicUsize::new(0),
    });
    let svc =
        ResumeService::new(store.clone(), start, sources, claims, Arc::new(RealProbe), env.clone(), staleness).with_probes(answers.clone());
    let nudges = Arc::new(
        crate::nudge::DurableNudges::new(store.clone(), svc.inner.start.registry().clone()).with_bound(std::time::Duration::from_millis(1)),
    );
    Rig { svc, store, fx, backend, answers, exit_gate, exits_entered, tokens, nudges, pause, orchestration, env }
}

async fn rig(name: &str) -> Rig {
    rig_in(name, &[], false).await
}

fn row(rig: &Rig, id: &str, role: Option<&str>) -> Session {
    Session {
        id: id.to_owned(),
        project_id: "p".to_owned(),
        agent_id: "a".to_owned(),
        engine_session_id: Some("eng-1".to_owned()),
        title: None,
        reached_ready_at: None,
        cwd: rig.fx.cwd.to_string_lossy().into_owned(),
        process_state: "exited".to_owned(),
        resumability: "resumable".to_owned(),
        busy: true,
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

async fn seed(rig: &Rig, session: Session) {
    rig.store.session_insert(session).await.unwrap();
}

async fn get(rig: &Rig, id: &str) -> Session {
    rig.store.session_get(id.to_owned()).await.unwrap().expect("the row")
}

async fn events(rig: &Rig, kind: &str) -> usize {
    rig.store.events_since(0, 1000).await.unwrap().iter().filter(|row| row.event.kind == kind).count()
}

fn human() -> ResumeOpts {
    ResumeOpts { allow_superseded: true, ..ResumeOpts::default() }
}

fn auto() -> ResumeOpts {
    ResumeOpts::default()
}

fn message(error: &ResumeError) -> String {
    error.to_string()
}

#[tokio::test]
async fn an_unknown_session_is_not_found() {
    let rig = rig("resume-404").await;
    let error = rig.svc.resume("ghost", human()).await.expect_err("refused");
    assert!(matches!(error, ResumeError::NotFound), "{error:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);
}

#[tokio::test]
async fn a_resume_flips_the_row_live_spawns_with_the_engine_id_and_clears_what_it_must() {
    let rig = rig("resume-happy").await;
    let mut dead = row(&rig, "s1", Some("worker"));
    dead.resumability = "dead".to_owned();
    seed(&rig, dead).await;
    rig.store.session_set_rate_limit_bailed_at("s1".to_owned(), Some("2026-01-01T00:00:00.000Z".to_owned())).await.unwrap();
    assert!(get(&rig, "s1").await.rate_limit_bailed_at.is_some(), "the marker is really there before the resume");
    rig.store.session_archive("s1".to_owned(), Some("2026-02-02T00:00:00.000Z".to_owned())).await.unwrap();
    let resumed = rig.svc.resume("s1", human()).await.unwrap();
    assert_eq!((resumed.process_state.as_str(), resumed.busy), ("live", false));
    assert_eq!(get(&rig, "s1").await.rate_limit_bailed_at, None, "a fresh process starts clean of its last episode's bail marker");
    let stored = get(&rig, "s1").await;
    assert_eq!(
        (stored.process_state.as_str(), stored.busy, stored.archived_at, stored.resumability.as_str()),
        ("live", false, None, "resumable")
    );
    let args = rig.backend.args.lock().unwrap().clone();
    assert_eq!(args.len(), 1);
    let at = args[0].iter().position(|arg| arg == "--resume").expect("--resume");
    assert_eq!(args[0][at + 1], "eng-1");
}

#[tokio::test]
async fn a_session_that_is_already_live_is_returned_without_a_second_spawn() {
    let rig = rig("resume-alive").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.svc.resume("s1", human()).await.unwrap();
    let again = rig.svc.resume("s1", human()).await.unwrap();
    assert_eq!(again.id, "s1");
    assert_eq!(rig.backend.fake.spawns(), 1, "no second pty");
}

#[tokio::test]
async fn a_session_with_no_engine_id_is_refused_and_not_stamped_dead() {
    let rig = rig("resume-noengine").await;
    let mut session = row(&rig, "s1", Some("worker"));
    session.engine_session_id = None;
    seed(&rig, session).await;
    let error = rig.svc.resume("s1", human()).await.expect_err("refused");
    assert_eq!(message(&error), "session has no engine id to resume");
    assert_eq!(get(&rig, "s1").await.resumability, "resumable");
}

#[tokio::test]
async fn a_missing_transcript_stamps_the_row_dead() {
    let rig = rig("resume-notranscript").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.answers.transcript.store(false, Ordering::SeqCst);
    let error = rig.svc.resume("s1", human()).await.expect_err("refused");
    assert_eq!(message(&error), "session is no longer resumable (engine transcript missing)");
    assert_eq!(get(&rig, "s1").await.resumability, "dead");
}

#[tokio::test]
async fn a_missing_working_directory_stamps_the_row_dead() {
    let rig = rig("resume-nocwd").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.answers.cwd.store(false, Ordering::SeqCst);
    let error = rig.svc.resume("s1", human()).await.expect_err("refused");
    assert_eq!(message(&error), "session is no longer resumable (worktree/cwd missing)");
    assert_eq!(get(&rig, "s1").await.resumability, "dead");
    assert_eq!(rig.backend.fake.spawns(), 0);
}

#[tokio::test]
async fn a_recycled_session_is_refused_to_an_automatic_caller_and_resumed_for_a_human() {
    let rig = rig("resume-recycled").await;
    seed(&rig, row(&rig, "w1", Some("worker"))).await;
    let mut successor = row(&rig, "w2", Some("worker"));
    successor.recycled_from = Some("w1".to_owned());
    seed(&rig, successor).await;
    let error = rig.svc.resume("w1", auto()).await.expect_err("refused");
    assert!(matches!(error, ResumeError::Recycled), "{error:?}");
    assert_eq!(rig.backend.fake.spawns(), 0);
    rig.svc.resume("w1", human()).await.unwrap();
    assert_eq!(rig.backend.fake.spawns(), 1);
}

#[tokio::test]
async fn a_retired_recycle_successor_is_resumed_by_a_human_only() {
    let rig = rig("resume-successor-retired").await;
    seed(&rig, row(&rig, "w1", Some("worker"))).await;
    let marker = EventInput {
        manager_session_id: "m1".to_owned(),
        kind: "recycle_successor_retired".to_owned(),
        worker_session_id: Some("w1".to_owned()),
        ..EventInput::default()
    };
    rig.store.event_append(marker).await.unwrap();
    let error = rig.svc.resume("w1", auto()).await.expect_err("refused");
    assert!(matches!(error, ResumeError::SuccessorRetired), "{error:?}");
    rig.svc.resume("w1", human()).await.unwrap();
}

#[tokio::test]
async fn a_retired_worker_needs_a_human_who_then_files_the_lift_only_after_the_spawn() {
    let rig = rig("resume-retired").await;
    seed(&rig, row(&rig, "w1", Some("worker"))).await;
    let retired = EventInput {
        manager_session_id: "m1".to_owned(),
        kind: "worker_retired".to_owned(),
        worker_session_id: Some("w1".to_owned()),
        ..EventInput::default()
    };
    rig.store.event_append(retired).await.unwrap();
    let error = rig.svc.resume("w1", auto()).await.expect_err("refused");
    assert!(matches!(error, ResumeError::WorkerRetired), "{error:?}");
    assert_eq!(events(&rig, "worker_retirement_lifted").await, 0);
    rig.backend.fail.store(true, Ordering::SeqCst);
    assert!(rig.svc.resume("w1", human()).await.is_err());
    assert_eq!(events(&rig, "worker_retirement_lifted").await, 0, "a failed resume re-arms nothing");
    rig.backend.fail.store(false, Ordering::SeqCst);
    rig.svc.resume("w1", human()).await.unwrap();
    assert_eq!(events(&rig, "worker_retirement_lifted").await, 1);
}

#[tokio::test]
async fn a_manager_in_a_barred_project_is_refused_and_the_refusal_is_filed() {
    let rig = rig_in("resume-barred", &[], true).await;
    seed(&rig, row(&rig, "m1", Some("manager"))).await;
    let error = rig.svc.resume("m1", human()).await.expect_err("refused");
    assert!(matches!(error, ResumeError::ManagerBarred), "{error:?}");
    assert_eq!(message(&error), MANAGER_SESSION_BARRED);
    assert_eq!(events(&rig, "manager_session_barred").await, 1);
    assert_eq!(get(&rig, "m1").await.process_state, "exited", "nothing was written");
}

#[tokio::test]
async fn a_second_live_manager_of_the_agent_is_refused_naming_the_holder() {
    let rig = rig("resume-second-manager").await;
    seed(&rig, row(&rig, "m1", Some("manager"))).await;
    seed(&rig, row(&rig, "m2", Some("manager"))).await;
    rig.svc.resume("m2", human()).await.unwrap();
    let error = rig.svc.resume("m1", human()).await.expect_err("refused");
    assert!(matches!(&error, ResumeError::SecondLiveManager { holder } if holder == "m2"), "{error:?}");
    assert!(message(&error).contains("(m2)"));
    assert_eq!(rig.backend.fake.spawns(), 1);
}

/// Decision af165ec7: the halted half of a recycle may run beside its predecessor, one hop only, and a third manager is still refused.
#[tokio::test]
async fn the_halted_partner_of_a_recycle_may_run_beside_its_predecessor_but_not_a_third_manager() {
    let rig = rig("resume-halted-partner").await;
    seed(&rig, row(&rig, "m1", Some("manager"))).await;
    let mut successor = row(&rig, "m2", Some("manager"));
    (successor.gen, successor.recycled_from) = (1, Some("m1".to_owned()));
    seed(&rig, successor).await;
    seed(&rig, row(&rig, "m3", Some("manager"))).await;
    let halted = EventInput {
        manager_session_id: "m2".to_owned(),
        kind: "recycle_ownership_transfer_failed".to_owned(),
        detail: serde_json::json!({ "gen": 1 }),
        worker_session_id: Some("m1".to_owned()),
        ..EventInput::default()
    };
    rig.store.event_append(halted).await.unwrap();
    rig.svc.resume("m2", human()).await.unwrap();
    rig.svc.resume("m1", auto()).await.expect("the predecessor of a halted recycle resumes beside its successor");
    assert_eq!(rig.backend.fake.spawns(), 2);
    let error = rig.svc.resume("m3", human()).await.expect_err("a third manager is refused");
    assert!(matches!(error, ResumeError::SecondLiveManager { .. }), "{error:?}");
}

#[tokio::test]
async fn a_second_live_setup_session_of_the_agent_is_refused() {
    let rig = rig("resume-setup").await;
    seed(&rig, row(&rig, "s1", Some("setup"))).await;
    seed(&rig, row(&rig, "s2", Some("setup"))).await;
    rig.svc.resume("s2", human()).await.unwrap();
    let error = rig.svc.resume("s1", human()).await.expect_err("refused");
    assert!(matches!(error, ResumeError::SetupSibling), "{error:?}");
    assert_eq!(message(&error), SETUP_SESSION_RESUME_BARRED);
}

#[tokio::test]
async fn a_platform_session_of_an_agent_that_is_not_the_lead_is_refused_off_a_dev_install() {
    let rig = rig("resume-platform").await;
    seed(&rig, row(&rig, "l1", Some("platform"))).await;
    let error = rig.svc.resume("l1", human()).await.expect_err("refused");
    assert!(matches!(error, ResumeError::PlatformNotSanctioned), "{error:?}");
    let dev = rig_in("resume-platform-dev", &[("LOOM_DEV", "1")], false).await;
    seed(&dev, row(&dev, "l1", Some("platform"))).await;
    dev.svc.resume("l1", human()).await.unwrap();
}

#[tokio::test]
async fn a_worker_whose_task_is_held_by_a_live_worker_is_refused_and_its_row_is_untouched() {
    let rig = rig("resume-claim").await;
    let mut first = row(&rig, "w1", Some("worker"));
    first.task_id = Some("t1".to_owned());
    let mut second = row(&rig, "w2", Some("worker"));
    second.task_id = Some("t1".to_owned());
    seed(&rig, first).await;
    seed(&rig, second).await;
    rig.store.session_archive("w2".to_owned(), Some("2026-02-02T00:00:00.000Z".to_owned())).await.unwrap();
    rig.svc.resume("w1", human()).await.unwrap();
    let error = rig.svc.resume("w2", human()).await.expect_err("refused");
    assert!(matches!(error, ResumeError::Claim(_)), "{error:?}");
    assert!(loom_session::is_resume_refusal(&message(&error)), "{}", message(&error));
    let kept = get(&rig, "w2").await;
    assert_eq!(
        (kept.process_state.as_str(), kept.archived_at.as_deref(), kept.last_error),
        ("exited", Some("2026-02-02T00:00:00.000Z"), None),
        "a refused claim puts the row back exactly as it was"
    );
}

#[tokio::test]
async fn a_codex_or_assistant_row_is_refused_before_anything_is_written() {
    let rig = rig("resume-rows").await;
    rig.answers.transcript.store(false, Ordering::SeqCst);
    let mut codex = row(&rig, "c1", Some("worker"));
    codex.harness = Some("codex".to_owned());
    seed(&rig, codex).await;
    seed(&rig, row(&rig, "a1", Some("assistant"))).await;
    for id in ["c1", "a1"] {
        let error = rig.svc.resume(id, human()).await.expect_err("refused");
        assert!(matches!(error, ResumeError::Resolve(_)), "{error:?}");
        assert!(matches!(error.into_failure(), ResumeFailure::Refusal(_)));
        let kept = get(&rig, id).await;
        assert_eq!((kept.process_state.as_str(), kept.resumability.as_str()), ("exited", "resumable"), "{id} is not stamped dead");
    }
    assert_eq!(rig.backend.fake.spawns(), 0);
}

#[tokio::test]
async fn a_failed_spawn_leaves_the_row_exited_with_the_error_and_archived_again() {
    let rig = rig("resume-spawn-fails").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.store.session_archive("s1".to_owned(), Some("2026-02-02T00:00:00.000Z".to_owned())).await.unwrap();
    rig.backend.fail.store(true, Ordering::SeqCst);
    let error = rig.svc.resume("s1", human()).await.expect_err("fails");
    assert!(matches!(error, ResumeError::Start(StartError::Spawn(_))), "{error:?}");
    let kept = get(&rig, "s1").await;
    assert_eq!(kept.process_state, "exited");
    assert!(kept.last_error.is_some_and(|text| text.starts_with("session spawn failed before it could start: ")));
    assert!(kept.archived_at.is_some(), "it was archived before, so it is archived again");
}

#[tokio::test]
async fn a_failed_spawn_of_a_session_that_was_not_archived_does_not_archive_it() {
    let rig = rig("resume-spawn-fails-live-rail").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.backend.fail.store(true, Ordering::SeqCst);
    assert!(rig.svc.resume("s1", human()).await.is_err());
    assert_eq!(get(&rig, "s1").await.archived_at, None);
}

#[tokio::test]
async fn a_restore_of_a_dead_session_only_shows_it_again() {
    let rig = rig("restore-dead").await;
    let mut dead = row(&rig, "s1", Some("worker"));
    dead.resumability = "dead".to_owned();
    seed(&rig, dead).await;
    rig.store.session_archive("s1".to_owned(), Some("2026-02-02T00:00:00.000Z".to_owned())).await.unwrap();
    rig.svc.restore("s1").await.unwrap();
    let kept = get(&rig, "s1").await;
    assert_eq!((kept.archived_at, kept.resumability.as_str(), kept.process_state.as_str()), (None, "dead", "exited"));
    assert_eq!(rig.backend.fake.spawns(), 0);
}

#[tokio::test]
async fn a_restore_of_a_resumable_session_resumes_it_with_the_human_override() {
    let rig = rig("restore-resumable").await;
    seed(&rig, row(&rig, "w1", Some("worker"))).await;
    let mut successor = row(&rig, "w2", Some("worker"));
    successor.recycled_from = Some("w1".to_owned());
    seed(&rig, successor).await;
    rig.svc.restore("w1").await.unwrap();
    assert_eq!(get(&rig, "w1").await.process_state, "live");
    let error = rig.svc.restore("ghost").await.expect_err("refused");
    assert!(matches!(error, ResumeError::NotFound), "{error:?}");
}

#[tokio::test]
async fn the_service_answers_the_gateway_with_the_failure_each_error_maps_to() {
    let rig = rig("resume-control").await;
    let control: &dyn SessionControl = &rig.svc;
    assert_eq!(control.resume("ghost".to_owned()).await.err(), Some(ResumeFailure::NotFound));
    let mut none = row(&rig, "s1", Some("worker"));
    none.engine_session_id = None;
    seed(&rig, none).await;
    assert_eq!(control.restore("s1".to_owned()).await, Err(ResumeFailure::Refusal("session has no engine id to resume".to_owned())));
}

fn spawns_entered(rig: &Rig) -> usize {
    rig.backend.args.lock().unwrap().len()
}

/// The bound of every wait on an observable fact: it only caps how long a real failure takes to report on a loaded host.
const WAIT_BOUND: std::time::Duration = std::time::Duration::from_secs(20);

/// Waits for an observable condition, with a bound so a broken build fails instead of hanging.
async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let waited = tokio::time::timeout(WAIT_BOUND, async {
        while !done() {
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
    })
    .await;
    assert!(waited.is_ok(), "timed out waiting for {what}");
}

/// @decision 5e4b0230: one lock from the first check to the start's return.
#[tokio::test]
async fn two_concurrent_resumes_of_one_session_start_it_once_and_leave_the_row_live() {
    let rig = rig("resume-concurrent").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.store.session_archive("s1".to_owned(), Some("2026-02-02T00:00:00.000Z".to_owned())).await.unwrap();
    let (first, second) = tokio::join!(rig.svc.resume("s1", human()), rig.svc.resume("s1", human()));
    assert!(first.is_ok() && second.is_ok(), "{first:?} {second:?}");
    assert_eq!(rig.backend.fake.spawns(), 1);
    let stored = get(&rig, "s1").await;
    assert_eq!((stored.process_state.as_str(), stored.archived_at), ("live", None));
}

#[tokio::test]
async fn a_resume_that_arrives_while_the_first_is_still_starting_is_the_already_alive_no_op() {
    let rig = rig("resume-during-starting").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.backend.hold();
    let first = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume("s1", human()).await }
    });
    until("the first spawn to be in flight", || spawns_entered(&rig) == 1).await;
    let second = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume("s1", human()).await }
    });
    // Without the lock the second call finishes (refused by the registry) while the first is held; with it, it waits for the first.
    for _ in 0..100 {
        if second.is_finished() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    }
    rig.backend.open();
    let (first, second) = (first.await.unwrap(), second.await.unwrap());
    assert!(first.is_ok() && second.is_ok(), "{first:?} {second:?}");
    assert_eq!(rig.backend.fake.spawns(), 1);
    assert_eq!(get(&rig, "s1").await.process_state, "live", "the refused duplicate did not write the row exited");
}

#[tokio::test]
async fn a_resume_that_lost_the_lock_to_a_start_reports_already_live_and_the_one_that_started_reports_started() {
    let rig = rig("resume-outcome").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.backend.hold();
    let first = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume_outcome("s1", human()).await }
    });
    until("the first spawn to be in flight", || spawns_entered(&rig) == 1).await;
    let second = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume_outcome("s1", human()).await }
    });
    rig.backend.open();
    let (first, second) = (first.await.unwrap().unwrap(), second.await.unwrap().unwrap());
    assert!(matches!(first, Resumed::Started(_)), "{first:?}");
    assert!(matches!(second, Resumed::AlreadyLive(_)), "{second:?}");
    assert_eq!(rig.backend.fake.spawns(), 1);
}

#[tokio::test]
async fn two_managers_of_one_agent_resumed_together_start_exactly_one() {
    let rig = rig("resume-two-managers").await;
    seed(&rig, row(&rig, "m1", Some("manager"))).await;
    seed(&rig, row(&rig, "m2", Some("manager"))).await;
    let (a, b) = tokio::join!(rig.svc.resume("m1", human()), rig.svc.resume("m2", human()));
    assert_eq!(usize::from(a.is_ok()) + usize::from(b.is_ok()), 1, "{a:?} {b:?}");
    let refused = a.err().or(b.err()).expect("one is refused");
    assert!(matches!(refused, ResumeError::SecondLiveManager { .. }), "{refused:?}");
    assert_eq!(rig.backend.fake.spawns(), 1);
}

/// @decision 5e4b0230: a dropped caller must not leave a live-flipped row with nothing started, or skip what follows the start.
#[tokio::test]
async fn a_caller_that_is_dropped_after_the_flip_still_gets_its_session_started_and_its_bookkeeping_done() {
    let rig = rig("resume-dropped").await;
    let mut dead = row(&rig, "s1", Some("worker"));
    dead.resumability = "dead".to_owned();
    seed(&rig, dead).await;
    rig.store.session_archive("s1".to_owned(), Some("2026-02-02T00:00:00.000Z".to_owned())).await.unwrap();
    rig.backend.hold();
    let call = tokio::spawn({
        let svc = rig.svc.clone();
        async move { SessionControl::resume(&svc, "s1".to_owned()).await }
    });
    until("the spawn to be in flight", || spawns_entered(&rig) == 1).await;
    call.abort();
    rig.backend.open();
    let deadline = tokio::time::Instant::now() + WAIT_BOUND;
    while get(&rig, "s1").await.resumability != "resumable" {
        assert!(tokio::time::Instant::now() < deadline, "the bookkeeping after the start never ran");
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    }
    let stored = get(&rig, "s1").await;
    assert_eq!((stored.process_state.as_str(), stored.archived_at, stored.resumability.as_str()), ("live", None, "resumable"));
    assert_eq!(rig.backend.fake.spawns(), 1);
}

#[tokio::test]
async fn a_probe_that_panics_refuses_without_stamping_the_row_dead() {
    let rig = rig("resume-probe-panics").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.answers.panics.store(true, Ordering::SeqCst);
    let error = rig.svc.resume("s1", human()).await.expect_err("refused");
    assert!(matches!(error, ResumeError::ProbeFailed), "{error:?}");
    assert_eq!(get(&rig, "s1").await.resumability, "resumable");
}

/// A held id has another owner, who writes the row: a refusal there must not overwrite it.
#[tokio::test]
async fn a_start_refused_because_another_start_holds_the_id_does_not_write_the_row() {
    let rig = rig("resume-held-id").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    let session = get(&rig, "s1").await;
    rig.store.session_set_process_state("s1".to_owned(), "live".to_owned()).await.unwrap();
    for held in [StartError::Duplicate("s1".to_owned()), StartError::ExitPending("s1".to_owned())] {
        rig.svc.roll_back(&session, &ResumeError::Start(held), Door::Resume).await;
        let kept = get(&rig, "s1").await;
        assert_eq!((kept.process_state.as_str(), kept.last_error), ("live", None));
    }
}

/// The exit window: the run is dead and its exit write is in flight, so the registry still holds the id and the row still says `live`. A resume
/// there is the already-alive no-op (the reference asks for a live or starting row, then the registry); it must not flip, start or write anything.
/// @decision 5e4b0230 — the no-op asks `is_live_or_starting`, never `is_reachable`, which is false for a dead run in this window.
#[tokio::test]
async fn a_resume_inside_the_exit_window_is_the_already_alive_no_op_and_writes_nothing() {
    let rig = rig("resume-exit-window").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.svc.resume("s1", human()).await.unwrap();
    let before = get(&rig, "s1").await;
    let window = rig.exit_gate.lock().await;
    rig.backend.fake.handle(0).expect("the first spawn").exit(0);
    until("the exit write to be in flight", || rig.exits_entered.load(Ordering::SeqCst) == 1).await;
    let again = rig.svc.resume("s1", human()).await;
    assert!(again.is_ok(), "{again:?}");
    assert_eq!(rig.backend.fake.spawns(), 1, "no second pty");
    let after = get(&rig, "s1").await;
    assert_eq!(
        (after.process_state, after.busy, after.last_activity, after.archived_at, after.last_error),
        (before.process_state, before.busy, before.last_activity, before.archived_at, before.last_error),
        "the row is as the first resume left it"
    );
    drop(window);
}

/// A resume already past its checks when the daemon stops must not start a claude the daemon will never stop: the registry refuses it once
/// `end_all` has run, the row goes back as it was, and the store still closes.
#[tokio::test]
async fn a_resume_held_before_its_start_is_refused_once_the_daemon_is_stopping_and_the_store_closes() {
    let rig = rig("resume-after-drain").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    let before = get(&rig, "s1").await;
    rig.answers.hold();
    let _opens = OpenOnDrop(Arc::clone(&rig.answers));
    let resume = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume("s1", human()).await }
    });
    until("the resume to be held at its probe", || rig.answers.entered.load(Ordering::SeqCst) == 1).await;
    let hub = loom_gateway::FleetHub::new();
    let feed = loom_gateway::SessionFeed::new(hub.clone(), rig.store.clone(), Handle::current());
    let fleet = Arc::new(crate::fleet_signals::FleetSignals::new(hub, feed));
    let start = Arc::clone(&rig.svc.inner.start);
    let closing = tokio::spawn(crate::fleet_signals::end_sessions_then_close_store(
        start,
        fleet,
        rig.store.clone(),
        std::time::Duration::from_secs(30),
    ));
    until("the registry to stop admitting starts", || rig.svc.inner.start.registry().is_closed()).await;
    rig.answers.open();
    let refused = resume.await.unwrap().expect_err("the start is refused");
    assert!(matches!(refused, ResumeError::Start(StartError::Closed)), "{refused:?}");
    assert!(matches!(refused.into_failure(), ResumeFailure::Refusal(_)));
    assert_eq!(rig.backend.fake.spawns(), 0, "no claude was started");
    let kept = get(&rig, "s1").await;
    assert_eq!((kept.process_state, kept.archived_at, kept.last_error), (before.process_state, before.archived_at, before.last_error));
    drop(rig);
    assert!(closing.await.unwrap(), "the store closed: nothing started after the drain holds it");
}

/// The credential spawn `n` carried, read from what the spawn really received: the header of the loom-tasks mount, and on Windows the environment
/// variable its placeholder names.
fn spawned_token(rig: &Rig, n: usize) -> String {
    let spawns = rig.backend.mcp.lock().unwrap();
    let spawned = &spawns[n];
    let config: serde_json::Value = serde_json::from_str(&spawned.config).unwrap();
    let header = config["mcpServers"]["loom-tasks"]["headers"]["Authorization"].as_str().expect("a bearer header").to_owned();
    let in_env = spawned.env.iter().find(|(name, _)| name == "LOOM_MCP_TOKEN").map(|(_, value)| value.clone());
    if cfg!(windows) {
        assert_eq!(header, "Bearer ${LOOM_MCP_TOKEN}", "the header holds the placeholder where the token rides the environment");
        in_env.expect("the token rides the child's environment")
    } else {
        assert_eq!(in_env, None, "off Windows the token does not ride the environment");
        header.strip_prefix("Bearer ").expect("a bearer header").to_owned()
    }
}

#[tokio::test]
async fn a_resumed_session_carries_a_token_its_mounts_verify_until_its_exit_is_recorded() {
    let rig = rig("resume-mcp-token").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.svc.resume("s1", human()).await.unwrap();
    let token = spawned_token(&rig, 0);
    assert!(!token.is_empty());
    assert!(rig.tokens.verify("s1", &token), "the token the spawn carried is the one the mounts verify");
    assert!(!rig.tokens.verify("s1", &format!("{token}x")) && !rig.tokens.verify("s1", "") && !rig.tokens.verify("s2", &token));
    let window = rig.exit_gate.lock().await;
    rig.backend.fake.handle(0).expect("the first spawn").exit(0);
    until("the exit write to be in flight", || rig.exits_entered.load(Ordering::SeqCst) == 1).await;
    assert!(!rig.tokens.verify("s1", &token), "inside the exit window the token is already refused");
    drop(window);
}

#[tokio::test]
async fn a_second_resume_of_a_session_mints_its_own_token_and_the_first_stays_refused() {
    let rig = rig("resume-mcp-token-twice").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.svc.resume("s1", human()).await.unwrap();
    let first = spawned_token(&rig, 0);
    rig.backend.fake.handle(0).expect("the first spawn").exit(0);
    until("the first run to end", || !rig.tokens.verify("s1", &first)).await;
    until("the registry to forget the id", || !rig.svc.inner.start.registry().is_live_or_starting("s1")).await;
    rig.store.call(|conn| Ok(conn.execute_batch("UPDATE sessions SET process_state = 'exited', busy = 0 WHERE id = 's1'")?)).await.unwrap();
    rig.svc.resume("s1", human()).await.unwrap();
    let second = spawned_token(&rig, 1);
    assert_ne!(first, second, "every start mints its own");
    assert!(rig.tokens.verify("s1", &second) && !rig.tokens.verify("s1", &first));
}

#[tokio::test]
async fn a_resume_whose_spawn_fails_leaves_no_token_that_verifies() {
    let rig = rig("resume-mcp-token-failed").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    rig.backend.fail.store(true, Ordering::SeqCst);
    assert!(rig.svc.resume("s1", human()).await.is_err());
    assert!(!rig.tokens.verify("s1", &spawned_token(&rig, 0)), "the withdrawn offer's token is refused");
}

mod busy_edge;
mod crash_episode;
mod deploy_staleness;
mod durable_nudge;
mod fleet;
mod fresh;
mod kickoff;
mod kill_all;
mod kill_in_flight;
mod mcp_gate;
mod park_wake;
mod parked_hold;
mod recycle;
mod recycle_settle;
mod scheduled;
mod stop;
mod unpark;

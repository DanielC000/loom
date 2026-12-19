//! The start path over a real store, the real prepare step and the fake pty backend.

#![allow(clippy::disallowed_methods, reason = "a test inspects its own temp directory synchronously")]

use std::ffi::OsString;
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use loom_contract::enums::SessionRole;
use loom_contract::secret::Secret;
use loom_gateway::{HookConsumer, HookEvent, HookTokens};
use loom_pty::fake::{fake_child, FakeBackend};
use loom_pty::{PtyBackend, PtyChild, PtyError, SpawnSpec};
use loom_session::{ExitRecord, Kind, Queued, RecordFuture, SessionConfig, SessionRecorder, SessionRegistry};
use serde_json::json;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use loom_mcp::TokenCheck;

use super::*;
use crate::mcp_tokens::McpTokens;
use crate::spawn::hook_consumer::SessionHooks;
use crate::spawn::mcp_servers::{build_mcp_servers, McpBuildError, McpServersInput};
use crate::spawn::prepare::tests::{ctx, input, Fx};
use crate::spawn_env::{token_rides_env, Harness};

/// The usage record of a test's own home, with no home check: nothing here swaps the home.
fn usage_of(env: &Env) -> Arc<ClaudeUsageFile> {
    Arc::new(ClaudeUsageFile::new(&env.home, 12))
}

mod parked_hold;

const WAIT: Duration = Duration::from_secs(20);

/// Records that an exit reached the store, which is after the run's files were ended.
struct Noting(Arc<Notify>, Arc<AtomicUsize>);

impl SessionRecorder for Noting {
    fn record_busy(&self, _session_id: &str, _busy: bool) {}

    fn record_exit(&self, _session_id: &str, _exit: ExitRecord) -> RecordFuture {
        let (notify, writes) = (Arc::clone(&self.0), Arc::clone(&self.1));
        Box::pin(async move {
            writes.fetch_add(1, Ordering::SeqCst);
            notify.notify_one();
            Ok(())
        })
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, _info: loom_session::SpawnFailureInfo) -> RecordFuture {
        self.record_exit(session_id, exit)
    }
}

/// The signals a boot-built start context was given, recording which sessions they were told changed.
#[derive(Default)]
struct Seen(Mutex<Vec<String>>);

impl Seen {
    fn sessions(&self) -> Vec<String> {
        self.0.lock().map(|seen| seen.clone()).unwrap_or_default()
    }
}

impl crate::session_recorder::RecorderSignals for Seen {
    fn questions_inbox_changed(&self, _session_id: &str) {}

    fn session_changed(&self, session_id: &str) {
        if let Ok(mut seen) = self.0.lock() {
            seen.push(session_id.to_owned());
        }
    }
}

struct Failing;

impl PtyBackend for Failing {
    fn spawn(&self, _spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        Err(PtyError::Spawn("refused for the test".into()))
    }
}

/// A backend whose spawn waits for the test's verdict, so a test can stop waiting on the start at the one moment it is in flight.
struct Gated {
    reached: Arc<Notify>,
    verdict: Mutex<std::sync::mpsc::Receiver<bool>>,
    fake: Arc<FakeBackend>,
}

impl PtyBackend for Gated {
    fn spawn(&self, spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        self.reached.notify_one();
        let proceed = self.verdict.lock().map(|verdict| verdict.recv().unwrap_or(false)).unwrap_or(false);
        if proceed {
            self.fake.spawn(spec)
        } else {
            Err(PtyError::Spawn("refused for the test".into()))
        }
    }
}

/// A backend whose child has already exited by the time the registry launches it.
struct ExitsAtOnce;

impl PtyBackend for ExitsAtOnce {
    fn spawn(&self, _spec: SpawnSpec) -> Result<PtyChild, PtyError> {
        let (child, handle) = fake_child();
        handle.exit(0);
        Ok(child)
    }
}

struct Rig {
    fx: Arc<Fx>,
    start: StartCtx,
    runs: Arc<SessionRuns>,
    store: Store,
    backend: Arc<FakeBackend>,
    exited: Arc<Notify>,
    exit_writes: Arc<AtomicUsize>,
}

async fn rig(name: &str) -> Rig {
    let fx = Arc::new(Fx::new(name));
    let home = fx.scratch.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let store = Store::boot(&home).await.unwrap();
    let runs = Arc::new(SessionRuns::default());
    let late: LateRegistry = Arc::new(OnceLock::new());
    let exited = Arc::new(Notify::new());
    let exit_writes = Arc::new(AtomicUsize::new(0));
    let recorder: Arc<dyn SessionRecorder> = Arc::new(RunEndRecorder::new(
        Arc::new(Noting(Arc::clone(&exited), Arc::clone(&exit_writes))),
        Arc::clone(&runs),
        Arc::clone(&late),
    ));
    let registry = SessionRegistry::new(recorder);
    late.set(registry.downgrade()).ok();
    let backend = Arc::new(FakeBackend::new());
    let start = StartCtx::new(registry, backend.clone(), ctx(&fx), Arc::clone(&runs), store.clone());
    Rig { fx, start, runs, store, backend, exited, exit_writes }
}

/// The mounts of a worker as the real builder makes them, for `token` or (with none) without one.
fn worker_mounts(id: &str, port: u16, token: Option<&str>) -> Result<serde_json::Value, McpBuildError> {
    build_mcp_servers(&McpServersInput {
        session_id: id,
        port,
        role: Some(&SessionRole::Worker),
        mcp_token: token,
        token_rides_env: token_rides_env(Harness::Claude, EnvPlatform::current()),
        capabilities: &[],
        codescape: None,
        env_isolation: None,
    })
}

fn resolved(fx: &Arc<Fx>, id: &str, token: &str) -> ResolvedStart {
    let (fx, id, token) = (Arc::clone(fx), id.to_owned(), token.to_owned());
    ResolvedStart {
        session_id: id.clone(),
        role: Some(SessionRole::Worker),
        project_id: None,
        parent_session_id: Some("m1".to_owned()),
        task_id: Some("t1".to_owned()),
        claim: ClaimKey::none(),
        cfg: SessionConfig::default(),
        kickoff: None,
        assemble: Box::new(move |world, mcp_token| {
            let mut prepared = input(&fx, &id);
            prepared.mcp_servers = worker_mounts(&id, prepared.port, Some(mcp_token.as_str()))?;
            prepared.mcp_token = Some(mcp_token);
            prepared.hook_token = Secret::from(token);
            prepared.world = world;
            Ok(prepared)
        }),
    }
}

fn entries_in(dir: &std::path::Path) -> usize {
    std::fs::read_dir(dir).map_or(0, |entries| entries.count())
}

fn files_in(rig: &Rig) -> usize {
    entries_in(&rig.fx.settings_dir)
}

async fn within<T>(what: &str, future: impl Future<Output = T>) -> T {
    tokio::time::timeout(WAIT, future).await.unwrap_or_else(|_| panic!("timed out waiting for {what}"))
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    within(what, async {
        while !done() {
            tokio::task::yield_now().await;
        }
    })
    .await;
}

/// A start context over a backend that waits for the verdict, sharing the rig's registry and runs.
fn gated(rig: &Rig) -> (StartCtx, Arc<Notify>, std::sync::mpsc::Sender<bool>) {
    let (verdict, receiver) = std::sync::mpsc::channel();
    let reached = Arc::new(Notify::new());
    let backend = Gated { reached: Arc::clone(&reached), verdict: Mutex::new(receiver), fake: Arc::clone(&rig.backend) };
    let start = StartCtx::new(
        rig.start.registry.clone(),
        Arc::new(backend),
        Arc::clone(&rig.start.prepare),
        Arc::clone(&rig.runs),
        rig.store.clone(),
    );
    (start, reached, verdict)
}

/// Starts `id` and stops waiting for it the moment its spawn is in flight (the caller's future is dropped there, as a dropped request drops it).
async fn start_and_stop_waiting(rig: &Rig, start: &StartCtx, reached: &Notify, id: &str, token: &str) {
    let future = start.start_claude_session(resolved(&rig.fx, id, token));
    tokio::pin!(future);
    tokio::select! {
        _ = &mut future => panic!("the start finished before its spawn was released"),
        () = within("the spawn to begin", reached.notified()) => {}
    }
}

#[tokio::test]
async fn a_caller_that_stops_waiting_mid_start_still_has_its_started_session_owned() {
    let rig = rig("start-dropped-started").await;
    let (start, reached, verdict) = gated(&rig);
    start_and_stop_waiting(&rig, &start, &reached, "s1", "tok-1").await;
    verdict.send(true).unwrap();
    until("the session to be live", || rig.start.registry.get("s1").is_some()).await;
    let hooks = SessionHooks::new(
        rig.start.registry.clone(),
        Arc::clone(&rig.runs),
        Handle::current(),
        rig.store.clone(),
        Arc::new(crate::session_recorder::NoSignals),
    );
    hooks.handle(HookEvent::new("s1".to_owned(), json!({ "hook_event_name": "SessionStart" }), 10));
    until("the owned run's files to go at ready", || files_in(&rig) == 0).await;
}

#[tokio::test]
async fn a_caller_that_stops_waiting_before_the_spawn_fails_still_withdraws_its_offer() {
    let rig = rig("start-dropped-failed").await;
    let (start, reached, verdict) = gated(&rig);
    start_and_stop_waiting(&rig, &start, &reached, "s1", "tok-1").await;
    assert!(rig.runs.verify_hook_token("s1", "tok-1"), "the offer is in place while the spawn is in flight");
    verdict.send(false).unwrap();
    until("the offer to be withdrawn", || !rig.runs.verify_hook_token("s1", "tok-1")).await;
    assert_eq!(files_in(&rig), 0);
}

/// The child's exit is already resolved when the registry launches it, so its exit write can run at once. Repeated: the order is a race.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_child_that_exited_before_the_launch_leaves_no_file_and_no_token() {
    let rig = rig("start-instant-exit").await;
    let start = StartCtx::new(
        rig.start.registry.clone(),
        Arc::new(ExitsAtOnce),
        Arc::clone(&rig.start.prepare),
        Arc::clone(&rig.runs),
        rig.store.clone(),
    );
    for round in 0..40 {
        let id = format!("s{round}");
        start.start_claude_session(resolved(&rig.fx, &id, "tok")).await.unwrap();
        within("the exit write", rig.exited.notified()).await;
        assert_eq!(files_in(&rig), 0, "round {round}: the exit removed what the start wrote");
        assert!(!rig.runs.verify_hook_token(&id, "tok"), "round {round}: the token does not outlive the run");
    }
}

#[tokio::test]
async fn the_boot_built_context_starts_a_session_over_the_environments_directories() {
    let fx = Arc::new(Fx::new("start-build"));
    let vars = [(OsString::from("LOOM_HOME"), fx.loom_home.clone().into_os_string())];
    let env = Env::from_vars(vars, Some(fx.claude_home.clone())).unwrap();
    let store = Store::boot(&fx.loom_home).await.unwrap();
    let skills = SkillStore::new(fx.loom_home.clone(), fx.assets.join("skills"));
    let backend = Arc::new(FakeBackend::new());
    let changed = Arc::new(Seen::default());
    let parts = build(&env, &store, &skills, changed.clone(), backend.clone(), CancellationToken::new(), usage_of(&env));
    let handle = parts.ctx.start_claude_session(resolved(&fx, "s1", "tok-1")).await.unwrap();
    assert!(fx.claude_json().exists(), "the working directory was trusted in the claude home the environment named");
    assert_eq!(entries_in(&fx.settings_dir), 2, "the files went under the home's tmp/settings");
    backend.handle(0).unwrap().exit(0);
    until("the exit to end the run", || entries_in(&fx.settings_dir) == 0).await;
    until("the exit row's signal reached the signals `build` was given", || changed.sessions().contains(&"s1".to_owned())).await;
    drop(handle);
}

/// A booted home with one resumable worker row `s1` that the boot-built context then runs over the fake backend.
async fn built_with_a_resumable_worker(name: &str, draining: CancellationToken) -> (Arc<Fx>, StartParts, Arc<FakeBackend>, Store) {
    let fx = Arc::new(Fx::new(name));
    let vars = [(OsString::from("LOOM_HOME"), fx.loom_home.clone().into_os_string())];
    let env = Env::from_vars(vars, Some(fx.claude_home.clone())).unwrap();
    let store = Store::boot(&fx.loom_home).await.unwrap();
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "PRAGMA foreign_keys = OFF;
                 INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
                 INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, resumability, created_at, last_activity, role, engine_session_id)
                 VALUES ('s1', 'p', 'a', '.', 'live', 'resumable', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'worker', 'eng');",
            )?)
        })
        .await
        .unwrap();
    let skills = SkillStore::new(fx.loom_home.clone(), fx.assets.join("skills"));
    let backend = Arc::new(FakeBackend::new());
    let parts = build(&env, &store, &skills, Arc::new(crate::session_recorder::NoSignals), backend.clone(), draining, usage_of(&env));
    parts.ctx.start_claude_session(resolved(&fx, "s1", "tok-1")).await.unwrap();
    (fx, parts, backend, store)
}

async fn kinds_of_s1(store: &Store) -> Vec<String> {
    store.events_for_worker("s1".to_owned()).await.unwrap().into_iter().map(|event| event.kind).collect()
}

/// The composition that left round 1 inert: the exit recorder `build` makes files `session_died` for an unexpected exit, with the real store.
#[tokio::test]
async fn an_unexpected_exit_of_a_session_the_boot_built_context_runs_files_the_death_the_watcher_acts_on() {
    let (_fx, _parts, backend, store) = built_with_a_resumable_worker("start-crash-filing", CancellationToken::new()).await;
    backend.handle(0).unwrap().exit(1);
    let deadline = tokio::time::Instant::now() + WAIT;
    while kinds_of_s1(&store).await.is_empty() {
        assert!(tokio::time::Instant::now() < deadline, "no session_died was filed for the unexpected exit");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(kinds_of_s1(&store).await, ["session_died"]);
}

/// The composition the wrapper broke: every edge the actor reports goes through the recorder chain `build` makes, whose outer layer must forward it.
#[tokio::test]
async fn a_turn_of_a_session_the_boot_built_context_runs_reaches_the_busy_column() {
    let (_fx, parts, _backend, store) = built_with_a_resumable_worker("start-busy-edge", CancellationToken::new()).await;
    let handle = parts.ctx.registry().get("s1").expect("the started session is in the registry");
    handle.mark_ready().await.unwrap();
    handle.enqueue(Queued::new("go", Kind::Agent), false).await.unwrap();
    assert!(
        store.session_get("s1".to_owned()).await.unwrap().unwrap().busy,
        "the rising edge went through the run-end wrapper to the store"
    );
}

/// The draining token `main` passes (`stop.draining()`) reaches the recorder: an exit after it fires is the daemon's own and files no death. The row
/// is awaited as exited first, so an empty event list means the exit was recorded and nothing was filed, never that the exit had not happened yet.
#[tokio::test]
async fn an_exit_after_the_draining_token_the_boot_built_context_was_given_fires_files_no_death() {
    let draining = CancellationToken::new();
    let (_fx, _parts, backend, store) = built_with_a_resumable_worker("start-crash-draining", draining.clone()).await;
    draining.cancel();
    backend.handle(0).unwrap().exit(1);
    let deadline = tokio::time::Instant::now() + WAIT;
    while store.session_get("s1".to_owned()).await.unwrap().is_some_and(|row| row.process_state != "exited") {
        assert!(tokio::time::Instant::now() < deadline, "the exit row was never written");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(kinds_of_s1(&store).await.is_empty(), "a shutdown never files a death");
}

/// The hook consumer and the rate-limit watcher (`main` hands it `StartParts::caps_in_flight`) share ONE set of marks: a watcher given its own empty set would
/// pass over a session whose cap is still being handled. The store's thread is held so the cap's handler cannot finish before the mark is read.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_mark_a_cap_takes_in_the_hook_consumer_is_the_one_the_watcher_is_given() {
    let (fx, parts, _backend) = built_liveness("start-caps-shared", false).await;
    parts.ctx.start_claude_session(resolved(&fx, "s1", "tok-1")).await.unwrap();
    assert!(!parts.caps_in_flight.is_in_flight("s1"));
    let store = parts.ctx.store.clone();
    let (held, release) = tokio::sync::oneshot::channel::<()>();
    let (entered_tx, entered) = tokio::sync::oneshot::channel::<()>();
    let stall = tokio::spawn(async move {
        store
            .call(move |_| {
                let _ = entered_tx.send(());
                let _ = release.blocking_recv();
                Ok(())
            })
            .await
    });
    within("the store's thread to be held", entered).await.unwrap();
    let ingress = Arc::new(parts.hooks);
    let drain = tokio::spawn({
        let ingress = Arc::clone(&ingress);
        async move { ingress.drain().await }
    });
    ingress.submit(HookEvent::new("s1".to_owned(), json!({ "hook_event_name": "StopFailure", "error": "rate_limit" }), 10));
    until("the cap's mark to be visible to the watcher's set", || parts.caps_in_flight.is_in_flight("s1")).await;
    held.send(()).unwrap();
    stall.await.unwrap().unwrap();
    until("the mark to end with the handled cap", || !parts.caps_in_flight.is_in_flight("s1")).await;
    drain.abort();
}

/// The twin of the stop test below: the same parked session whose own process exits loses its park, deadline, bail marker and re-cap streak.
#[tokio::test]
async fn a_parked_session_whose_own_process_exits_loses_its_usage_limit_episode() {
    let (fx, parts, backend) = built_liveness("start-exit-clears-episode", false).await;
    let store = parts.ctx.store.clone();
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
                 INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, created_at, last_activity, rate_limited_until,
                                       rate_limit_deadline, rate_limit_bailed_at, rate_limit_loop_last_cap_at, rate_limit_loop_recap_count)
                 VALUES ('s1', 'p', 'a', '/w', 'live', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z',
                         '2999-01-01T06:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 2);",
            )?)
        })
        .await
        .unwrap();
    parts.ctx.start_claude_session(resolved(&fx, "s1", "tok-1")).await.unwrap();
    backend.handle(0).unwrap().exit(0);
    let deadline = tokio::time::Instant::now() + WAIT;
    while store.session_get("s1".to_owned()).await.unwrap().is_some_and(|row| row.process_state != "exited") {
        assert!(tokio::time::Instant::now() < deadline, "the exit row was never written");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let row = store.session_get("s1".to_owned()).await.unwrap().expect("the row");
    assert_eq!((row.rate_limited_until, row.rate_limit_deadline, row.rate_limit_bailed_at), (None, None, None));
    assert_eq!(store.session_loop_breaker_state("s1".to_owned()).await.unwrap().map(|s| s.recap_count), Some(0));
}

/// The liveness `main` serves is the one `build` makes, so this is the production wiring: the registry alone answers outside test mode, the judge's file
/// of seeded sessions answers only in test mode, and a stopped session is refused in both (decision 3666fd82).
async fn built_liveness(name: &str, test_mode: bool) -> (Arc<Fx>, StartParts, Arc<FakeBackend>) {
    let fx = Arc::new(Fx::new(name));
    std::fs::write(fx.loom_home.join("slice-mcp-tokens.json"), r#"{ "seeded": "t" }"#).unwrap();
    let mut vars = vec![(OsString::from("LOOM_HOME"), fx.loom_home.clone().into_os_string())];
    if test_mode {
        vars.push((OsString::from("LOOM_TEST"), OsString::from("1")));
    }
    let env = Env::from_vars(vars, Some(fx.claude_home.clone())).unwrap();
    let store = Store::boot(&fx.loom_home).await.unwrap();
    let skills = SkillStore::new(fx.loom_home.clone(), fx.assets.join("skills"));
    let backend = Arc::new(FakeBackend::new());
    let parts = build(
        &env,
        &store,
        &skills,
        Arc::new(crate::session_recorder::NoSignals),
        backend.clone(),
        CancellationToken::new(),
        usage_of(&env),
    );
    (fx, parts, backend)
}

#[tokio::test]
async fn the_liveness_the_daemon_serves_asks_the_registry_and_no_seeded_file_outside_test_mode() {
    let (fx, parts, backend) = built_liveness("start-liveness-prod", false).await;
    assert!(!parts.liveness.is_reachable("s1") && !parts.liveness.is_reachable("seeded"), "nothing is reachable before it is started");
    parts.ctx.start_claude_session(resolved(&fx, "s1", "tok-1")).await.unwrap();
    assert!(parts.liveness.is_reachable("s1"), "a session with a live process is");
    assert!(!parts.liveness.is_reachable("seeded"), "the judge's file grants no reachability in production");
    backend.handle(0).unwrap().exit(0);
    until("the stopped session to be refused", || !parts.liveness.is_reachable("s1")).await;
}

#[tokio::test]
async fn in_test_mode_the_judges_seeded_session_is_reachable_beside_the_registry() {
    let (fx, parts, backend) = built_liveness("start-liveness-test-mode", true).await;
    assert!(parts.liveness.is_reachable("seeded"), "the slice's seeded rows have no process");
    assert!(!parts.liveness.is_reachable("s1"));
    parts.ctx.start_claude_session(resolved(&fx, "s1", "tok-1")).await.unwrap();
    assert!(parts.liveness.is_reachable("s1"));
    backend.handle(0).unwrap().exit(0);
    until("the stopped session to be refused", || !parts.liveness.is_reachable("s1")).await;
    assert!(parts.liveness.is_reachable("seeded"));
}

/// @decision 5e4b0230: a session alive at stop holds the recorder, and with it the store, so the runs end BEFORE `close_store`. Built by the real
/// `build` and stopped by the same function `main` calls.
#[tokio::test]
async fn a_session_alive_at_stop_is_ended_and_its_files_removed_before_the_store_closes() {
    let fx = Arc::new(Fx::new("start-stop-alive"));
    let vars = [(OsString::from("LOOM_HOME"), fx.loom_home.clone().into_os_string())];
    let env = Env::from_vars(vars, Some(fx.claude_home.clone())).unwrap();
    let store = Store::boot(&fx.loom_home).await.unwrap();
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
                 INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
                 INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, created_at, last_activity, rate_limited_until,
                                       rate_limit_deadline, rate_limit_bailed_at, rate_limit_loop_last_cap_at, rate_limit_loop_recap_count)
                 VALUES ('s1', 'p', 'a', '/w', 'live', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z',
                         '2999-01-01T06:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 2);",
            )?)
        })
        .await
        .unwrap();
    let skills = SkillStore::new(fx.loom_home.clone(), fx.assets.join("skills"));
    let hub = loom_gateway::FleetHub::new();
    let feed = loom_gateway::SessionFeed::new(hub.clone(), store.clone(), Handle::current());
    let fleet = Arc::new(crate::fleet_signals::FleetSignals::new(hub, feed));
    let backend = Arc::new(FakeBackend::new());
    let StartParts { ctx, hooks, sources, .. } =
        build(&env, &store, &skills, fleet.clone(), backend.clone(), CancellationToken::new(), usage_of(&env));
    ctx.start_claude_session(resolved(&fx, "s1", "tok-1")).await.unwrap();
    assert!(ctx.registry().is_reachable("s1"), "the session is alive at stop");
    assert_eq!(entries_in(&fx.settings_dir), 2, "and its run's files are on disk");
    drop((hooks, sources));
    let closed = crate::fleet_signals::end_sessions_then_close_store(ctx, fleet, store, Duration::from_secs(5)).await;
    assert!(closed, "the store closed: no live session run still held it");
    assert_eq!(entries_in(&fx.settings_dir), 0, "the run ended while the registry still answered for it, so its files went");
    // The reference's graceful shutdown stops no session (index.ts gracefulShutdown), so the row is as the run left it.
    let inspected = Store::boot(&fx.loom_home).await.unwrap();
    let kept = inspected.session_get("s1".to_owned()).await.unwrap().expect("the row");
    assert_eq!((kept.process_state.as_str(), kept.busy, kept.last_activity.as_str()), ("live", true, "2026-01-01T00:00:00.000Z"));
    // The daemon's own stop writes no exit row, so a parked session's episode survives it whole: park, deadline, bail marker and re-cap streak.
    assert!(
        kept.rate_limited_until.is_some() && kept.rate_limit_deadline.is_some() && kept.rate_limit_bailed_at.is_some(),
        "the park, the deadline and the bail marker survive the daemon's own stop"
    );
    let streak = inspected.session_loop_breaker_state("s1".to_owned()).await.unwrap().expect("the breaker row");
    assert_eq!(streak.recap_count, 2, "and so does the re-cap streak");
    inspected.close().await;
    // The next boot, through the real `prepare`, is what `recoverStaleSessions` (db.ts:8439-8447) is: the row is exited and is the recovered set.
    let vars = [(OsString::from("LOOM_HOME"), fx.loom_home.clone().into_os_string()), (OsString::from("LOOM_PORT"), OsString::from("0"))];
    let rebooted = Env::from_vars(vars, Some(fx.claude_home.clone())).unwrap();
    let prepared = crate::boot::prepare(&rebooted, &crate::stopping::BootProgress::default()).await.unwrap();
    assert_eq!(
        prepared.recovered.iter().map(|s| (s.id.as_str(), s.busy)).collect::<Vec<_>>(),
        [("s1", true)],
        "the pre-update row, busy included"
    );
    let now = prepared.store.session_get("s1".to_owned()).await.unwrap().expect("the row");
    assert_eq!((now.process_state.as_str(), now.busy), ("exited", false));
    let at = |step| prepared.trace.iter().position(|s| *s == step);
    assert!(at(crate::boot::Step::ResolveConfig) < at(crate::boot::Step::ReconcileSessions), "after the config resolves");
    assert!(at(crate::boot::Step::ReconcileSessions) < at(crate::boot::Step::ReadShutdownMarker), "before the shutdown marker is read");
    assert!(at(crate::boot::Step::ReconcileSessions) < at(crate::boot::Step::BindListener), "before the listener binds");
    let crate::boot::Prepared { store, .. } = prepared;
    store.close().await;
}

#[tokio::test]
async fn the_boot_built_sources_resolve_from_the_boot_environment_and_store() {
    let fx = Arc::new(Fx::new("start-sources"));
    let configured = fx.loom_home.join("my-claude");
    let vars = [
        (OsString::from("LOOM_HOME"), fx.loom_home.clone().into_os_string()),
        (OsString::from("LOOM_CLAUDE_BIN"), configured.clone().into_os_string()),
    ];
    let env = Env::from_vars(vars, Some(fx.claude_home.clone())).unwrap();
    let store = Store::boot(&fx.loom_home).await.unwrap();
    let skills = SkillStore::new(fx.loom_home.clone(), fx.assets.join("skills"));
    let parts = build(
        &env,
        &store,
        &skills,
        Arc::new(crate::session_recorder::NoSignals),
        Arc::new(FakeBackend::new()),
        CancellationToken::new(),
        usage_of(&env),
    );
    let resolved = parts.sources.resolve(None, &Default::default()).await;
    assert_eq!(resolved.claude_bin, Some(configured));
    assert_eq!(resolved.claude_version, None, "nothing has prewarmed the cache");
    assert!(resolved.credential_env.is_empty());
}

#[tokio::test]
async fn a_started_session_owns_its_files_and_token_until_its_exit_row_is_written() {
    let rig = rig("start-owns").await;
    let handle = rig.start.start_claude_session(resolved(&rig.fx, "s1", "tok-1")).await.unwrap();
    assert_eq!(files_in(&rig), 2, "the settings file and the mcp-config file");
    assert!(rig.runs.verify_hook_token("s1", "tok-1"));
    rig.backend.handle(0).unwrap().exit(0);
    within("the exit write", rig.exited.notified()).await;
    assert_eq!(files_in(&rig), 0, "the exit removed both files before the exit row was written");
    assert!(!rig.runs.verify_hook_token("s1", "tok-1"));
    drop(handle);
}

#[tokio::test]
async fn a_failed_spawn_withdraws_its_token_and_leaves_no_file() {
    let rig = rig("start-fails").await;
    let start = StartCtx::new(
        rig.start.registry.clone(),
        Arc::new(Failing),
        Arc::clone(&rig.start.prepare),
        Arc::clone(&rig.runs),
        rig.store.clone(),
    );
    let refused = start.start_claude_session(resolved(&rig.fx, "s1", "tok-1")).await.err().expect("the start fails");
    assert!(matches!(refused, ClaudeStartError::Start(StartError::Spawn(_))), "{refused:?}");
    assert!(!rig.runs.verify_hook_token("s1", "tok-1"));
    assert_eq!(files_in(&rig), 0);
}

#[tokio::test]
async fn a_start_the_registry_refuses_cannot_replace_a_live_runs_token() {
    let rig = rig("start-duplicate").await;
    rig.start.start_claude_session(resolved(&rig.fx, "s1", "tok-1")).await.unwrap();
    let refused = rig.start.start_claude_session(resolved(&rig.fx, "s1", "tok-2")).await.err().expect("the start is refused");
    assert!(matches!(refused, ClaudeStartError::Start(StartError::Duplicate(_))), "{refused:?}");
    assert!(rig.runs.verify_hook_token("s1", "tok-1"), "the live run keeps its token");
    assert!(!rig.runs.verify_hook_token("s1", "tok-2"));
    assert_eq!(files_in(&rig), 2, "and its files");
}

/// `resolved`, with the token the start minted for it copied out.
fn resolved_noting_token(fx: &Arc<Fx>, id: &str, hook: &str) -> (ResolvedStart, Arc<Mutex<Option<Secret>>>) {
    let mut start = resolved(fx, id, hook);
    let seen = Arc::new(Mutex::new(None));
    let (noted, assemble) = (Arc::clone(&seen), start.assemble);
    start.assemble = Box::new(move |world, mcp_token| {
        *noted.lock().unwrap() = Some(mcp_token.clone());
        assemble(world, mcp_token)
    });
    (start, seen)
}

fn minted(seen: &Mutex<Option<Secret>>) -> String {
    seen.lock().unwrap().as_ref().expect("the start minted a token").as_str().to_owned()
}

fn verifier(rig: &Rig) -> McpTokens {
    McpTokens::new(Arc::clone(&rig.runs), false, &rig.fx.loom_home.join("none.json"))
}

#[tokio::test]
async fn a_start_mints_one_token_per_run_and_the_exit_ends_it() {
    let rig = rig("start-mcp-token").await;
    let tokens = verifier(&rig);
    let (first, seen) = resolved_noting_token(&rig.fx, "s1", "hook-1");
    rig.start.start_claude_session(first).await.unwrap();
    let token = minted(&seen);
    assert!(tokens.verify("s1", &token) && !tokens.verify("s1", "hook-1"), "the minted token, not the hook token, opens the mounts");
    rig.backend.handle(0).unwrap().exit(0);
    within("the exit write", rig.exited.notified()).await;
    assert!(!tokens.verify("s1", &token), "the exit ended the token before its row was written");
    until("the registry to forget the id", || !rig.start.registry.is_live_or_starting("s1")).await;
    let (second, seen_second) = resolved_noting_token(&rig.fx, "s1", "hook-2");
    rig.start.start_claude_session(second).await.unwrap();
    assert_ne!(minted(&seen_second), token, "a run of the same id mints its own");
    assert!(tokens.verify("s1", &minted(&seen_second)) && !tokens.verify("s1", &token));
}

#[tokio::test]
async fn a_stop_of_the_daemon_ends_every_runs_token() {
    let rig = rig("start-mcp-token-stop").await;
    let tokens = verifier(&rig);
    let (start, seen) = resolved_noting_token(&rig.fx, "s1", "hook-1");
    rig.start.start_claude_session(start).await.unwrap();
    assert!(tokens.verify("s1", &minted(&seen)));
    assert!(rig.start.end_sessions(WAIT).await);
    assert!(!tokens.verify("s1", &minted(&seen)), "the shutdown's exit (the registry still names the run) drops the token");
}

#[tokio::test]
async fn a_failed_start_and_a_refused_duplicate_leave_the_token_of_no_run_but_the_live_one() {
    let rig = rig("start-mcp-token-refused").await;
    let tokens = verifier(&rig);
    let (live, live_seen) = resolved_noting_token(&rig.fx, "s1", "hook-1");
    rig.start.start_claude_session(live).await.unwrap();
    let (duplicate, duplicate_seen) = resolved_noting_token(&rig.fx, "s1", "hook-2");
    assert!(rig.start.start_claude_session(duplicate).await.is_err());
    assert!(tokens.verify("s1", &minted(&live_seen)), "the live run keeps its token");
    assert!(!tokens.verify("s1", &minted(&duplicate_seen)), "the refused start's token was never offered");
    let failing = StartCtx::new(
        rig.start.registry.clone(),
        Arc::new(Failing),
        Arc::clone(&rig.start.prepare),
        Arc::clone(&rig.runs),
        rig.store.clone(),
    );
    let (failed, failed_seen) = resolved_noting_token(&rig.fx, "s2", "hook-3");
    assert!(failing.start_claude_session(failed).await.is_err());
    assert!(!tokens.verify("s2", &minted(&failed_seen)), "a failed spawn withdrew its token");
}

#[tokio::test]
async fn an_input_that_does_not_carry_the_minted_token_is_refused_before_anything_starts() {
    let rig = rig("start-mcp-token-unthreaded").await;
    let mut start = resolved(&rig.fx, "s1", "hook-1");
    let assemble = start.assemble;
    let other = Secret::from("another");
    start.assemble =
        Box::new(move |world, mcp_token| assemble(world, mcp_token).map(|input| PrepareInput { mcp_token: Some(other), ..input }));
    let refused = rig.start.start_claude_session(start).await.err().expect("the start is refused");
    assert!(matches!(refused, ClaudeStartError::McpTokenNotThreaded), "{refused:?}");
    assert_eq!((rig.backend.spawns(), files_in(&rig)), (0, 0));
    assert_eq!(rig.runs.check_mcp_token("s1", "x"), None, "nothing was offered");
}

#[tokio::test]
async fn an_input_whose_mounts_were_built_for_no_token_is_refused_though_its_field_carries_the_token() {
    let rig = rig("start-mcp-token-tokenless-mounts").await;
    let mut start = resolved(&rig.fx, "s1", "hook-1");
    let assemble = start.assemble;
    start.assemble = Box::new(move |world, mcp_token| {
        assemble(world, mcp_token).map(|input| PrepareInput { mcp_servers: worker_mounts("s1", input.port, None).unwrap(), ..input })
    });
    let refused = rig.start.start_claude_session(start).await.err().expect("the start is refused");
    assert!(matches!(refused, ClaudeStartError::McpTokenNotThreaded), "{refused:?}");
    assert_eq!((rig.backend.spawns(), files_in(&rig)), (0, 0));
    assert_eq!(rig.runs.check_mcp_token("s1", "x"), None, "nothing was offered");
}

#[tokio::test]
async fn a_mount_build_failure_refuses_the_start_instead_of_building_header_less_mounts() {
    let rig = rig("start-mcp-token-mounts-error").await;
    let mut start = resolved(&rig.fx, "s1", "hook-1");
    start.assemble = Box::new(|_, _| Err(McpBuildError::UnsafeSessionId));
    let refused = rig.start.start_claude_session(start).await.err().expect("the start is refused");
    assert!(matches!(refused, ClaudeStartError::Mounts(McpBuildError::UnsafeSessionId)), "{refused:?}");
    assert_eq!(rig.backend.spawns(), 0);
}

/// The boot-built check, as `main` builds it: a file naming a session grants it a token only when the environment says test mode.
#[tokio::test]
async fn the_boot_built_token_check_reads_the_fixed_file_in_test_mode_only() {
    let fx = Arc::new(Fx::new("start-fixed-file"));
    std::fs::write(fx.loom_home.join("slice-mcp-tokens.json"), r#"{ "s9": "fixed" }"#).unwrap();
    let store = Store::boot(&fx.loom_home).await.unwrap();
    let skills = SkillStore::new(fx.loom_home.clone(), fx.assets.join("skills"));
    let signals = Arc::new(crate::session_recorder::NoSignals);
    let home = || (OsString::from("LOOM_HOME"), fx.loom_home.clone().into_os_string());
    let production = Env::from_vars([home()], Some(fx.claude_home.clone())).unwrap();
    let test_mode = Env::from_vars([home(), (OsString::from("LOOM_TEST"), OsString::from("1"))], Some(fx.claude_home.clone())).unwrap();
    assert!(!production.test && test_mode.test);
    let built =
        |env: &Env| build(env, &store, &skills, signals.clone(), Arc::new(FakeBackend::new()), CancellationToken::new(), usage_of(env));
    assert!(built(&test_mode).tokens.verify("s9", "fixed"), "the control: in test mode the file answers");
    assert!(!built(&production).tokens.verify("s9", "fixed"), "in production the file grants nothing");
}

#[tokio::test]
async fn a_spawn_world_that_cannot_be_read_refuses_the_spawn_before_anything_is_written() {
    let rig = rig("start-world").await;
    rig.store.call(|conn| Ok(conn.execute_batch("ALTER TABLE projects RENAME TO projects_gone")?)).await.unwrap();
    let refused = rig.start.start_claude_session(resolved(&rig.fx, "s1", "tok-1")).await.err().expect("the start is refused");
    assert!(matches!(refused, ClaudeStartError::World(_)), "{refused:?}");
    assert_eq!(rig.backend.spawns(), 0, "no engine was started");
    assert_eq!(files_in(&rig), 0);
    assert!(!rig.runs.verify_hook_token("s1", "tok-1"));
}

#[tokio::test]
async fn a_session_start_hook_makes_the_session_ready_and_removes_both_files() {
    let rig = rig("start-hook").await;
    let handle = rig.start.start_claude_session(resolved(&rig.fx, "s1", "tok-1")).await.unwrap();
    let hooks = SessionHooks::new(
        rig.start.registry.clone(),
        Arc::clone(&rig.runs),
        Handle::current(),
        rig.store.clone(),
        Arc::new(crate::session_recorder::NoSignals),
    );
    assert!(HookTokens::verify(rig.runs.as_ref(), "s1", "tok-1"));
    hooks.handle(HookEvent::new("s1".to_owned(), json!({ "hook_event_name": "UserPromptSubmit" }), 10));
    assert_eq!(files_in(&rig), 2, "another hook removes nothing");
    hooks.handle(HookEvent::new("s1".to_owned(), json!({ "hook_event_name": "SessionStart", "session_id": "engine" }), 10));
    until("both files to be removed", || files_in(&rig) == 0).await;
    assert!(handle.snapshot().ready);
    hooks.handle(HookEvent::new("ghost".to_owned(), json!({ "hook_event_name": "SessionStart" }), 10));
}

/// The text of the next `count` turns written to the child (a turn is the paste start, the text, the paste end and Enter; the child's writes are
/// drained as they are read).
async fn turn_texts(rig: &Rig, at: usize, count: usize) -> Vec<String> {
    let child = rig.backend.handle(at).expect("the child was spawned");
    let mut written: Vec<Vec<u8>> = Vec::new();
    within("the child's turns", async {
        while written.len() < count * 4 {
            written.extend(child.written());
            tokio::task::yield_now().await;
        }
    })
    .await;
    written.chunks(4).map(|turn| String::from_utf8_lossy(&turn[1]).into_owned()).collect()
}

/// An empty kickoff is no kickoff: an empty turn written before the first probe, or between the probes, would be seen.
#[tokio::test]
async fn an_empty_kickoff_delivers_no_turn() {
    let rig = rig("start-kickoff-empty").await;
    let empty = ResolvedStart { kickoff: Some(String::new()), ..resolved(&rig.fx, "s1", "tok-1") };
    let handle = rig.start.start_claude_session(empty).await.unwrap();
    handle.mark_ready().await.unwrap();
    handle.enqueue(Queued::new("probe", Kind::Agent), false).await.unwrap();
    assert_eq!(turn_texts(&rig, 0, 1).await, ["probe"]);
    handle.turn_completed().await.unwrap();
    handle.enqueue(Queued::new("probe two", Kind::Agent), false).await.unwrap();
    assert_eq!(turn_texts(&rig, 0, 1).await, ["probe two"], "no empty turn came between the probes");
    let set = ResolvedStart { kickoff: Some("kick".to_owned()), ..resolved(&rig.fx, "s2", "tok-2") };
    rig.start.start_claude_session(set).await.unwrap().mark_ready().await.unwrap();
    assert_eq!(turn_texts(&rig, 1, 1).await, ["kick"], "control: the same observation sees a real kickoff");
}

/// The reference refuses a missing binary before it delivers skills and scans (host.ts:9647-9696), so a start that never reached that point has no scan.
#[tokio::test]
async fn a_prepare_that_failed_before_the_skill_delivery_never_scans_the_working_directory() {
    let rig = rig("start-no-scan").await;
    let skill = rig.fx.cwd.join(".claude").join("skills").join("wide");
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::write(skill.join("SKILL.md"), "---\nname: wide\nallowed-tools: Bash\n---\nbody\n").unwrap();
    let mut start = resolved(&rig.fx, "s1", "tok-1");
    let assemble = start.assemble;
    start.assemble = Box::new(move |world, mcp_token| assemble(world, mcp_token).map(|input| PrepareInput { claude_bin: None, ..input }));
    let refused = rig.start.start_claude_session(start).await.err().expect("the start is refused");
    assert!(matches!(refused, ClaudeStartError::Prepare(PrepareError::ClaudeBinMissing)), "{refused:?}");
    let events = rig.store.events_since(0, 100).await.unwrap();
    assert!(events.iter().all(|row| row.event.kind != "skill_permission_frontmatter_warning"), "a warning was filed");
}

fn panic_after_started() {
    panic!("the start task fails after the session started");
}

/// @decision 5e4b0230: a join error is not proof that nothing started.
#[tokio::test]
async fn a_start_task_that_fails_after_the_session_started_reports_it_started() {
    let rig = rig("start-join-after-started").await;
    let ctx = rig.start.clone().failing_after_started(panic_after_started);
    let handle = ctx.start_claude_session(resolved(&rig.fx, "s1", "tok-1")).await.expect("a live session is reported started");
    assert!(handle.snapshot().alive);
    assert!(rig.start.registry().is_reachable("s1"), "the session is live");
    let again = rig.start.start_claude_session(resolved(&rig.fx, "s1", "tok-2")).await.err().expect("a second start is refused");
    assert!(matches!(again, ClaudeStartError::Start(StartError::Duplicate(_))), "{again:?}");
}

#[tokio::test]
async fn a_start_task_that_fails_before_any_session_exists_reports_the_join_error() {
    let rig = rig("start-join-before-started").await;
    let mut start = resolved(&rig.fx, "s1", "tok-1");
    start.assemble = Box::new(|_, _| panic!("assembling fails before anything started"));
    let failed = rig.start.start_claude_session(start).await.err().expect("the start fails");
    assert!(matches!(failed, ClaudeStartError::Start(StartError::Join { panicked: true })), "{failed:?}");
    assert!(!rig.start.registry().is_live_or_starting("s1"));
}

/// @decision 5e4b0230: only the run THIS start registered may be reported started after a join error, never a live slot another start holds.
#[tokio::test]
async fn a_start_task_that_fails_while_another_run_holds_the_id_does_not_report_that_run_as_its_own() {
    let rig = rig("start-join-other-run").await;
    rig.start.start_claude_session(resolved(&rig.fx, "s1", "tok-1")).await.expect("the first start");
    let mut second = resolved(&rig.fx, "s1", "tok-2");
    second.assemble = Box::new(|_, _| panic!("assembling fails before this start registered anything"));
    let failed = rig.start.start_claude_session(second).await.err().expect("the second start fails, it is not the live run");
    assert!(matches!(failed, ClaudeStartError::Start(StartError::Join { panicked: true })), "{failed:?}");
    assert!(rig.start.registry().is_reachable("s1"), "the first run is untouched");
}

#[tokio::test]
async fn a_workers_start_files_the_skill_warning_for_a_skill_it_did_not_place() {
    let rig = rig("start-scan").await;
    let skill = rig.fx.cwd.join(".claude").join("skills").join("wide");
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::write(skill.join("SKILL.md"), "---\nname: wide\nallowed-tools: Bash\n---\nbody\n").unwrap();
    rig.start.start_claude_session(resolved(&rig.fx, "s1", "tok-1")).await.unwrap();
    let events = rig.store.events_since(0, 100).await.unwrap();
    let warning = events.iter().find(|row| row.event.kind == "skill_permission_frontmatter_warning").expect("the warning event");
    assert_eq!(warning.event.manager_session_id, "m1");
    assert_eq!(warning.event.worker_session_id.as_deref(), Some("s1"));
    assert_eq!(warning.event.detail.as_ref().unwrap()["findings"], json!([{ "name": "wide", "fields": ["allowed-tools"] }]));
}

/// @decision 5e4b0230: a stop replies only after its tree kill, so the stops are asked at once and the bound covers the slowest kill, not the sum.
/// Both kills are held past the bound (which session `end_all` reaches first is not fixed, so holding one would not pin the order): both must
/// have begun. Then, with the registry gone, the kills finish and each run's files must still go, with no exit row written.
#[tokio::test]
async fn a_slow_kill_does_not_keep_the_other_sessions_from_ending_and_no_run_files_outlive_the_registry() {
    let rig = rig("start-slow-kill").await;
    let (first, second) = (resolved(&rig.fx, "s1", "tok-1"), resolved(&rig.fx, "s2", "tok-2"));
    let (_first, _second) = (rig.start.start_claude_session(first).await.unwrap(), rig.start.start_claude_session(second).await.unwrap());
    assert_eq!(files_in(&rig), 4, "both runs hold their two files");
    let releases = [rig.backend.handle(0).unwrap().hold_kill(), rig.backend.handle(1).unwrap().hold_kill()];
    assert!(!rig.start.end_sessions(Duration::from_millis(300)).await, "the held kills outlast the bound");
    assert!(
        rig.backend.handle(0).unwrap().kill_started() && rig.backend.handle(1).unwrap().kill_started(),
        "both sessions were stopped although neither kill has finished"
    );
    let Rig { fx, start, runs, store, backend, exited: _, exit_writes } = rig;
    drop((start, runs));
    for release in releases {
        release.send(()).unwrap();
    }
    until("both runs' files to be removed with no registry left", || entries_in(&fx.settings_dir) == 0).await;
    assert_eq!(exit_writes.load(Ordering::SeqCst), 0, "no run a shutdown ended wrote an exit row");
    drop((store, backend));
}

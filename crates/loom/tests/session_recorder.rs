//! The store recorder against a real store: its futures resolve only when the DB thread has answered, and an id is not startable while a write
//! it is waiting for has not ended. A wait is on an observable event (the DB thread entering a job, a published snapshot), never a sleep.

#![allow(clippy::disallowed_methods, reason = "a test makes and removes its own temp home synchronously")]

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use loom::session_recorder::{session_config, RecorderSignals, StoreRecorder};
use loom_pty::fake::{fake_child, fake_child_with_pid};
use loom_session::{
    ExitReason, ExitRecord, ExitRow, HookKind, Kind, Queued, SessionConfig, SessionHandle, SessionRecorder, SessionRegistry,
    SpawnFailureInfo, StartError, NO_PID,
};
use loom_store::Store;

const BOUND: Duration = Duration::from_secs(30);

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

struct Home(PathBuf);

impl Drop for Home {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

async fn booted(tag: &str) -> TestResult<(Store, Home)> {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("sr-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    let home = Home(dir);
    Ok((Store::boot(&home.0).await?, home))
}

async fn seed(store: &Store, id: &str) -> TestResult {
    seed_with(store, id, 1).await
}

/// A live session the daemon has not given a turn: the column starts at 0 and only the actor's own edges may move it.
async fn seed_idle(store: &Store, id: &str) -> TestResult {
    seed_with(store, id, 0).await
}

async fn seed_with(store: &Store, id: &str, busy: u8) -> TestResult {
    let sql = format!(
        "INSERT OR IGNORE INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
         INSERT OR IGNORE INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');
         INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, created_at, last_activity)
         VALUES ('{id}', 'p', 'a', '/w', 'live', {busy}, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');"
    );
    Ok(store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await?)
}

/// A question of the given kind on `session`: a state name, or `dismissed-notice` (a notice with `dismissed_at` set).
async fn ask(store: &Store, session: &str, kind: &str) -> TestResult {
    let (state, dismissed) = if kind == "dismissed-notice" { ("notice", "'2026-01-02T00:00:00.000Z'") } else { (kind, "NULL") };
    let sql = format!(
        "INSERT INTO questions (id, project_id, session_id, title, state, dismissed_at, created_at)
         VALUES ('q-{kind}', 'p', '{session}', 't', '{state}', {dismissed}, '2026-01-01T00:00:00.000Z');"
    );
    Ok(store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await?)
}

async fn column(store: &Store, id: &str, column: &'static str) -> TestResult<Option<String>> {
    let id = id.to_owned();
    let sql = format!("SELECT CAST({column} AS TEXT) FROM sessions WHERE id = ?");
    Ok(store.call(move |conn| Ok(conn.query_row(&sql, [id.as_str()], |r| r.get::<_, Option<String>>(0))?)).await?)
}

/// Holds the DB thread at the end of the next job it runs, after the job's closure ran and before its caller is answered.
struct Gate {
    entered: Arc<Mutex<mpsc::Receiver<()>>>,
    release: mpsc::Sender<()>,
}

fn hold_next_job(store: &Store) -> Gate {
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let (armed, release_rx) = (AtomicBool::new(true), Mutex::new(release_rx));
    store.set_job_hook(move || {
        if armed.swap(false, Ordering::SeqCst) {
            let _ = entered_tx.send(());
            let _ = release_rx.lock().map(|rx| rx.recv());
        }
    });
    Gate { entered: Arc::new(Mutex::new(entered_rx)), release: release_tx }
}

impl Gate {
    async fn entered(&self) -> TestResult {
        let entered = Arc::clone(&self.entered);
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let entered = entered.lock().map_err(|_| "the gate's receiver is poisoned".to_owned())?;
            entered.recv_timeout(BOUND).map_err(|e| format!("the DB thread never ran the job: {e}"))
        })
        .await??;
        Ok(())
    }

    fn release(&self) -> TestResult {
        Ok(self.release.send(())?)
    }
}

/// Holds the DB thread inside a job queued BEFORE the write under test, so that write's closure has not run while the holder stands.
struct Blocker {
    release: mpsc::Sender<()>,
}

async fn block_db_thread(store: &Store) -> TestResult<Blocker> {
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let held = store.clone();
    tokio::spawn(async move {
        held.call(move |_| {
            let _ = entered_tx.send(());
            let _ = release_rx.recv();
            Ok(())
        })
        .await
    });
    tokio::task::spawn_blocking(move || entered_rx.recv_timeout(BOUND))
        .await?
        .map_err(|e| format!("the DB thread never entered the holder: {e}"))?;
    Ok(Blocker { release: release_tx })
}

impl Blocker {
    fn release(&self) -> TestResult {
        Ok(self.release.send(())?)
    }
}

/// Waits until a job sits in the DB thread's queue behind the one it is running.
async fn until_a_job_is_queued(store: &Store) {
    let started = Instant::now();
    while store.pending_jobs() == 0 {
        assert!(started.elapsed() < BOUND, "no job ever queued behind the holder");
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

#[derive(Default)]
struct Seen(Mutex<Vec<String>>);

impl Seen {
    fn push(&self, what: String) {
        if let Ok(mut seen) = self.0.lock() {
            seen.push(what);
        }
    }

    fn all(&self) -> Vec<String> {
        self.0.lock().map(|seen| seen.clone()).unwrap_or_default()
    }
}

impl RecorderSignals for Seen {
    fn questions_inbox_changed(&self, session_id: &str) {
        self.push(format!("inbox:{session_id}"));
    }

    fn session_changed(&self, session_id: &str) {
        self.push(format!("session:{session_id}"));
    }
}

fn poll_once<T>(future: &mut Pin<Box<dyn Future<Output = T> + Send>>) -> Poll<T> {
    future.as_mut().poll(&mut Context::from_waker(Waker::noop()))
}

fn exited() -> ExitRecord {
    ExitRecord { reason: ExitReason::Exited, code: Some(0), intended: false }
}

async fn until_row(handle: &SessionHandle, row: ExitRow) {
    let started = Instant::now();
    while handle.snapshot().exit_row != row {
        assert!(started.elapsed() < BOUND, "the exit row never reached {row:?}");
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

/// Starts `id` again as soon as the registry lets it: every refusal before that must be `ExitPending`.
async fn start_again_when_free(registry: &SessionRegistry, id: &str) -> TestResult {
    let started = Instant::now();
    loop {
        match registry.adopt(id, fake_child().0, SessionConfig::default()) {
            Ok(_) => return Ok(()),
            Err(StartError::ExitPending(_)) => {}
            Err(other) => return Err(format!("a start of an id with a pending exit write must be ExitPending, got {other:?}").into()),
        }
        assert!(started.elapsed() < BOUND, "the id was never freed");
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

#[tokio::test]
async fn the_exit_row_future_resolves_only_after_the_db_thread_has_answered() -> TestResult {
    let (store, _home) = booted("t1").await?;
    seed(&store, "s1").await?;
    let recorder = StoreRecorder::new(store.clone());
    let gate = hold_next_job(&store);
    let mut write = recorder.record_exit("s1", exited());
    assert!(poll_once(&mut write).is_pending(), "a recorder that answers before its write ran resolves on the first poll");
    gate.entered().await?;
    assert!(poll_once(&mut write).is_pending(), "the closure ran but the thread has not answered: the write has not ended");
    gate.release()?;
    write.await?;
    assert_eq!(column(&store, "s1", "process_state").await?.as_deref(), Some("exited"));
    assert_eq!(column(&store, "s1", "busy").await?.as_deref(), Some("0"));
    Ok(())
}

/// The exit write's closure has not run while the holder stands, so a registry that freed the id early would start it and the late exit row would
/// then land over the new incarnation's `live` row. Only the `ExitPending` assertion can fail on such a registry bug; the row check after the
/// release is the same as the one in the next test and stays out of this name.
#[tokio::test]
async fn a_start_of_the_id_is_exit_pending_while_its_exit_write_is_still_queued() -> TestResult {
    let (store, _home) = booted("t2q").await?;
    seed(&store, "s1").await?;
    let registry = SessionRegistry::new(Arc::new(StoreRecorder::new(store.clone())));
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, session_config())?;
    let holder = block_db_thread(&store).await?;
    fake.exit(0);
    until_a_job_is_queued(&store).await;
    assert_eq!(handle.snapshot().exit_row, ExitRow::Pending);
    assert!(matches!(registry.adopt("s1", fake_child().0, session_config()), Err(StartError::ExitPending(_))));
    holder.release()?;
    start_again_when_free(&registry, "s1").await?;
    Ok(())
}

/// The wait for the row is bounded for subscribers, never for the write: a write that has not even started past the bound settles failed, holds the id.
#[tokio::test]
async fn a_write_still_queued_past_the_bound_settles_failed_and_still_holds_the_id() -> TestResult {
    let (store, _home) = booted("t3q").await?;
    seed(&store, "s1").await?;
    let registry = SessionRegistry::new(Arc::new(StoreRecorder::new(store.clone())));
    let (child, fake) = fake_child();
    let cfg = SessionConfig { record_timeout: Duration::from_millis(50), ..session_config() };
    let handle = registry.adopt("s1", child, cfg)?;
    let holder = block_db_thread(&store).await?;
    fake.exit(0);
    until_a_job_is_queued(&store).await;
    until_row(&handle, ExitRow::Failed).await;
    assert!(
        matches!(registry.adopt("s1", fake_child().0, session_config()), Err(StartError::ExitPending(_))),
        "settled as failed, not yet written"
    );
    holder.release()?;
    start_again_when_free(&registry, "s1").await?;
    assert_eq!(column(&store, "s1", "process_state").await?.as_deref(), Some("exited"), "the queued write ran before the id was free");
    Ok(())
}

/// Here the closure has already run and only the thread's answer is outstanding (the hook runs after it), so this pins the answer, not the order.
#[tokio::test]
async fn a_start_of_the_id_is_exit_pending_until_the_thread_answers_a_write_that_already_ran() -> TestResult {
    let (store, _home) = booted("t2").await?;
    seed(&store, "s1").await?;
    let registry = SessionRegistry::new(Arc::new(StoreRecorder::new(store.clone())));
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, session_config())?;
    let gate = hold_next_job(&store);
    fake.exit(0);
    gate.entered().await?;
    assert_eq!(handle.snapshot().exit_row, ExitRow::Pending);
    assert!(matches!(registry.adopt("s1", fake_child().0, session_config()), Err(StartError::ExitPending(_))));
    gate.release()?;
    start_again_when_free(&registry, "s1").await?;
    store.session_set_process_state("s1".to_owned(), "live".to_owned()).await?;
    assert_eq!(column(&store, "s1", "process_state").await?.as_deref(), Some("live"), "the new incarnation's row is the last write");
    Ok(())
}

#[tokio::test]
async fn an_exit_that_moved_the_state_of_a_session_with_open_questions_signals_the_inbox_once_and_the_session_after_the_commit(
) -> TestResult {
    let (store, _home) = booted("t8").await?;
    seed(&store, "s1").await?;
    ask(&store, "s1", "pending").await?;
    let seen = Arc::new(Seen::default());
    let recorder = StoreRecorder::with_signals(store.clone(), seen.clone());
    let gate = hold_next_job(&store);
    let mut write = recorder.record_exit("s1", exited());
    assert!(poll_once(&mut write).is_pending());
    gate.entered().await?;
    assert!(poll_once(&mut write).is_pending());
    assert!(seen.all().is_empty(), "the closure ran but the write is not answered: nothing is signalled before the commit is known");
    gate.release()?;
    write.await?;
    assert_eq!(seen.all(), ["inbox:s1", "session:s1"]);
    Ok(())
}

#[tokio::test]
async fn an_exit_that_moved_nothing_signals_the_session_but_not_the_inbox() -> TestResult {
    let (store, _home) = booted("t9").await?;
    seed(&store, "s1").await?;
    ask(&store, "s1", "pending").await?;
    let seen = Arc::new(Seen::default());
    let recorder = StoreRecorder::with_signals(store.clone(), seen.clone());
    recorder.record_exit("s1", exited()).await?;
    recorder.record_exit("s1", exited()).await?;
    assert_eq!(seen.all(), ["inbox:s1", "session:s1", "session:s1"], "the second exit finds the state already exited");
    Ok(())
}

/// TS `setProcessState` calls `notifySessionChanged` with or without a row (db.ts 8258-8264); the fleet hub answers a row-less id with
/// `{t: "session:remove", id}` (fleet-hub.ts 135-136). Here the session signal is that same unconditional one.
#[tokio::test]
async fn an_exit_of_a_session_with_no_row_still_signals_the_session_and_never_the_inbox() -> TestResult {
    let (store, _home) = booted("t10").await?;
    let seen = Arc::new(Seen::default());
    StoreRecorder::with_signals(store.clone(), seen.clone()).record_exit("terminal-1", exited()).await?;
    assert_eq!(seen.all(), ["session:terminal-1"]);
    Ok(())
}

/// A frame per exit is what card 55de3b68 forbids: the state moved, but nothing in the inbox shows this session.
#[tokio::test]
async fn an_exit_that_moved_the_state_of_a_session_with_nothing_open_signals_no_inbox_frame() -> TestResult {
    let (store, _home) = booted("t10b").await?;
    seed(&store, "s1").await?;
    ask(&store, "s1", "dismissed-notice").await?;
    ask(&store, "s1", "cancelled").await?;
    let seen = Arc::new(Seen::default());
    StoreRecorder::with_signals(store.clone(), seen.clone()).record_exit("s1", exited()).await?;
    assert_eq!(seen.all(), ["session:s1"]);
    Ok(())
}

/// TS reads the open-questions predicate unguarded inside `setProcessState` (db.ts 3298-3304, 8262-8263): a failed read throws after the UPDATE.
#[tokio::test]
async fn a_failed_open_questions_read_fails_the_record_after_the_row_moved_and_signals_nothing() -> TestResult {
    let (store, _home) = booted("t10c").await?;
    seed(&store, "s1").await?;
    store.call(|conn| Ok(conn.execute_batch("DROP TABLE questions;")?)).await?;
    let seen = Arc::new(Seen::default());
    assert!(StoreRecorder::with_signals(store.clone(), seen.clone()).record_exit("s1", exited()).await.is_err());
    assert_eq!(column(&store, "s1", "process_state").await?.as_deref(), Some("exited"), "the exit write itself committed");
    assert!(seen.all().is_empty());
    Ok(())
}

#[tokio::test]
async fn a_failed_write_signals_nothing() -> TestResult {
    let (store, _home) = booted("t11").await?;
    seed(&store, "s1").await?;
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "CREATE TRIGGER no_exit BEFORE UPDATE OF process_state ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;
                 CREATE TRIGGER no_event BEFORE INSERT ON orchestration_events BEGIN SELECT RAISE(ABORT, 'no'); END;",
            )?)
        })
        .await?;
    let seen = Arc::new(Seen::default());
    let recorder = StoreRecorder::with_signals(store.clone(), seen.clone());
    assert!(recorder.record_exit("s1", exited()).await.is_err());
    assert!(Arc::new(recorder).record_exit_failed("s1", exited(), SpawnFailureInfo::build(10, None, false)).await.is_err());
    assert!(seen.all().is_empty());
    Ok(())
}

#[tokio::test]
async fn an_exit_with_a_spawn_failure_signals_the_session_once_after_its_commit() -> TestResult {
    let (store, _home) = booted("t12").await?;
    seed(&store, "s1").await?;
    let seen = Arc::new(Seen::default());
    let recorder = Arc::new(StoreRecorder::with_signals(store.clone(), seen.clone()));
    let gate = hold_next_job(&store);
    let mut write = recorder.record_exit_failed("s1", exited(), SpawnFailureInfo::build(10, None, false));
    assert!(poll_once(&mut write).is_pending());
    gate.entered().await?;
    assert!(seen.all().is_empty());
    gate.release()?;
    write.await?;
    assert_eq!(seen.all(), ["session:s1"]);
    Ok(())
}

/// The wait for the row is bounded for subscribers, never for the write: past the bound the exit settles as failed and the id stays held.
#[tokio::test]
async fn a_write_that_outlives_the_bound_settles_failed_and_still_holds_the_id() -> TestResult {
    let (store, _home) = booted("t3").await?;
    seed(&store, "s1").await?;
    let registry = SessionRegistry::new(Arc::new(StoreRecorder::new(store.clone())));
    let (child, fake) = fake_child();
    let cfg = SessionConfig { record_timeout: Duration::from_millis(50), ..session_config() };
    let handle = registry.adopt("s1", child, cfg)?;
    let gate = hold_next_job(&store);
    fake.exit(0);
    gate.entered().await?;
    until_row(&handle, ExitRow::Failed).await;
    assert!(
        matches!(registry.adopt("s1", fake_child().0, session_config()), Err(StartError::ExitPending(_))),
        "settled as failed, still writing"
    );
    gate.release()?;
    start_again_when_free(&registry, "s1").await?;
    assert_eq!(handle.snapshot().exit_row, ExitRow::Failed, "what the subscribers were told does not change");
    assert_eq!(column(&store, "s1", "process_state").await?.as_deref(), Some("exited"), "the write finished after the bound");
    Ok(())
}

#[tokio::test]
async fn a_failed_exit_write_settles_failed_leaves_the_row_alone_and_frees_the_id() -> TestResult {
    let (store, _home) = booted("t6").await?;
    seed(&store, "s1").await?;
    store
        .call(|conn| {
            Ok(conn
                .execute_batch("CREATE TRIGGER no_exit BEFORE UPDATE OF process_state ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;")?)
        })
        .await?;
    let registry = SessionRegistry::new(Arc::new(StoreRecorder::new(store.clone())));
    let (child, fake) = fake_child();
    let handle = registry.adopt("s1", child, session_config())?;
    fake.exit(0);
    until_row(&handle, ExitRow::Failed).await;
    start_again_when_free(&registry, "s1").await?;
    assert_eq!(column(&store, "s1", "process_state").await?.as_deref(), Some("live"));
    Ok(())
}

fn three_mib() -> Option<u64> {
    Some(3 * 1024 * 1024)
}

/// TS `onPtyExit`: an exit with no pid ever reported sets the session's last error and files `spawn_failed_no_pid`, after the exit row.
#[tokio::test]
async fn a_spawn_that_exits_with_no_pid_leaves_its_last_error_and_event_after_the_exit_row() -> TestResult {
    let (store, _home) = booted("t5").await?;
    seed(&store, "s1").await?;
    let registry = SessionRegistry::new(Arc::new(StoreRecorder::new(store.clone())));
    let (child, fake) = fake_child_with_pid(NO_PID);
    let cfg = SessionConfig { free_mem_bytes: three_mib, ..session_config() };
    let handle = registry.adopt("s1", child, cfg)?;
    fake.exit(1);
    until_row(&handle, ExitRow::Committed).await;
    assert_eq!(column(&store, "s1", "process_state").await?.as_deref(), Some("exited"));
    let error = column(&store, "s1", "last_error").await?.ok_or("the spawn failure sets the last error")?;
    assert!(
        error.starts_with("session spawn failed before it could start: the pty exited (code 1) before reporting a process id ("),
        "{error}"
    );
    assert!(error.contains("ms after spawn, 3 MB free host memory"), "{error}");
    let detail = store
        .call(|conn| {
            Ok(conn.query_row(
                "SELECT detail_json FROM orchestration_events WHERE kind = 'spawn_failed_no_pid' AND worker_session_id = 's1'",
                [],
                |r| r.get::<_, String>(0),
            )?)
        })
        .await?;
    let detail: serde_json::Value = serde_json::from_str(&detail)?;
    assert_eq!((detail["code"].as_u64(), detail["freeMemBytes"].as_u64()), (Some(1), Some(3 * 1024 * 1024)));
    Ok(())
}

#[tokio::test]
async fn the_spawn_failure_row_carries_the_report_the_actor_built() -> TestResult {
    let (store, _home) = booted("t7").await?;
    seed(&store, "s1").await?;
    let recorder = Arc::new(StoreRecorder::new(store.clone()));
    let info = SpawnFailureInfo::build(5_200, Some(3 * 1024 * 1024), true);
    recorder.record_exit_failed("s1", exited(), info).await?;
    assert_eq!(column(&store, "s1", "last_error").await?, Some(info.last_error(Some(0))));
    Ok(())
}

/// Seeds a manager `m1` with one live child.
async fn seed_manager_with_a_live_child(store: &Store) -> TestResult {
    seed(store, "m1").await?;
    let sql = "UPDATE sessions SET role = 'manager' WHERE id = 'm1';
               INSERT INTO sessions (id, project_id, agent_id, cwd, process_state, busy, role, parent_session_id, created_at, last_activity)
               VALUES ('w1', 'p', 'a', '/w', 'live', 1, 'worker', 'm1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');";
    Ok(store.call(move |conn| Ok(conn.execute_batch(sql)?)).await?)
}

/// F1 through the PRODUCTION chain: the registry over `RunEndRecorder` over the store recorder. A manager with a live child whose spawn never
/// reported a pid ends with the whole orphaned-fleet banner as its last error, and the failure's event first: the reference writes the failure,
/// then archives. A recorder that files the failure as a second write after the archive, or a layer that does not forward the failed exit, breaks it.
#[tokio::test]
async fn a_manager_with_a_live_child_whose_spawn_failed_ends_with_the_whole_banner_through_the_production_recorder_chain() -> TestResult {
    use loom::spawn::run_end::{LateRegistry, RunEndRecorder};

    let (store, _home) = booted("t13").await?;
    seed_manager_with_a_live_child(&store).await?;
    let late: LateRegistry = Arc::default();
    let recorder = RunEndRecorder::new(Arc::new(StoreRecorder::new(store.clone())), Arc::default(), Arc::clone(&late));
    let registry = SessionRegistry::new(Arc::new(recorder));
    late.set(registry.downgrade()).map_err(|_| "the registry was set twice")?;
    let (child, fake) = fake_child_with_pid(NO_PID);
    let handle = registry.adopt("m1", child, session_config())?;
    fake.exit(1);
    until_row(&handle, ExitRow::Committed).await;
    assert_eq!(column(&store, "m1", "process_state").await?.as_deref(), Some("exited"));
    let banner = "[loom:orphaned-fleet] This manager exited while 1 worker(s)/child session(s) were still live — they are now parentless. Resume this \
                  session (it will re-adopt them), or start a manager for this project and have the Platform Lead (session_adopt_orphaned_workers) or \
                  the owner (POST /api/sessions/m1/adopt-orphaned-workers) hand them to it. Loom did NOT auto-archive so this stays visible.";
    assert_eq!(column(&store, "m1", "last_error").await?.as_deref(), Some(banner));
    assert_eq!(column(&store, "m1", "archived_at").await?, None);
    let kinds = store
        .call(|conn| {
            let mut stmt = conn.prepare("SELECT kind FROM orchestration_events ORDER BY seq")?;
            let kinds = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            Ok(kinds)
        })
        .await?;
    assert_eq!(kinds, ["spawn_failed_no_pid", "manager_exited_with_live_workers"]);
    Ok(())
}

#[test]
fn the_daemons_session_config_wires_the_host_memory_probe() {
    let probe = session_config().free_mem_bytes;
    assert!(probe().is_some_and(|bytes| bytes > 0), "an unwired probe reads None");
}

fn turn(text: &str) -> Queued {
    Queued::new(text, Kind::Agent).from_sender("w")
}

/// A session of the real actor over the real recorder and store, ready for a turn.
async fn live(store: &Store, id: &str) -> TestResult<(SessionRegistry, SessionHandle)> {
    seed_idle(store, id).await?;
    let registry = SessionRegistry::new(Arc::new(StoreRecorder::new(store.clone())));
    let handle = registry.adopt(id, fake_child().0, session_config())?;
    handle.mark_ready().await?;
    Ok((registry, handle))
}

/// The edge is queued on the writer before the actor answers, so a read made after the answer is behind it on the DB thread: no wait is needed.
async fn stop_hook(handle: &SessionHandle) {
    let ticket = handle.deliver_hook(HookKind::Stop).map(|queued| queued.ticket);
    if let Ok(ticket) = ticket {
        handle.hooks_applied_through(ticket, BOUND).await;
    }
}

#[tokio::test]
async fn a_turn_the_actor_starts_and_ends_moves_the_store_column_and_stamps_the_activity() -> TestResult {
    let (store, _home) = booted("b1").await?;
    let (_registry, handle) = live(&store, "s1").await?;
    assert_eq!(column(&store, "s1", "busy").await?.as_deref(), Some("0"));
    handle.enqueue(turn("go"), false).await?;
    assert_eq!(column(&store, "s1", "busy").await?.as_deref(), Some("1"), "the delivery's rising edge reached the row");
    let stamped = column(&store, "s1", "last_activity").await?;
    assert_ne!(stamped.as_deref(), Some("2026-01-01T00:00:00.000Z"), "TS setBusy re-stamps last_activity");
    store.call(|conn| Ok(conn.execute_batch("UPDATE sessions SET last_activity = 'before-the-stop' WHERE id = 's1'")?)).await?;
    stop_hook(&handle).await;
    assert_eq!(column(&store, "s1", "busy").await?.as_deref(), Some("0"), "the Stop hook's falling edge reached the row");
    let stamped = column(&store, "s1", "last_activity").await?;
    assert_ne!(stamped.as_deref(), Some("before-the-stop"), "the falling edge stamps the activity too");
    Ok(())
}

/// Every reader of the column goes through the row: the REST list and get, the archive and the feed (serialised `Session`), the home page and the
/// MCP projections. Each is pinned at the row they read, which no test here wrote by hand.
#[tokio::test]
async fn the_row_a_reader_loads_shows_a_session_busy_while_its_turn_runs_and_idle_after() -> TestResult {
    let (store, _home) = booted("b2").await?;
    let (_registry, handle) = live(&store, "s1").await?;
    handle.enqueue(turn("go"), false).await?;
    let listed = store.list_sessions().await?;
    let row = listed.iter().find(|item| item.session.id == "s1").ok_or("the session is not listed")?;
    assert!(row.session.busy);
    assert_eq!(serde_json::to_value(row)?["busy"], true, "the REST list and the feed serialise the flag");
    let got = store.session_get("s1".to_owned()).await?.ok_or("no row")?;
    assert_eq!(serde_json::to_value(&got)?["busy"], true, "the REST get serialises the flag");
    stop_hook(&handle).await;
    let after = store.session_get("s1".to_owned()).await?.ok_or("no row")?;
    assert_eq!(serde_json::to_value(&after)?["busy"], false);
    Ok(())
}

/// The boot reconcile reads the row as the crash left it (`recovered`, which `main` turns into `busy_at_crash`) and only then zeroes it.
#[tokio::test]
async fn a_boot_after_a_crash_mid_turn_recovers_the_session_busy_and_one_that_was_idle_not() -> TestResult {
    let (store, _home) = booted("b6").await?;
    let (_registry, working) = live(&store, "mid").await?;
    let (_idle_registry, resting) = live(&store, "idle").await?;
    working.enqueue(turn("go"), false).await?;
    resting.enqueue(turn("go"), false).await?;
    stop_hook(&resting).await;
    let recovered = store.session_recover_stale().await?;
    let busy_at_crash = |id: &str| recovered.iter().find(|s| s.id == id).map(|s| s.busy);
    assert_eq!(busy_at_crash("mid"), Some(true));
    assert_eq!(busy_at_crash("idle"), Some(false), "the control: a session whose turn had ended is not reported busy");
    assert_eq!(column(&store, "mid", "busy").await?.as_deref(), Some("0"), "the reconcile zeroes it after reading");
    Ok(())
}

#[tokio::test]
async fn the_mid_turn_sampler_compare_and_set_writes_only_while_the_turn_runs() -> TestResult {
    let (store, _home) = booted("b7").await?;
    let (_registry, handle) = live(&store, "s1").await?;
    let counters = loom_store::ContextCounters { input_tokens: 10, turns: 1, model: None };
    handle.enqueue(turn("go"), false).await?;
    let sample = |counters: loom_store::ContextCounters| store.session_set_context_counters_if_unchanged("s1".to_owned(), counters, None);
    assert!(sample(counters.clone()).await?, "busy, and the counters unmeasured");
    stop_hook(&handle).await;
    assert!(!sample(counters).await?, "the turn ended");
    Ok(())
}

/// The edge's own write can fail or find the writer's queue full; the actor goes on with its turn.
#[tokio::test]
async fn a_busy_edge_that_cannot_be_written_never_stops_the_actor() -> TestResult {
    let (store, _home) = booted("b9").await?;
    let (_registry, handle) = live(&store, "s1").await?;
    let refuse = "CREATE TRIGGER no_busy BEFORE UPDATE OF busy ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;";
    store.call(move |conn| Ok(conn.execute_batch(refuse)?)).await?;
    assert!(handle.enqueue(turn("one"), false).await.is_ok());
    assert!(handle.snapshot().busy, "the live state still shows the turn");
    assert_eq!(column(&store, "s1", "busy").await?.as_deref(), Some("0"), "the refused write left the column as it was");
    stop_hook(&handle).await;
    let holder = block_db_thread(&store).await?;
    while store.submit(|_| Ok(())).is_ok() {}
    assert!(store.submit(|_| Ok(())).is_err(), "the writer's queue is full");
    assert!(handle.enqueue(turn("two"), false).await.is_ok(), "an edge the full queue refuses does not stop the actor");
    assert!(handle.snapshot().busy && handle.snapshot().alive);
    holder.release()?;
    Ok(())
}

/// An edge that reaches the writer after the exit row (a recorder that delays it) must not resurrect busy: the row stays exited and idle.
#[tokio::test]
async fn a_rising_edge_that_lands_after_the_exit_row_does_not_leave_the_session_busy() -> TestResult {
    let (store, _home) = booted("b8").await?;
    seed_idle(&store, "s1").await?;
    let recorder = StoreRecorder::new(store.clone());
    recorder.record_exit("s1", exited()).await?;
    recorder.record_busy("s1", true);
    assert_eq!(column(&store, "s1", "process_state").await?.as_deref(), Some("exited"));
    assert_eq!(column(&store, "s1", "busy").await?.as_deref(), Some("0"));
    Ok(())
}

#[tokio::test]
async fn an_edge_is_on_the_writer_before_record_busy_returns() -> TestResult {
    let (store, _home) = booted("b8o").await?;
    seed_idle(&store, "s1").await?;
    let recorder = StoreRecorder::new(store.clone());
    recorder.record_busy("s1", true);
    let probe = store.submit(|conn| Ok(conn.query_row("SELECT busy FROM sessions WHERE id = 's1'", [], |r| r.get::<_, i64>(0))?))?;
    assert_eq!(probe.await?, 1, "a job queued right after the call runs behind the edge");
    recorder.record_busy("s1", false);
    let probe = store.submit(|conn| Ok(conn.query_row("SELECT busy FROM sessions WHERE id = 's1'", [], |r| r.get::<_, i64>(0))?))?;
    assert_eq!(probe.await?, 0);
    Ok(())
}

#[tokio::test]
async fn a_committed_edge_signals_the_session_and_a_refused_one_signals_nothing() -> TestResult {
    let (store, _home) = booted("b4").await?;
    seed_idle(&store, "s1").await?;
    let seen = Arc::new(Seen::default());
    let recorder = StoreRecorder::with_signals(store.clone(), seen.clone());
    recorder.record_busy("s1", true);
    let started = Instant::now();
    while seen.all().is_empty() {
        assert!(started.elapsed() < BOUND, "a committed edge was never announced");
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert_eq!(seen.all(), ["session:s1"]);
    Ok(())
}

async fn exhaust(store: &Store, id: &str) -> TestResult {
    let (at, error) = (Some("2026-01-02T00:00:00.000Z".to_owned()), Some("Context exhausted: full".to_owned()));
    store.session_set_context_exhausted(id.to_owned(), at, error).await?;
    Ok(())
}

#[tokio::test]
async fn a_turn_that_starts_clears_the_context_exhaustion_mark_and_one_that_ends_leaves_it() -> TestResult {
    let (store, _home) = booted("b10").await?;
    let (_registry, handle) = live(&store, "s1").await?;
    exhaust(&store, "s1").await?;
    stop_hook(&handle).await;
    assert!(column(&store, "s1", "context_exhausted_at").await?.is_some(), "a falling edge never clears the mark");
    handle.enqueue(turn("go"), false).await?;
    assert_eq!(column(&store, "s1", "context_exhausted_at").await?, None, "the rising edge clears it");
    assert_eq!(column(&store, "s1", "last_error").await?, None, "and the error that carried its prefix");
    Ok(())
}

/// Both halves of the announcement: the committed edge above, and here the refused one. The live session's edge is queued after the exited one's, so
/// its signal arriving means the exited one's answer has been handled first.
#[tokio::test]
async fn an_edge_the_writer_refuses_signals_nothing() -> TestResult {
    let (store, _home) = booted("b4r").await?;
    seed_idle(&store, "gone").await?;
    seed_idle(&store, "live").await?;
    store.call(|conn| Ok(conn.execute_batch("UPDATE sessions SET process_state = 'exited' WHERE id = 'gone'")?)).await?;
    let seen = Arc::new(Seen::default());
    let recorder = StoreRecorder::with_signals(store.clone(), seen.clone());
    recorder.record_busy("gone", true);
    recorder.record_busy("live", true);
    let started = Instant::now();
    while seen.all().is_empty() {
        assert!(started.elapsed() < BOUND, "the live session's edge was never announced");
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert_eq!(seen.all(), ["session:live"], "the refused edge of the exited row was not announced");
    assert_eq!(column(&store, "gone", "busy").await?.as_deref(), Some("0"));
    Ok(())
}

/// A starting row is not exited: its first turn may begin before the row says live.
#[tokio::test]
async fn an_edge_on_a_starting_row_is_written() -> TestResult {
    let (store, _home) = booted("b5s").await?;
    seed_idle(&store, "s1").await?;
    store.call(|conn| Ok(conn.execute_batch("UPDATE sessions SET process_state = 'starting' WHERE id = 's1'")?)).await?;
    StoreRecorder::new(store.clone()).record_busy("s1", true);
    assert_eq!(column(&store, "s1", "busy").await?.as_deref(), Some("1"));
    Ok(())
}

/// The edge's two writes are one transaction: a clear the store refuses takes the busy write with it, so what the log says was not written was not.
#[tokio::test]
async fn a_rising_edge_whose_exhaustion_clear_fails_leaves_the_column_idle() -> TestResult {
    let (store, _home) = booted("b10t").await?;
    seed_idle(&store, "s1").await?;
    exhaust(&store, "s1").await?;
    let refuse = "CREATE TRIGGER no_clear BEFORE UPDATE OF context_exhausted_at ON sessions BEGIN SELECT RAISE(ABORT, 'no'); END;";
    store.call(move |conn| Ok(conn.execute_batch(refuse)?)).await?;
    StoreRecorder::new(store.clone()).record_busy("s1", true);
    assert_eq!(column(&store, "s1", "busy").await?.as_deref(), Some("0"), "the busy write rolled back with the clear");
    assert!(column(&store, "s1", "context_exhausted_at").await?.is_some());
    Ok(())
}

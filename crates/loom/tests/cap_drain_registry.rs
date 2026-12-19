//! The drain over a real registry: a replay is admitted by the same seat count a manual spawn meets, so a recycle in flight is one seat, and no
//! replay starts inside a recycle's window. Two starts are ordered by explicit phases (a prepare step that says it has entered and then waits for
//! the test), never by a sleep.

use std::convert::Infallible;
use std::future::Future;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use loom::cap_drain::{CapDrain, DrainError, DrainHost, DrainSuppression};
use loom::cap_queue::{CapQueue, CapQueueEntry, ReviewTarget};
use loom_pty::fake::FakeBackend;
use loom_pty::{PtyBackend, SpawnSpec};
use loom_session::{
    ClaimKey, ClaimMode, Clock, ExitRecord, Held, RecordFuture, SessionConfig, SessionRecorder, SessionRegistry, StartWithError,
};
use tokio::sync::oneshot;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

const STUCK: Duration = Duration::from_secs(10);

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

struct Fixed;

impl Clock for Fixed {
    fn now_ms(&self) -> u64 {
        1_000
    }
}

fn spec() -> SpawnSpec {
    SpawnSpec::new("engine", ".")
}

fn held(task: &str, manager: &str) -> Held {
    Held { task_id: Some(task.to_owned()), manager_id: Some(manager.to_owned()), worker: true }
}

/// Replays a queued spawn through `start_with` at a cap, as the spawn route does.
struct RegistryHost {
    registry: SessionRegistry,
    cap: usize,
    started: Arc<Mutex<Vec<String>>>,
}

impl DrainHost for RegistryHost {
    fn spawn(&self, manager_id: &str, entry: &CapQueueEntry) -> impl Future<Output = Result<(), DrainError>> + Send {
        let (registry, started, cap) = (self.registry.clone(), Arc::clone(&self.started), self.cap);
        let id = format!("drained-{}", entry.queued.op_id);
        let task = entry.queued.task_id.clone().unwrap_or_default();
        let manager = manager_id.to_owned();
        async move {
            let claim = ClaimKey::new(ClaimMode::Spawn, held(&task, &manager)).with_cap(manager, cap);
            let backend: Arc<dyn PtyBackend> = Arc::new(FakeBackend::new());
            match registry.start_with(&id, claim, backend, SessionConfig::default(), |_| Ok::<_, Infallible>(spec())).await {
                Ok(_) => {
                    started.lock().map_err(|_| DrainError::Failed("poisoned".to_owned()))?.push(id);
                    Ok(())
                }
                Err(StartWithError::Start(error)) => Err(DrainError::from_start_error(&error)),
                Err(StartWithError::Prepare(never)) => match never {},
            }
        }
    }

    fn is_paused(&self, _manager_id: &str) -> bool {
        false
    }

    fn notify(&self, _manager_id: &str, _task_id: Option<&str>, _message: String) {}
}

struct Rig {
    registry: SessionRegistry,
    queue: Arc<Mutex<CapQueue>>,
    suppression: DrainSuppression,
    drain: CapDrain<RegistryHost>,
    started: Arc<Mutex<Vec<String>>>,
}

fn rig(cap: usize) -> Rig {
    let registry = SessionRegistry::new(Arc::new(Quiet));
    let queue = Arc::new(Mutex::new(CapQueue::new(Arc::new(Fixed), None)));
    let (suppression, started) = (DrainSuppression::default(), Arc::<Mutex<Vec<String>>>::default());
    let host = RegistryHost { registry: registry.clone(), cap, started: Arc::clone(&started) };
    let drain = CapDrain::new(Arc::clone(&queue), suppression.clone(), host);
    Rig { registry, queue, suppression, drain, started }
}

impl Rig {
    fn enqueue(&self, task: &str) -> TestResult {
        self.queue.lock().map_err(|_| "poisoned")?.record("m", "agent", Some(task), "kickoff", ReviewTarget::default());
        Ok(())
    }

    fn queued(&self) -> TestResult<usize> {
        Ok(self.queue.lock().map_err(|_| "poisoned")?.list_by_manager("m").len())
    }

    fn started(&self) -> TestResult<usize> {
        Ok(self.started.lock().map_err(|_| "poisoned")?.len())
    }

    /// A worker of `m` for task `t`, live.
    async fn start_predecessor(&self) -> TestResult {
        let backend: Arc<dyn PtyBackend> = Arc::new(FakeBackend::new());
        let claim = ClaimKey::new(ClaimMode::Spawn, held("t", "m"));
        self.registry
            .start_with("p", claim, backend, SessionConfig::default(), |_| Ok::<_, Infallible>(spec()))
            .await
            .map_err(|e| format!("{e:?}"))?;
        Ok(())
    }

    /// Starts the predecessor's recycle and returns once its prepare step is running, with a way to let it finish.
    async fn recycle_in_prepare(&self) -> TestResult<(tokio::task::JoinHandle<()>, mpsc::Sender<()>)> {
        let (entered, in_prepare) = oneshot::channel();
        let (release, gate) = mpsc::channel::<()>();
        let registry = self.registry.clone();
        let recycle = tokio::spawn(async move {
            let claim = ClaimKey::new(ClaimMode::Recycle, held("t", "m")).excluding("p");
            let backend: Arc<dyn PtyBackend> = Arc::new(FakeBackend::new());
            let prepare = move |_: &mut loom_session::Written| {
                let _ = entered.send(());
                let _ = gate.recv_timeout(STUCK);
                Ok::<_, Infallible>(spec())
            };
            let _ = registry.start_with("s", claim, backend, SessionConfig::default(), prepare).await;
        });
        in_prepare.await?;
        Ok((recycle, release))
    }
}

/// A recycle's Starting successor and its live predecessor are one seat, so with a cap of 2 a queued spawn is admitted into the other one; a count
/// that took them as two would refuse it, and the drain would put it back.
#[tokio::test]
async fn a_recycle_in_flight_is_one_seat_to_a_replay() -> TestResult {
    let rig = rig(2);
    rig.start_predecessor().await?;
    let (recycle, release) = rig.recycle_in_prepare().await?;
    rig.enqueue("t1")?;
    rig.enqueue("t2")?;
    rig.drain.maybe_drain("m").await;
    assert_eq!(rig.started()?, 1, "the first replay took the second seat");
    assert_eq!(rig.queued()?, 1, "the second found the cap full and went back to the queue, not dropped");
    release.send(())?;
    recycle.await?;
    Ok(())
}

/// The window the recycle holds suppression for: a drain inside it starts nothing even with a seat free, and the first one after it does.
#[tokio::test]
async fn no_replay_starts_inside_a_recycles_window() -> TestResult {
    let rig = rig(5);
    rig.start_predecessor().await?;
    let guard = rig.suppression.suppress("m");
    let (recycle, release) = rig.recycle_in_prepare().await?;
    rig.enqueue("t1")?;
    rig.drain.maybe_drain("m").await;
    assert_eq!((rig.started()?, rig.queued()?), (0, 1), "a seat was free, and still nothing started");
    release.send(())?;
    recycle.await?;
    drop(guard);
    rig.drain.maybe_drain("m").await;
    assert_eq!((rig.started()?, rig.queued()?), (1, 0));
    Ok(())
}

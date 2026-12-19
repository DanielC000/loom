//! Ends a run's ownership inside its exit write. The registry holds an id until the exit write has ended and only then forgets it (registry.rs
//! `forget`), and every route to an exit (the actor's, and the supervisor's after a panic) writes through the recorder, so a cleanup done here has
//! run before a later run of the id can be reserved. TS: `onExit` (host.ts:7529-7533).
//! @decision f11011ce — the cleanup runs BEFORE the store write and ends the run by its registration token; never move it after the write. The
//! registry's live slot is inserted before the actor runs (`launch`), so a child that has already exited still finds its run here.

use std::sync::{Arc, OnceLock};

use loom_session::{ExitRecord, RecordFuture, SessionRecorder, SpawnFailureInfo, WeakRegistry};

use crate::spawn::runs::SessionRuns;

/// The registry is made with this recorder, so it is handed over once it exists. A recorder asked about an exit before that has no run to end. It is
/// weak because the registry owns this recorder: a strong handle would be a cycle that keeps the store (and the fleet feed's) open forever, and a
/// failed upgrade means the daemon is stopping (`WeakRegistry::is_shutting_down`).
pub type LateRegistry = Arc<OnceLock<WeakRegistry>>;

pub struct RunEndRecorder {
    inner: Arc<dyn SessionRecorder>,
    runs: Arc<SessionRuns>,
    registry: LateRegistry,
}

impl RunEndRecorder {
    pub fn new(inner: Arc<dyn SessionRecorder>, runs: Arc<SessionRuns>, registry: LateRegistry) -> Self {
        Self { inner, runs, registry }
    }
}

/// @decision 5e4b0230 — an exit that `end_all` caused ends the run (its files go) but writes NO row and sends no signal: the reference's graceful
/// shutdown stops no session, so the rows stay `live`/`starting` with `last_activity` untouched; the next boot's `ReconcileSessions` step
/// (`boot::prepare`, `session_recover_stale`) marks them exited. The shutdown state is read from the
/// registry's shared flag, never from a successful upgrade: a registry that has already been dropped is a shutdown too.
impl SessionRecorder for RunEndRecorder {
    fn record_exit(&self, session_id: &str, exit: ExitRecord) -> RecordFuture {
        self.end_run_then(session_id, move |inner, id| inner.record_exit(id, exit))
    }

    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, info: SpawnFailureInfo) -> RecordFuture {
        self.end_run_then(session_id, move |inner, id| inner.record_exit_failed(id, exit, info))
    }

    fn record_busy(&self, session_id: &str, busy: bool) {
        self.inner.record_busy(session_id, busy);
    }
}

impl RunEndRecorder {
    /// Ends the run, then (unless the daemon is shutting down) hands the exit write to the inner recorder.
    fn end_run_then(
        &self,
        session_id: &str,
        write: impl FnOnce(Arc<dyn SessionRecorder>, &str) -> RecordFuture + Send + 'static,
    ) -> RecordFuture {
        let weak = self.registry.get();
        let shutting_down = weak.is_some_and(WeakRegistry::is_shutting_down);
        let run = weak.and_then(WeakRegistry::upgrade).and_then(|registry| registry.get(session_id)).map(|handle| handle.token());
        let (inner, runs, id) = (Arc::clone(&self.inner), Arc::clone(&self.runs), session_id.to_owned());
        Box::pin(async move {
            let ended = id.clone();
            let ending = match run {
                Some(run) => tokio::task::spawn_blocking(move || runs.on_exit(run, &ended)).await,
                None if shutting_down => tokio::task::spawn_blocking(move || runs.on_exit_of_id(&ended)).await,
                None => {
                    tracing::warn!(session = %id, "an exit with no registered run: nothing to end");
                    Ok(())
                }
            };
            if ending.is_err() {
                tracing::error!(session = %id, "ending the run's files failed; the exit row is written anyway");
            }
            if shutting_down {
                return Ok(());
            }
            write(inner, &id).await
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use loom_contract::secret::Secret;
    use loom_pty::KillMode;
    use loom_session::{SessionRegistry, SpawnFailureInfo};

    use super::*;
    use crate::spawn::session_files::SessionFilePaths;

    #[derive(Default)]
    struct Counting {
        exits: AtomicUsize,
        failures: AtomicUsize,
    }

    /// Counts the plain exit writes and the failed-exit writes apart.
    impl SessionRecorder for Counting {
        fn record_busy(&self, _session_id: &str, _busy: bool) {}

        fn record_exit(&self, _: &str, _: ExitRecord) -> RecordFuture {
            self.exits.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }

        fn record_exit_failed(self: Arc<Self>, _: &str, _: ExitRecord, _: SpawnFailureInfo) -> RecordFuture {
            self.failures.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }
    }

    /// An exit that carries a spawn failure follows the same state as the exit row: it reaches the inner recorder as the one failed-exit write
    /// outside a shutdown, and is no more written in a shutdown than any exit row.
    #[tokio::test]
    async fn the_failed_exit_is_forwarded_as_one_write_and_skipped_exactly_when_the_exit_row_is() {
        let inner = Arc::new(Counting::default());
        let late: LateRegistry = Arc::new(OnceLock::new());
        let recorder = Arc::new(RunEndRecorder::new(inner.clone(), Arc::new(SessionRuns::default()), Arc::clone(&late)));
        let registry = SessionRegistry::new(Arc::new(Counting::default()));
        late.set(registry.downgrade()).ok();
        let info = SpawnFailureInfo::build(10, None, false);
        let exit = ExitRecord { reason: loom_session::ExitReason::Exited, code: Some(1), intended: false };
        let writes = || (inner.exits.load(Ordering::SeqCst), inner.failures.load(Ordering::SeqCst));
        recorder.record_exit("s1", exit).await.unwrap();
        assert_eq!(writes(), (1, 0), "an ordinary exit is the plain write");
        Arc::clone(&recorder).record_exit_failed("s1", exit, info).await.unwrap();
        assert_eq!(writes(), (1, 1), "a failed exit is the one failed-exit write, not an exit row and a second write");
        assert!(registry.end_all(KillMode::Hard, Duration::from_secs(1)).await);
        recorder.record_exit("s1", exit).await.unwrap();
        Arc::clone(&recorder).record_exit_failed("s1", exit, info).await.unwrap();
        assert_eq!(writes(), (1, 1), "a shutdown's exit writes neither");
    }

    /// A registry that is already gone is a shutdown's too, whether or not `end_all` ran: the run is still ended, by its id, and no row is written.
    #[tokio::test]
    async fn a_slow_kill_that_outlives_the_registry_still_ends_the_run_and_writes_no_row() {
        let inner = Arc::new(Counting::default());
        let (runs, late): (Arc<SessionRuns>, LateRegistry) = (Arc::default(), Arc::new(OnceLock::new()));
        let recorder = RunEndRecorder::new(inner.clone(), Arc::clone(&runs), Arc::clone(&late));
        let registry = SessionRegistry::new(Arc::new(Counting::default()));
        late.set(registry.downgrade()).ok();
        let token = Secret::from("tok-1");
        runs.offer(
            "s1",
            &token,
            &Secret::from("mcp-1"),
            SessionFilePaths { settings: "settings.json".into(), mcp_config: "mcp.json".into() },
        );
        assert!(runs.verify_hook_token("s1", "tok-1") && runs.check_mcp_token("s1", "mcp-1") == Some(true));
        drop(registry);
        let exit = ExitRecord { reason: loom_session::ExitReason::Exited, code: Some(1), intended: false };
        recorder.record_exit("s1", exit).await.unwrap();
        assert!(!runs.verify_hook_token("s1", "tok-1"), "the run was ended by its id");
        assert_eq!(runs.check_mcp_token("s1", "mcp-1"), None, "and its MCP token went with it");
        assert_eq!(inner.exits.load(Ordering::SeqCst), 0, "and no row was written");
    }
}

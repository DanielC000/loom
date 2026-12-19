//! What a caller of a session sees: the errors, the outcome of an enqueue, the published snapshot and the recorder a session reports its end to.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::phase::DrainBlock;
use crate::plan_drain::DrainConfig;
use crate::spawn_failure::SpawnFailureInfo;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SessionError {
    /// The actor ended before it answered: a dropped reply sender surfaces as this, never as a hang.
    #[error("the session's actor is gone")]
    ActorGone,
    /// A state the actor's own rules say cannot happen (the reference throws; the actor refuses and keeps running).
    #[error("session invariant violated: {0}")]
    Invariant(&'static str),
    /// The process tree could not be taken down (its kill panicked on its blocking thread): the session may still be running.
    #[error("the session's process tree could not be stopped: {0}")]
    StopFailed(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DropReason {
    /// TS `session-dead`: the session is not alive.
    SessionDead,
    /// TS `modal-held`: a human message while a modal holds the screen.
    ModalHeld,
}

/// TS `EnqueueResult`'s `deliveryState`, with the queued position and how long the session has been busy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EnqueueOutcome {
    HandedOff,
    /// `position` is the entry's real 1-based place in the queue after the attempt, not where it was inserted.
    Queued {
        position: usize,
        busy_for_ms: Option<u64>,
    },
    Dropped(DropReason),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExitReason {
    /// The process ended (on its own or through a stop).
    Exited,
    /// The actor panicked; the registry took the process tree down.
    ActorPanicked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExitRecord {
    pub reason: ExitReason,
    pub code: Option<u32>,
    /// A stop was asked for (TS `PtyHostEvents.onExit`'s `intended`, `live.stopping`): a graceful or hard stop through the actor, or a process-tree
    /// kill through [`SessionHandle::kill_tree`](crate::SessionHandle::kill_tree). An exit nobody asked for is not intended.
    pub intended: bool,
}

/// The recorder could not write the exit row.
#[derive(Debug, thiserror::Error)]
#[error("the exit row was not written: {0}")]
pub struct RecordError(pub String);

pub type RecordFuture = Pin<Box<dyn Future<Output = Result<(), RecordError>> + Send>>;

/// Where a session reports its end.
///
/// **The contract: a returned future resolves only when its write has ENDED** (committed, failed, or its writer is gone, which resolves `Err`),
/// never when the write was merely queued or handed to another thread. The registry holds a session's id until it resolves, so that a new
/// incarnation's start row can never be overtaken by the old exit row. A recorder that resolves early cannot be detected and breaks that
/// guarantee: a writer thread that serialises its writes keeps the order only for a recorder that honours this.
///
/// The actor waits for the future bounded by [`SessionConfig::record_timeout`] before it settles the exit for subscribers (a slow store settles as
/// `Failed` and still fans out), and then keeps waiting, unbounded and never aborting it, before the id is released.
pub trait SessionRecorder: Send + Sync + 'static {
    fn record_exit(&self, session_id: &str, exit: ExitRecord) -> RecordFuture;

    /// The exit of a spawn that never reported a pid (TS `onPtyExit`, service.ts:10190-10225): the exit row, the session's `lastError` and the
    /// `spawn_failed_no_pid` event, then the archive decision, as ONE write (the reference archives last, so a write that files the failure after
    /// the archive overwrites a kept-visible manager's banner). Same contract as [`SessionRecorder::record_exit`]. No default: every recorder decides.
    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, info: SpawnFailureInfo) -> RecordFuture;

    /// The turn's edge (TS `onBusy`, `handleBusyEdge`), reported from the actor's own step and never awaited. **The write must be queued before this
    /// returns**, so edges, and an exit that follows, reach a serialising writer in the order the actor made them; and it is best-effort: a write
    /// that fails or cannot be queued is logged, never an error to the actor (`@decision b96529d1`). No default, and a recorder that wraps another
    /// must forward it: a silent no-op here loses every edge of the daemon.
    fn record_busy(&self, session_id: &str, busy: bool);
}

/// Where the exit row of a session stands. Reachability flips with `Snapshot::alive` at once; a subscriber that notifies (a fleet fan-out, a
/// session-changed event) acts only on a settled row. `Failed` settles too: the reference tells its viewers of an exit even when the row's write
/// throws (`pty/host.ts` 7539 broadcasts before `onExit` at 7553), so a failed write must not leave them waiting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExitRow {
    NotExited,
    Pending,
    Committed,
    Failed,
}

impl ExitRow {
    pub fn is_settled(self) -> bool {
        matches!(self, ExitRow::Committed | ExitRow::Failed)
    }
}

/// One session's exit write, the one path both the actor and the registry's panic path take. The write runs in its own task, so a recorder that
/// panics settles the row as `Failed` instead of unwinding into the caller.
///
/// **It is never aborted.** `settle` gives subscribers an answer at the bound, but a write already handed to a store's writer thread cannot be
/// recalled, and it would commit after the id was freed and overwrite the row of a new incarnation. So the id is held until [`ExitWrite::ended`]
/// returns. That wait cannot outlive the runtime: the task is dropped with it, and a store whose writer is gone resolves the future with `Err`.
pub(crate) struct ExitWrite {
    session_id: Arc<str>,
    write: JoinHandle<Result<(), RecordError>>,
    end: WriteEnd,
    finished: bool,
}

/// Says that an exit write has ended, to a party that does not own the write: the supervisor, when the actor that started it panicked.
#[derive(Clone)]
pub(crate) struct WriteEnd(watch::Receiver<bool>);

impl WriteEnd {
    /// Returns when the write has ended, whatever the outcome (a panic or an abort of its task included).
    pub(crate) async fn wait(mut self) {
        let _ = self.0.wait_for(|ended| *ended).await;
    }
}

/// Where an actor leaves the end of its exit write for its supervisor, which awaits it too when the actor panics after starting it.
pub(crate) type PendingWrite = Arc<std::sync::Mutex<Option<WriteEnd>>>;

/// Sets the end flag when the write's task finishes, however it finishes.
struct EndOnDrop(watch::Sender<bool>);

impl Drop for EndOnDrop {
    fn drop(&mut self) {
        self.0.send_replace(true);
    }
}

impl ExitWrite {
    pub(crate) fn start(
        recorder: &Arc<dyn SessionRecorder>,
        session_id: &Arc<str>,
        record: ExitRecord,
        failure: Option<SpawnFailureInfo>,
    ) -> Self {
        let (end_tx, end_rx) = watch::channel(false);
        let (recorder, id) = (Arc::clone(recorder), Arc::clone(session_id));
        // The recorder is called inside the task, so a recorder that panics when it is called settles the row as `Failed` like one that panics
        // while it runs. The event is requested only once the row has ended: the reference files it after the row.
        let write = tokio::spawn(async move {
            let _end = EndOnDrop(end_tx);
            match failure {
                Some(info) => Arc::clone(&recorder).record_exit_failed(&id, record, info).await,
                None => recorder.record_exit(&id, record).await,
            }
        });
        Self { session_id: Arc::clone(session_id), write, end: WriteEnd(end_rx), finished: false }
    }

    /// A handle on this write's end that outlives this value.
    pub(crate) fn end_signal(&self) -> WriteEnd {
        self.end.clone()
    }

    /// Waits up to `bound` for the write and says where the row stands; a write that outlives the bound settles as `Failed` and keeps running.
    pub(crate) async fn settle(&mut self, bound: Duration) -> ExitRow {
        let id = &self.session_id;
        match tokio::time::timeout(bound, &mut self.write).await {
            Ok(joined) => {
                self.finished = true;
                match joined {
                    Ok(Ok(())) => ExitRow::Committed,
                    Ok(Err(error)) => {
                        tracing::error!(session = %id, %error, "the exit row failed; settling the exit as failed");
                        ExitRow::Failed
                    }
                    Err(error) => {
                        tracing::error!(session = %id, %error, "the exit row's recorder did not finish; settling the exit as failed");
                        ExitRow::Failed
                    }
                }
            }
            Err(_) => {
                tracing::error!(session = %id, "the exit row has not committed in time; settling the exit as failed and holding the id until the write ends");
                ExitRow::Failed
            }
        }
    }

    /// Returns when the write has ended, whatever the outcome; the id may be released then and not before.
    pub(crate) async fn ended(self) {
        if !self.finished {
            if let Err(error) = self.write.await {
                tracing::error!(session = %self.session_id, %error, "the exit row's recorder did not finish");
            }
        }
    }
}

/// What the actor publishes after every state change; a reader never sends the actor a message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub alive: bool,
    pub ready: bool,
    pub busy: bool,
    /// The usage-limit hold: set by a cap's StopFailure, lifted only by the resume step.
    pub rate_limited: bool,
    pub stopping: bool,
    pub queued: usize,
    pub submit_generation: u64,
    pub exit: Option<ExitRecord>,
    pub exit_row: ExitRow,
    /// How many hooks the actor has applied; a hook's sequence number is its place in this count (`SessionHandle::hooks_applied_through`).
    pub hooks_applied: u64,
    /// TS `getDrainBlock`, published with every state change so a list of sessions sends no message.
    pub drain_block: Option<DrainBlock>,
    /// When the published `drain_block` stops being current without any event (a timed hold ends): a reader at or after it asks the actor.
    pub drain_block_until_ms: Option<u64>,
}

/// The default tick of the queue reconcile (`watchers.reconcileMs`).
pub const DEFAULT_RECONCILE_EVERY: Duration = Duration::from_millis(10_000);

/// How long the actor waits for the exit row before it settles the exit as failed.
pub const DEFAULT_RECORD_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug)]
pub struct SessionConfig {
    pub drain: DrainConfig,
    pub reconcile_every: Duration,
    pub record_timeout: Duration,
    /// Host free memory for a spawn-failure report (`os.freemem()` in the reference); the daemon wires the real probe.
    pub free_mem_bytes: fn() -> Option<u64>,
    /// The session starts with the usage-limit hold already in force: its row is parked, so nothing may drain until the watcher resumes it.
    pub initial_rate_limit_hold: bool,
    /// The session will be given a startup prompt: until its delivery has queued it (or given up), nothing else may be written ahead of it.
    pub kickoff_pending: bool,
}

fn no_free_mem_probe() -> Option<u64> {
    None
}

impl Default for SessionConfig {
    fn default() -> Self {
        Self {
            drain: DrainConfig::default(),
            reconcile_every: DEFAULT_RECONCILE_EVERY,
            record_timeout: DEFAULT_RECORD_TIMEOUT,
            free_mem_bytes: no_free_mem_probe,
            initial_rate_limit_hold: false,
            kickoff_pending: false,
        }
    }
}

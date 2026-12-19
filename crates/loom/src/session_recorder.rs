//! Where a session's end is written: the exit row and, for a spawn that never reported a pid, its `lastError` and event.
//!
//! The recorder returns the store's own future and wraps it in nothing: no timeout, no `select!`, no spawned task. A `Store` call answers only after
//! the DB thread has run its closure, so the future resolves when the write has ENDED, which is the contract the registry holds an id for
//! (`SessionRecorder`, docs/decisions/fcd0fa07-session-hook-queue-barrier-and-exit-row.md). The registry never aborts that future either, so a write
//! the timeout settled as failed still finishes before the id can start again, and a late exit row can never land over a newer incarnation's row.

use std::sync::Arc;

use loom_session::{ExitRecord, RecordError, RecordFuture, SessionConfig, SessionRecorder, SpawnFailureInfo};
use loom_store::{CrashFiling, ExitFiled, SpawnFailureWrite, Store};
use tokio_util::sync::CancellationToken;

use crate::host_memory::host_available_memory;
use crate::recycle::RECOVERABLE_ROLES;

/// What a committed session-end write tells the rest of the daemon (TS `db.setProcessState`, `setBusy`, `setLastError`). The real emitters (the
/// WebSocket fan-out and the decision-inbox notify) are 3c-4b's; a signal is only ever sent after the write's commit.
pub trait RecorderSignals: Send + Sync + 'static {
    /// The exit row moved `process_state` and the session has a question the inbox shows (`notifyQuestionsIfSessionHasOpen`, decision 55de3b68);
    /// the recorder checks both before it calls this.
    fn questions_inbox_changed(&self, session_id: &str);
    /// A session write was committed (`notifySessionChanged`), whether or not the id has a row: the fleet hub turns a row-less id into `session:remove`.
    fn session_changed(&self, session_id: &str);
}

/// The signals of a recorder nothing listens to.
pub struct NoSignals;

impl RecorderSignals for NoSignals {
    fn questions_inbox_changed(&self, _session_id: &str) {}
    fn session_changed(&self, _session_id: &str) {}
}

#[derive(Clone)]
pub struct StoreRecorder {
    store: Store,
    signals: Arc<dyn RecorderSignals>,
    /// The daemon's stop token when each exit is also filed for crash recovery.
    crash: Option<CancellationToken>,
    #[cfg(test)]
    after_exit_write: Option<crate::nudge::Pause>,
}

impl StoreRecorder {
    pub fn new(store: Store) -> Self {
        Self::with_signals(store, Arc::new(NoSignals))
    }

    pub fn with_signals(store: Store, signals: Arc<dyn RecorderSignals>) -> Self {
        Self {
            store,
            signals,
            crash: None,
            #[cfg(test)]
            after_exit_write: None,
        }
    }
}

fn failure_write(code: Option<u32>, info: SpawnFailureInfo) -> SpawnFailureWrite {
    SpawnFailureWrite {
        last_error: info.last_error(code),
        code,
        elapsed_ms: info.elapsed_ms,
        free_mem_bytes: info.free_mem_bytes,
        possible_conpty_timeout: info.possible_conpty_timeout,
    }
}

impl StoreRecorder {
    /// Files each exit for crash recovery (TS `recordUnexpectedExit`, index.ts:755) in the transaction of the exit row itself, so a reader never sees an
    /// exited session whose death, or whose intended stop's episode close, is not filed yet. `draining` is the daemon's own stop token: an exit after
    /// it fires is the daemon's, never a crash. @decision 8d661ee4 — the filing rides in the exit row's own store job; a separate job after it opened a window in which the
    /// watcher could resume a session the human had just stopped.
    pub fn with_crash_filing(mut self, draining: CancellationToken) -> Self {
        self.crash = Some(draining);
        self
    }

    /// A test's hold on the instant after the exit write has committed, before the signals.
    #[cfg(test)]
    pub(crate) fn pausing_after_the_exit_write(mut self, pause: crate::nudge::Pause) -> Self {
        self.after_exit_write = Some(pause);
        self
    }

    fn write_exit(&self, session_id: &str, exit: ExitRecord, failure: Option<SpawnFailureWrite>) -> RecordFuture {
        let (store, signals, id) = (self.store.clone(), Arc::clone(&self.signals), session_id.to_owned());
        let filing = self.crash.as_ref().map(|draining| CrashFiling {
            intended: exit.intended || draining.is_cancelled(),
            roles: RECOVERABLE_ROLES.iter().map(|role| (*role).to_owned()).collect(),
        });
        #[cfg(test)]
        let pause = self.after_exit_write.clone();
        Box::pin(async move {
            let write = match filing {
                None => store.session_record_exit(id.clone(), failure).await,
                Some(filing) => store.session_record_exit_filing(id.clone(), failure, filing).await.map(|(write, filed)| {
                    log_filed(&id, filed);
                    write
                }),
            }
            .map_err(|e| RecordError(e.to_string()))?;
            #[cfg(test)]
            if let Some(pause) = &pause {
                pause().await;
            }
            announce_session_write(&store, signals.as_ref(), &id, write.inbox_changed).await.map_err(|e| RecordError(e.to_string()))
        })
    }
}

fn log_filed(id: &str, filed: ExitFiled) {
    match filed {
        ExitFiled::Died => tracing::info!("[crash-recovery-watcher] {id} died unexpectedly: recorded for recovery"),
        ExitFiled::EpisodeClosed => {
            tracing::info!("[crash-recovery-watcher] {id} was stopped on purpose: its open recovery episode is closed")
        }
        ExitFiled::Nothing => {}
    }
}

impl SessionRecorder for StoreRecorder {
    /// The signals fire once per committed transaction (TS fires `setProcessState`'s and `setBusy`'s separately); `inbox_changed` is the store's own
    /// report that the value moved, never re-derived here. `exit.intended` is not a column: it only decides the crash filing. The archive-on-exit
    /// decision (`loom_store`'s `exit_archive`) runs in the same transaction as the exit row and does not read it, as `archiveOnExit` does not.
    fn record_exit(&self, session_id: &str, exit: ExitRecord) -> RecordFuture {
        self.write_exit(session_id, exit, None)
    }

    /// One write for the exit row, the failure and the archive decision, in the reference's order (the failure, then the archive last), so the
    /// orphaned-fleet banner of a kept-visible manager is not overwritten by the failure's `lastError`.
    fn record_exit_failed(self: Arc<Self>, session_id: &str, exit: ExitRecord, info: SpawnFailureInfo) -> RecordFuture {
        self.write_exit(session_id, exit, Some(failure_write(exit.code, info)))
    }

    /// Queued on the writer before this returns (the order guarantee); only the announcement of a committed write runs in a task of its own.
    fn record_busy(&self, session_id: &str, busy: bool) {
        let wait = match self.store.submit_busy_edge(session_id.to_owned(), busy) {
            Ok(wait) => wait,
            Err(error) => {
                tracing::warn!(session = session_id, busy, %error, "the busy edge was not queued; the column may be stale");
                return;
            }
        };
        let (store, signals, id) = (self.store.clone(), self.signals.clone(), session_id.to_owned());
        tokio::spawn(async move {
            match wait.await {
                Ok(true) => {
                    if let Err(error) = announce_session_write(&store, &*signals, &id, false).await {
                        tracing::warn!(session = %id, %error, "announcing the busy edge failed");
                    }
                }
                Ok(false) => {}
                Err(error) => tracing::warn!(session = %id, busy, %error, "the busy edge was not written; the column may be stale"),
            }
        });
    }
}

/// What a committed session write tells the daemon: the inbox when the write moved a column the inbox joins and the session has a question it
/// shows, then the session itself. A failed read fails the announcement and skips `session_changed`, as the unguarded TS read throws out of
/// `setProcessState` (db.ts 3298-3304, 8262-8263). Only ever called after the write's commit.
pub(crate) async fn announce_session_write(
    store: &Store,
    signals: &dyn RecorderSignals,
    id: &str,
    inbox_changed: bool,
) -> Result<(), loom_store::StoreError> {
    if inbox_changed && store.session_has_open_questions(id.to_owned()).await? {
        signals.questions_inbox_changed(id);
    }
    signals.session_changed(id);
    Ok(())
}

/// The session configuration the daemon starts every session with: the defaults, and the host's memory probe for a spawn-failure report.
pub fn session_config() -> SessionConfig {
    SessionConfig { free_mem_bytes: host_available_memory, ..SessionConfig::default() }
}

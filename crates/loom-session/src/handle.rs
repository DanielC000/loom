//! The caller's side of one session: a command queue and a snapshot receiver. Reading the snapshot sends the actor nothing.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use loom_pty::{KillMode, ProcessTree, StopReport};
use tokio::sync::{mpsc, oneshot, watch, Semaphore};

use crate::actor::{Command, HoldChange};
use crate::api::{DropReason, EnqueueOutcome, SessionError, Snapshot};
use crate::hook::{Envelope, HookKind, HookQueued, HookRefusal, HookSeq, HookTicket};
use crate::message::Queued;
use crate::phase::DrainBlock;

/// What a wait for the applied-up-to barrier ended in. A consumer that attributes against hook-derived state proceeds only on `Applied`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HookBarrier {
    Applied,
    /// The actor had not applied the hooks in time: the state is stale, so the consumer skips or defers, and says so.
    TimedOut,
    /// The session ended before it applied them: there is no state to attribute against.
    Gone,
}

#[derive(Clone)]
pub struct SessionHandle {
    pub(crate) id: Arc<str>,
    pub(crate) queue: mpsc::UnboundedSender<Envelope>,
    pub(crate) permits: Arc<Semaphore>,
    pub(crate) hooks: Arc<HookSeq>,
    pub(crate) tree: Weak<ProcessTree>,
    pub(crate) snapshot: watch::Receiver<Snapshot>,
    /// The registration this handle belongs to: a later session of the same id has another, so a ticket never crosses incarnations.
    pub(crate) token: u64,
    /// Shared with the actor: `kill_tree` sets it before it signals, so the exit is recorded as asked for.
    pub(crate) kill_requested: Arc<AtomicBool>,
}

impl SessionHandle {
    pub fn id(&self) -> &str {
        &self.id
    }

    /// The registration this handle belongs to. An id's runs are told apart by it, never by the id: a later run of the same id has another.
    pub fn token(&self) -> u64 {
        self.token
    }

    /// The last state the actor published; a REST list of many sessions reads this and sends no message.
    pub fn snapshot(&self) -> Snapshot {
        self.snapshot.borrow().clone()
    }

    /// Awaits a place in the queue, so a stalled actor holds its callers back rather than growing it.
    async fn call<T>(&self, command: impl FnOnce(oneshot::Sender<T>) -> Command) -> Result<T, SessionError> {
        let (reply, answer) = oneshot::channel();
        self.send(command(reply)).await?;
        answer.await.map_err(|_| SessionError::ActorGone)
    }

    pub(crate) async fn send(&self, command: Command) -> Result<(), SessionError> {
        let permit = Arc::clone(&self.permits).acquire_owned().await.map_err(|_| SessionError::ActorGone)?;
        self.queue.send(Envelope::bounded(command, permit)).map_err(|_| SessionError::ActorGone)
    }

    /// A session that is gone, before the send or before the answer, is one answer per call: the one an actor that had already exited would
    /// have given (TS answers every dead-session call with a silent no-op, `enqueueStdin` h:11749, `drainPending`, `stop`, `markReady`).
    async fn call_or<T>(
        &self,
        exited: T,
        command: impl FnOnce(oneshot::Sender<Result<T, SessionError>>) -> Command,
    ) -> Result<T, SessionError> {
        match self.call(command).await {
            Err(SessionError::ActorGone) => Ok(exited),
            answered => answered?,
        }
    }

    pub async fn enqueue(&self, message: Queued, head_insert: bool) -> Result<EnqueueOutcome, SessionError> {
        let dead = EnqueueOutcome::Dropped(DropReason::SessionDead);
        self.call_or(dead, |reply| Command::Enqueue { message: Box::new(message), head_insert, reply }).await
    }

    /// The engine's turn ended (the Stop hook): lower busy and drain.
    pub async fn turn_completed(&self) -> Result<(), SessionError> {
        self.call_or((), |reply| Command::TurnCompleted { reply }).await
    }

    /// Lifts the usage-limit hold and replays the turn the cap killed; false when the session is not alive. Safe to drop at any await: the call is one
    /// command, so a drop before the send changes nothing and a drop after it leaves the actor to finish the whole step, with the answer discarded.
    pub async fn resume_after_rate_limit(&self) -> Result<bool, SessionError> {
        self.call_or(false, |reply| Command::ResumeAfterRateLimit { note: true, reply }).await
    }

    /// [`Self::resume_after_rate_limit`] that never sends the no-replay note: for a session whose auto-resume was abandoned (a bailed episode), which
    /// must be freed but not told to carry on.
    pub async fn lift_rate_limit_hold(&self) -> Result<bool, SessionError> {
        self.call_or(false, |reply| Command::ResumeAfterRateLimit { note: false, reply }).await
    }

    pub async fn drain(&self) -> Result<(), SessionError> {
        self.call_or((), |reply| Command::Drain { reply }).await
    }

    pub async fn mark_ready(&self) -> Result<(), SessionError> {
        self.call_or((), |reply| Command::MarkReady { reply }).await
    }

    /// Resolves `true` once the session is ready and alive, `false` when it ended first. Anchored on the published snapshot, never a timer.
    pub async fn wait_ready(&self) -> bool {
        let mut snapshot = self.snapshot.clone();
        snapshot.wait_for(|state| state.ready || !state.alive).await.map(|state| state.ready && state.alive).unwrap_or(false)
    }

    pub async fn hold(&self, change: HoldChange) -> Result<(), SessionError> {
        self.call_or((), |reply| Command::Hold { change, reply }).await
    }

    /// TS `getDrainBlock`: why a queued message is not being written, or `None`. A list of sessions reads `Snapshot::drain_block` instead.
    pub async fn drain_block(&self) -> Option<DrainBlock> {
        self.call(|reply| Command::DrainBlock { reply }).await.unwrap_or_default()
    }

    /// TS `flushPending`: takes the whole queue out, oldest first, with each message's source, kind and delivery marker. A session that is gone has
    /// nothing queued. It is destructive: a caller that fails after it must not call it again expecting the same messages (decision f1969787).
    pub async fn flush_pending(&self) -> Result<Vec<Queued>, SessionError> {
        self.call_or(Vec::new(), |reply| Command::Flush { reply }).await
    }

    /// Stops the session; the report is `None` when it had already exited. An `Err` is a kill that failed: the session may still be running.
    pub async fn stop(&self, how: KillMode) -> Result<Option<StopReport>, SessionError> {
        self.call_or(None, |reply| Command::Stop { how, reply }).await
    }

    /// [`SessionHandle::stop`] for a caller that has nobody to answer to: a failed stop, and a report that is not clean (the engine did not exit, or
    /// members of its tree are left or could not be counted), are logged naming the session. The one rule for both stop paths (a stop of a live
    /// session and one applied when its start finished).
    pub async fn stop_and_log(&self, how: KillMode) {
        match self.stop(how).await {
            Ok(Some(report)) if !(report.exited && report.survivors == Some(0)) => {
                tracing::warn!(session = %self.id, exited = report.exited, survivors = ?report.survivors, "a stop left the process tree not clean");
            }
            Ok(_) => {}
            Err(error) => tracing::warn!(session = %self.id, %error, "a stop did not finish"),
        }
    }

    /// Hands the actor a hook of the engine. Never waits. A hook that must not be dropped is always queued; a droppable one is refused while the
    /// session is more than `HOOK_LAG_SOFT_CAP` hooks behind. The ticket is the hook's place in this actor's hooks; a session that is gone makes the
    /// hook moot.
    pub fn deliver_hook(&self, kind: HookKind) -> Result<HookQueued, HookRefusal> {
        let applied = self.snapshot.borrow().hooks_applied;
        let (seq, lagging) = self.hooks.submit(&self.queue, kind, applied)?;
        Ok(HookQueued { ticket: HookTicket { token: self.token, seq }, handle: self.clone(), lagging })
    }

    /// The sequence point of now: the ticket of the last hook delivered.
    pub fn hooks_delivered(&self) -> HookTicket {
        HookTicket { token: self.token, seq: self.hooks.submitted() }
    }

    /// Waits until the actor has applied every hook up to `ticket`. A consumer that reads hook-derived state (an attribution) takes
    /// `hooks_delivered` first, calls this, and acts only on `Applied`. A ticket of another incarnation of the id is `Gone`.
    pub async fn hooks_applied_through(&self, ticket: HookTicket, timeout: Duration) -> HookBarrier {
        if ticket.token != self.token {
            return HookBarrier::Gone;
        }
        let seq = ticket.seq;
        let mut watch = self.snapshot.clone();
        let reached = tokio::time::timeout(timeout, watch.wait_for(|s| s.hooks_applied >= seq || !s.alive)).await;
        match reached {
            Err(_) => HookBarrier::TimedOut,
            Ok(Err(_)) => HookBarrier::Gone,
            Ok(Ok(snapshot)) if snapshot.hooks_applied >= seq => HookBarrier::Applied,
            Ok(Ok(_)) => HookBarrier::Gone,
        }
    }

    /// Takes the session's process tree down without a word to the actor, for a stop that must not wait behind the actor's queue or its store.
    /// It signals only the tree the registry captured at spawn, through a weak reference: no lookup by id, name or port. `None` when the tree
    /// is already gone or already dead; an `Err` is a kill that failed.
    pub async fn kill_tree(&self, how: KillMode) -> Result<Option<StopReport>, SessionError> {
        let Some(tree) = self.tree.upgrade() else {
            return Ok(None);
        };
        // The flag goes up before the signal, so no exit the kill causes can be read as one nobody asked for; a tree that is already dead gets
        // no kill and no flag, and its exit was its own.
        let asked = Arc::clone(&self.kill_requested);
        let kill = move || {
            tree.is_alive().then(|| {
                asked.store(true, Ordering::SeqCst);
                tree.kill(how)
            })
        };
        match tokio::task::spawn_blocking(kill).await {
            Ok(report) => Ok(report),
            Err(error) => {
                tracing::error!(session = %self.id, %error, "the process tree's kill did not finish");
                Err(SessionError::StopFailed(error.to_string()))
            }
        }
    }
}

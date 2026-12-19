//! Replays a manager's queued spawns when a worker slot frees (TS `SessionService.maybeDrainCapQueue`, decisions e1f97180, c30293ae, f349f5cb).
//!
//! A replay goes through the same start a manual spawn does, so the registry's one seat count applies to it unchanged; this module decides only
//! when to try and what a failed try means. A recycle holds [`DrainSuppression`] from before it takes its predecessor down until its successor
//! holds the seat, so an exit inside that window cannot hand the seat to a queued spawn.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};

use loom_session::StartError;

use crate::cap_queue::{CapQueue, CapQueueEntry};

/// Why a replayed spawn did not start.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DrainError {
    /// The cap filled again before the replay got its seat: the entry goes back to the front.
    CapFull,
    /// The manager itself is parked on a usage limit: the entry goes back to the front.
    UsageLimit,
    /// The id's previous run is still writing its exit row (`StartError::ExitPending`): the entry goes back to the front.
    Transient,
    /// A fault of the entry itself (its task went terminal, its agent was deleted): it is dropped and the manager told.
    Failed(String),
}

impl DrainError {
    pub fn from_start_error(error: &StartError) -> Self {
        match error {
            StartError::Refused(refused) if matches!(refused.kind, loom_session::ClaimRefusal::CapFull { .. }) => Self::CapFull,
            StartError::ExitPending(_) => Self::Transient,
            other => Self::Failed(other.to_string()),
        }
    }
}

/// What a drain needs of the daemon around it.
pub trait DrainHost: Send + Sync {
    /// Replays one queued spawn. The queue entry is already out of the queue; a start that succeeds clears nothing further.
    fn spawn(&self, manager_id: &str, entry: &CapQueueEntry) -> impl Future<Output = Result<(), DrainError>> + Send;
    /// A paused manager's queue is left untouched: `kill_all_workers` pauses and then stops every worker, and each of those exits reaches the drain.
    fn is_paused(&self, manager_id: &str) -> bool;
    /// Tells the manager that a queued spawn was dropped; the message is the whole text, durable like the other settle nudges.
    fn notify(&self, manager_id: &str, task_id: Option<&str>, message: String);
}

/// How many recycles of each manager are in their slot-reclaim window.
#[derive(Clone, Default)]
pub struct DrainSuppression(Arc<Mutex<HashMap<String, usize>>>);

impl DrainSuppression {
    /// Suppresses `manager_id`'s drain until the guard drops. Counted, so two overlapping recycles of one manager end their windows separately.
    pub fn suppress(&self, manager_id: &str) -> SuppressionGuard {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner).entry(manager_id.to_owned()).or_insert(0) += 1;
        SuppressionGuard { held: Arc::clone(&self.0), manager_id: manager_id.to_owned() }
    }

    pub fn is_suppressed(&self, manager_id: &str) -> bool {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).get(manager_id).is_some_and(|n| *n > 0)
    }
}

/// Ends one suppression when dropped, on every exit path, so a throw or an early return cannot leave a manager's queue stuck.
pub struct SuppressionGuard {
    held: Arc<Mutex<HashMap<String, usize>>>,
    manager_id: String,
}

impl Drop for SuppressionGuard {
    fn drop(&mut self) {
        let mut held = self.held.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(count) = held.get_mut(&self.manager_id) {
            *count -= 1;
            if *count == 0 {
                held.remove(&self.manager_id);
            }
        }
    }
}

pub struct CapDrain<H: DrainHost> {
    queue: Arc<Mutex<CapQueue>>,
    suppression: DrainSuppression,
    host: H,
}

impl<H: DrainHost> CapDrain<H> {
    pub fn new(queue: Arc<Mutex<CapQueue>>, suppression: DrainSuppression, host: H) -> Self {
        Self { queue, suppression, host }
    }

    fn queue(&self) -> std::sync::MutexGuard<'_, CapQueue> {
        self.queue.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Replays the manager's queue oldest first until it is empty, a replay is put back, or the manager is paused or suppressed. Never fails: a
    /// replay that cannot start is either returned to the front or dropped with a message to the manager.
    pub async fn maybe_drain(&self, manager_id: &str) {
        if self.suppression.is_suppressed(manager_id) {
            return;
        }
        loop {
            if self.host.is_paused(manager_id) {
                return;
            }
            let Some(entry) = self.queue().take_oldest(manager_id) else { return };
            match self.host.spawn(manager_id, &entry).await {
                Ok(()) => {}
                Err(DrainError::CapFull | DrainError::UsageLimit | DrainError::Transient) => {
                    self.queue().requeue_front(entry);
                    return;
                }
                Err(DrainError::Failed(reason)) => {
                    let queued = &entry.queued;
                    let message = format!(
                        "[loom:cap-queue-autofire-failed] queued spawn (opId {}, task {}, agent {}) failed to auto-fire: {reason} — dropped from the queue; re-call worker_spawn yourself if it's still needed.",
                        queued.op_id,
                        queued.task_id.as_deref().unwrap_or("taskless"),
                        queued.agent_id,
                    );
                    self.host.notify(manager_id, queued.task_id.as_deref(), message);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;

//! A manager recycle's ownership transfer: the eight steps that move what the predecessor owns onto its successor, each retried once when it failed.
//! TS: `attemptManagerOwnershipTransfer` and `runOwnershipStepsWithOneRetry` (sessions/service.ts:19277, :19296).
//! @decision f1969787 — only a step that FAILED is run again, and only once: a step that succeeded is never re-run, and a step still failing after its
//! retry is named to the caller, which decides what that means. The runner never fails.

use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use loom_session::short;
use loom_store::{Store, StoreError};

use crate::cap_queue::CapQueue;

/// One transfer step, in the order the reference runs them. `name` is the word the events and the nudges carry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Workers,
    Wakes,
    Questions,
    EventTriggers,
    PollJobs,
    Webhooks,
    PendingOwnerMessage,
    CapQueue,
}

impl Step {
    pub const ALL: [Step; 8] = [
        Step::Workers,
        Step::Wakes,
        Step::Questions,
        Step::EventTriggers,
        Step::PollJobs,
        Step::Webhooks,
        Step::PendingOwnerMessage,
        Step::CapQueue,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Step::Workers => "workers",
            Step::Wakes => "wakes",
            Step::Questions => "questions",
            Step::EventTriggers => "eventTriggers",
            Step::PollJobs => "pollJobs",
            Step::Webhooks => "webhooks",
            Step::PendingOwnerMessage => "pendingOwnerMessage",
            Step::CapQueue => "capQueue",
        }
    }
}

/// Runs `steps` once, then runs the ones that failed once more; returns those still failing after the retry, in step order.
pub async fn run_with_one_retry<F, Fut, E>(steps: &[Step], mut run: F) -> Vec<Step>
where
    F: FnMut(Step) -> Fut,
    Fut: Future<Output = Result<(), E>>,
    E: std::fmt::Display,
{
    let mut failed = pass(steps, &mut run, "failed").await;
    if !failed.is_empty() {
        failed = pass(&failed, &mut run, "STILL failing after retry").await;
    }
    failed
}

async fn pass<F, Fut, E>(steps: &[Step], run: &mut F, what: &str) -> Vec<Step>
where
    F: FnMut(Step) -> Fut,
    Fut: Future<Output = Result<(), E>>,
    E: std::fmt::Display,
{
    let mut failed = Vec::new();
    for step in steps {
        if let Err(error) = run(*step).await {
            tracing::error!("[recycle] manager ownership-transfer step \"{}\" {what}: {error}", step.name());
            failed.push(*step);
        }
    }
    failed
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Transfer {
    /// What the last run of the `workers` step moved: `0` is also what a failed step reports, so it is never read without `failed`.
    pub reparented_workers: usize,
    pub failed: Vec<Step>,
}

/// Moves everything `old` owns onto `fresh`. Never fails: a step's own failure is logged and named in `failed`.
pub async fn ownership_transfer(store: &Store, cap_queue: &Mutex<CapQueue>, old: &str, fresh: &str) -> Transfer {
    let reparented_workers = AtomicUsize::new(0);
    let failed = run_with_one_retry(&Step::ALL, |step| {
        let reparented = &reparented_workers;
        async move { move_one(store, cap_queue, step, old, fresh, reparented).await }
    })
    .await;
    if !failed.is_empty() {
        tracing::error!("[recycle] ownership transfer {} -> {} left {} step(s) undone", short(old), short(fresh), failed.len());
    }
    Transfer { reparented_workers: reparented_workers.load(Ordering::Relaxed), failed }
}

async fn move_one(
    store: &Store,
    cap_queue: &Mutex<CapQueue>,
    step: Step,
    old: &str,
    fresh: &str,
    reparented_workers: &AtomicUsize,
) -> Result<(), StoreError> {
    let (old, fresh) = (old.to_owned(), fresh.to_owned());
    match step {
        Step::Workers => reparented_workers.store(store.session_reparent_live_workers(old, fresh).await?.len(), Ordering::Relaxed),
        Step::Wakes => store.recycle_reparent_wakes(old, fresh).await.map(|_| ())?,
        Step::Questions => store.recycle_reparent_questions(old, fresh).await.map(|_| ())?,
        Step::EventTriggers => store.recycle_reparent_event_trigger_targets(old, fresh).await.map(|_| ())?,
        Step::PollJobs => store.recycle_reparent_poll_job_targets(old, fresh).await.map(|_| ())?,
        Step::Webhooks => store.recycle_reparent_webhook_targets(old, fresh).await.map(|_| ())?,
        Step::PendingOwnerMessage => store.session_reparent_pending_owner_message(old, fresh).await.map(|_| ())?,
        Step::CapQueue => {
            let mut queue = cap_queue.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            queue.reparent(&old, &fresh);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;

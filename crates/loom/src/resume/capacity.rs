//! A manager's worker capacity, read before a resume claims a seat. TS: `SessionService.getWorkerCapacity` (sessions/service.ts:11903).
//!
//! This is a read, used to decide early (a park wake defers before it validates anything, as the reference does); the claim a start makes still
//! judges the same count atomically, so a stale read can only make a resume try and be refused, never admit one too many.

use loom_contract::config::resolve_config;
use loom_contract::number::JsNumber;

use super::{ResumeError, ResumeService};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WorkerCapacity {
    /// The manager's `maxConcurrentWorkers` exactly as configured (it prints in the reference's texts and events).
    pub cap: JsNumber,
    /// The manager's workers whose row says `live`.
    pub live: usize,
    /// The seats the registry counts against the cap: live sessions and starts in progress, a recycle and its predecessor one seat.
    pub seats: usize,
}

impl WorkerCapacity {
    /// `free <= 0` of the reference: no seat is left.
    pub fn is_full(&self) -> bool {
        self.seats as f64 >= self.cap.0 || self.cap.0.is_nan()
    }
}

impl ResumeService {
    /// The capacity of `manager_id`'s workers. A manager or project that no longer resolves has no capacity at all (the reference's all-zero answer).
    pub async fn worker_capacity(&self, manager_id: &str) -> Result<WorkerCapacity, ResumeError> {
        let inner = &*self.inner;
        let none = WorkerCapacity { cap: JsNumber(0.0), live: 0, seats: 0 };
        let Some(manager) = inner.store.session_get(manager_id.to_owned()).await? else { return Ok(none) };
        let Some(project) = inner.store.project_get(manager.project_id).await? else { return Ok(none) };
        let stored = inner.store.project_config_override(project.id).await?;
        let config = resolve_config(stored.as_ref().map(|read| &read.typed), None, &inner.env.layer);
        let live = inner.store.session_workers(manager_id.to_owned()).await?.iter().filter(|worker| worker.process_state == "live").count();
        let seats = inner.start.registry().worker_seats(manager_id);
        Ok(WorkerCapacity { cap: config.orchestration.max_concurrent_workers, live, seats })
    }
}

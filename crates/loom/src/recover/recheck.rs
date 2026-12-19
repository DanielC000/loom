//! What the recovery re-reads right before each worker attempt. `prepare` derived its candidates before the gateway opened, and the pass runs after it,
//! so a change that lands in between must still be honoured: a task moved to the terminal lane, a manager stopped, a worker stopped or parked or
//! recycled. "Landed" is the terminal COLUMN only, as in the derivation: `merged_sha` is sticky (a card moved back out of done keeps it and gets a
//! new worker), so it never bars. TS has no such window beyond the NUL-scan await.
//! See `docs/decisions/579bb935-crash-recovery-executor.md`.

use loom_store::{Store, StoreError};

use super::orphans::in_terminal_lane;

const WORKER_GONE: &str = "its session row is gone";
const TASK_LANDED: &str = "its task is in the terminal lane or gone";
const MANAGER_NOT_LIVE: &str = "its manager is no longer live";
const HUMAN_STOPPED: &str = "it was stopped since the crash";
const PARKED: &str = "it is parked";
const RECYCLED: &str = "it was recycled since the crash";

/// Why `worker_id` must not be resumed now, or `None`. The manager must be live: the pass resumed it just before, and a stop since ends its workers' recovery.
pub(super) async fn worker_bar(store: &Store, worker_id: &str, manager_id: &str) -> Result<Option<&'static str>, StoreError> {
    let Some(worker) = store.session_get(worker_id.to_owned()).await? else { return Ok(Some(WORKER_GONE)) };
    if let Some(task_id) = worker.task_id.clone() {
        let landed = match store.task_get(task_id).await? {
            Some(task) => in_terminal_lane(store, &worker.project_id, &task).await?,
            None => true,
        };
        if landed {
            return Ok(Some(TASK_LANDED));
        }
    }
    let manager = store.session_get(manager_id.to_owned()).await?;
    if !manager.is_some_and(|row| matches!(row.process_state.as_str(), "live" | "starting")) {
        return Ok(Some(MANAGER_NOT_LIVE));
    }
    if store.events_is_worker_retirement_active(worker.id.clone()).await? {
        return Ok(Some(HUMAN_STOPPED));
    }
    if store.session_is_worker_parked(worker.id.clone()).await? {
        return Ok(Some(PARKED));
    }
    if store.session_has_successor(worker.id).await? {
        return Ok(Some(RECYCLED));
    }
    Ok(None)
}

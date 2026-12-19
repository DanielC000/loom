//! The producers of the watcher's triggers. The exit trigger (`session_died`, and the close of an open episode by an intended stop; TS
//! `recordUnexpectedExit`, index.ts:755, in a `try` that swallows its failure) is filed by [`crate::session_recorder::StoreRecorder::with_crash_filing`] in the transaction of the exit
//! row. [`record_undelivered_report`] is TS `recordUndeliveredReport`, the producer of `worker_report_undelivered`; its caller is the `worker_report`
//! relay (TS service.ts:17382), which this daemon does not have yet (card 0c394753), so nothing calls it in production today.
//! @decision 8d661ee4 — a stop the daemon asked for is intended, and so is every exit after the draining token fires (the daemon then ends its own
//! sessions), so a shutdown never files a death; and an intended stop CLOSES an open episode, as TS does (card 586507f1): else a stop
//! the human asked for after a crash would read as one more re-death and be resumed against their wish, a spend. A drain closes an episode only for an
//! exit between the draining cancel and `end_all`: once `end_all` has set `closed`, the run-end recorder skips the exit write altogether (run_end.rs:68),
//! so a session killed at shutdown writes nothing, the next boot marks it exited, and a mid-episode session is resumed with its attempt cap carried
//! across the restart, as in TS.

use loom_store::Store;

use crate::recycle::RECOVERABLE_ROLES;

/// Files `worker_report_undelivered` for a manager a worker's report could not reach, unless the manager is not recoverable, was recycled away or is
/// parked on a usage limit. Never fails: a store fault is logged and answers `false` (the caller's report path must not be disturbed).
pub async fn record_undelivered_report(store: &Store, manager_id: &str, reporting_worker: &str, task_id: Option<&str>) -> bool {
    let roles = RECOVERABLE_ROLES.iter().map(|role| (*role).to_owned()).collect();
    let filed =
        store.crash_record_undelivered_report(manager_id.to_owned(), reporting_worker.to_owned(), task_id.map(str::to_owned), roles).await;
    filed.unwrap_or_else(|error| {
        tracing::warn!("[crash-recovery-watcher] the undelivered report to {manager_id} could not be recorded: {error}");
        false
    })
}

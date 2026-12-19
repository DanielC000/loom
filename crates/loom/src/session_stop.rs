//! The human stop (`POST /api/sessions/:id/stop`). TS: `PtyHost.stop` and `SessionService.retireWorkerSessionIfWorker` (the reference's
//! pty/host.ts 16457 and sessions/service.ts 12629), reached from gateway/server.ts 7297.
//!
//! The kill is the registry's own stop path (`SessionHandle::stop`: graceful Ctrl-C schedule then kill, or the hard kill, then the process tree is
//! reaped); this module only runs it on a tracked task and files the retirement a stopped worker gets, and closes an open crash episode of a stopped manager
//! or Lead (a worker's retirement closes its own).
//! @decision 4ee527d1 — a human stopping a WORKER is a retirement: its wakes are cancelled and `worker_retired` is filed, which bars an automatic
//! resume for that epoch. Any other role is not retired.

use std::collections::HashSet;
use std::future::Future;

use loom_contract::session::Session;
use loom_gateway::KillOutcome;
use loom_pty::KillMode;
use loom_session::{Held, StopTarget};
use loom_store::{Store, StoreError};

use crate::recycle::RECOVERABLE_ROLES;
use crate::start::StartCtx;

/// TS `retireWorkerSession` for a worker, a no-op for any other (or unknown) session.
/// The reference also clears the worker's kickoff-confirm and report-nudge timers; this build does not carry those timers yet, so there is
/// nothing to clear (obligation recorded in docs/decisions/7fe8ff98-session-stop-route.md).
/// The wakes, the `worker_retired` event and the close of an open crash episode are one transaction (@decision 586507f1): a retired dead worker never
/// reaches the exit recorder, so this is the only place its episode can end.
pub async fn retire_worker_if_worker(store: &Store, session_id: &str, reason: &str) -> Result<(), StoreError> {
    store.worker_retire_killed(session_id.to_owned(), reason.to_owned()).await?;
    Ok(())
}

/// Asks the live session (if any) to stop, without waiting for the kill. A session the registry does not hold is not an error. A session still
/// starting keeps the stop for when its engine is up.
fn request_stop(start: &StartCtx, session_id: &str, how: KillMode) {
    if let StopTarget::Live(handle) = start.registry().stop_target(session_id, how) {
        start.spawn_stop(async move { handle.stop_and_log(how).await });
    }
}

/// Asks the live session (if any) to stop, without waiting for the kill, then files the worker retirement before returning. A session the registry
/// does not hold is not an error: the reference answers `{ok:true}` for it too.
pub async fn stop_session(store: &Store, start: &StartCtx, session_id: &str, how: KillMode) -> Result<(), StoreError> {
    request_stop(start, session_id, how);
    retire_worker_if_worker(store, session_id, "human_stop").await?;
    // A stopped dead manager or Lead never reaches the exit recorder either; for a worker the retirement above already closed it, so this is a no-op.
    // TS swallows a failed close (recordIntendedStop's catch): a stop never fails because of it, and the kill has gone out already.
    let roles = RECOVERABLE_ROLES.iter().map(|role| (*role).to_owned()).collect();
    if let Err(error) = store.session_close_episode(session_id.to_owned(), roles).await {
        tracing::warn!(%error, session = %session_id, "the crash-recovery episode of a stopped session could not be closed");
    }
    Ok(())
}

/// What the kill-all does to the world, so its order and its failure handling can be pinned without a database that fails on demand.
pub(crate) trait KillHost: Sync {
    fn workers(&self) -> impl Future<Output = Result<Vec<Session>, StoreError>> + Send;
    /// Every id the session registry holds, a start in progress included: the one place a start whose row says something else (archived, `starting`,
    /// `exited`) is visible.
    fn held_ids(&self) -> Vec<String>;
    /// What the registry's own slot for the id holds, for a held id whose row cannot be read.
    fn held_claim(&self, session_id: &str) -> Option<Held>;
    /// A row by id, archived or not (the listing above leaves archived rows out).
    fn session(&self, session_id: &str) -> impl Future<Output = Result<Option<Session>, StoreError>> + Send;
    fn is_parked(&self, session_id: &str) -> impl Future<Output = Result<bool, StoreError>> + Send;
    fn retire(&self, session_id: &str) -> impl Future<Output = Result<(), StoreError>> + Send;
    /// Requests the hard stop; the kill itself is not waited for, and it cannot fail.
    fn stop(&self, session_id: &str);
}

struct Daemon<'a> {
    store: &'a Store,
    start: &'a StartCtx,
}

impl KillHost for Daemon<'_> {
    async fn workers(&self) -> Result<Vec<Session>, StoreError> {
        self.store.session_workers_all().await
    }

    fn held_ids(&self) -> Vec<String> {
        self.start.registry().held_ids()
    }

    fn held_claim(&self, session_id: &str) -> Option<Held> {
        self.start.registry().held_claim(session_id)
    }

    async fn session(&self, session_id: &str) -> Result<Option<Session>, StoreError> {
        self.store.session_get(session_id.to_owned()).await
    }

    async fn is_parked(&self, session_id: &str) -> Result<bool, StoreError> {
        self.store.session_is_worker_parked(session_id.to_owned()).await
    }

    async fn retire(&self, session_id: &str) -> Result<(), StoreError> {
        retire_worker_if_worker(self.store, session_id, "kill_all_workers").await
    }

    fn stop(&self, session_id: &str) {
        request_stop(self.start, session_id, KillMode::Hard);
    }
}

/// TS `killAllWorkers` after its pause (the route latches that first): retires and hard-stops every live worker, and retires every parked one.
pub async fn kill_all_workers(store: &Store, start: &StartCtx) -> Result<KillOutcome, StoreError> {
    kill_workers_with(&Daemon { store, start }).await
}

/// The walk behind [`kill_all_workers`]. The count is every worker whose row says `live`, whether or not its retirement worked.
/// @decision acc6c907 — a live worker is RETIRED BEFORE its stop is requested: the reference does both before its first await so no wake tick can
/// run between them, and a wake that fires after the stop must find the retirement already filed or it respawns the worker (the resume refuses a
/// retired one). A failed retirement is logged and the worker is stopped anyway. A failed parked read is logged and the walk continues; the live
/// workers are handled first so such a read can never leave them running.
/// @decision 2f667dc3 — the registry is swept too: a start in flight is a worker the rows cannot show (its row may be archived, `starting` or
/// `exited`), and the reference's synchronous walk never had one. Each such worker is retired and stopped by the same two steps, in the same order,
/// and is not part of the count. A start that has no slot yet is refused at its claim instead (the kill epoch and the pause). The registry sweep runs even
/// when the rows cannot be listed (the error is returned after it), and a held id whose row cannot be read twice is decided from the registry's own claim
/// when that names a worker; otherwise it is left alone, never stopped on a guess, and reported as unverified.
pub(crate) async fn kill_workers_with(host: &impl KillHost) -> Result<KillOutcome, StoreError> {
    let rows = host.workers().await;
    let (live, rest): (Vec<_>, Vec<_>) = match &rows {
        Ok(rows) => rows.iter().cloned().partition(|worker| worker.process_state == "live"),
        Err(error) => {
            tracing::warn!(%error, "kill-all: the worker rows could not be listed; the registry is swept anyway");
            (Vec::new(), Vec::new())
        }
    };
    let mut handled: HashSet<String> = HashSet::new();
    for worker in &live {
        retire_or_warn(host, &worker.id).await;
        host.stop(&worker.id);
        handled.insert(worker.id.clone());
    }
    let held: Vec<String> = host.held_ids().into_iter().filter(|id| !handled.contains(id)).collect();
    let mut unverified = Vec::new();
    for id in held {
        // A row that is read decides. A row that cannot be read, or is gone while the registry still holds the id, is decided by the slot's own claim: only a
        // worker's start sets `Held::worker` (every other role claims nothing), task and manager or not.
        let read = read_held_row(host, &id).await;
        let is_worker = match &read {
            Ok(Some(row)) => row.role.as_deref() == Some("worker"),
            Ok(None) | Err(_) => {
                let claimed = host.held_claim(&id).is_some_and(|held| held.worker);
                if !claimed {
                    tracing::error!(session = %id, row = ?read.as_ref().map(|row| row.is_some()), "kill-all: the row of a held session is unreadable or gone and its claim does not name a worker; it is NOT stopped (unverified)");
                    unverified.push(id.clone());
                }
                claimed
            }
        };
        if is_worker {
            retire_or_warn(host, &id).await;
            host.stop(&id);
            handled.insert(id);
        }
    }
    for worker in rest.into_iter().filter(|worker| !handled.contains(&worker.id)) {
        match host.is_parked(&worker.id).await {
            Ok(true) => retire_or_warn(host, &worker.id).await,
            Ok(false) => {}
            Err(error) => tracing::warn!(%error, worker = %worker.id, "kill-all: the park check of a worker failed"),
        }
    }
    if let Err(error) = rows {
        if !unverified.is_empty() {
            tracing::error!(
                ?unverified,
                "kill-all: these held sessions were left alone and cannot be reported, the listing error is the answer"
            );
        }
        return Err(error);
    }
    Ok(KillOutcome { stopped: live.len(), unverified })
}

/// One row read, tried once more when it fails: a transient read must not leave a held worker running.
async fn read_held_row(host: &impl KillHost, id: &str) -> Result<Option<Session>, StoreError> {
    match host.session(id).await {
        Ok(row) => Ok(row),
        Err(_) => host.session(id).await,
    }
}

async fn retire_or_warn(host: &impl KillHost, session_id: &str) {
    if let Err(error) = host.retire(session_id).await {
        tracing::warn!(%error, worker = %session_id, "kill-all: the retirement of a worker failed");
    }
}

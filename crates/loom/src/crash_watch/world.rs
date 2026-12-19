//! What the watcher reads, writes and asks of the rest of the daemon, as seams a test can fill. The real ones: [`StoreWorld`] over the store and
//! [`ResumeRecoverer`] over the resume service, so a resume is the one every other path makes.

use std::sync::Arc;

use loom_contract::config::resolve_config;
use loom_contract::session::Session;
use loom_gateway::ControlFuture;
use loom_store::{CrashRead, EventInput, Store};

use crate::env::Env;
use crate::recycle::TRIGGERS;
use crate::resume::{FleetResumer, ResumeService};
use crate::wake::{KillEpoch, PauseControl};

/// Every store read and write of a tick. An error is its text: the tick logs it and goes on to the next candidate.
pub trait WatchStore: Send + Sync {
    /// The sessions that ever recorded a recovery trigger (TS `listWorkerSessionIdsWithEventKind`, one indexed query: card bf0b902c).
    fn trigger_ids(&self) -> ControlFuture<Result<Vec<String>, String>>;
    fn session(&self, session_id: &str) -> ControlFuture<Result<Option<Session>, String>>;
    /// The session and its events as the subject, oldest first in log order, read in ONE call so a decision on them cannot straddle a write.
    fn read(&self, session_id: &str) -> ControlFuture<Result<Option<CrashRead>, String>>;
    /// `orchestration.crashRecoveryMaxAttempts` of the project, `None` when the project is gone.
    fn max_attempts(&self, project_id: &str) -> ControlFuture<Result<Option<f64>, String>>;
    /// Whether the session was recycled away (a successor exists that is not the halted one).
    fn superseded(&self, session_id: &str) -> ControlFuture<Result<bool, String>>;
    /// How many of the manager's workers are live.
    fn live_workers(&self, manager_id: &str) -> ControlFuture<Result<usize, String>>;
    /// Files the attempt event that precedes a resume, unless the session no longer says `expected_state` (the state the read saw) or any event for it
    /// is newer than `last_seq`: `false` says someone acted on the session after the read, so no resume may follow.
    fn file_attempt(&self, event: EventInput, last_seq: i64, expected_state: &str) -> ControlFuture<Result<bool, String>>;
    /// Takes back the attempt event just filed for a resume that never began: one the pause or a kill-all refused at its claim is no crash, so it must
    /// not count toward the cap (a false "gave up"). `last_seq` is the one the attempt was filed against.
    fn unfile_attempt(&self, session_id: &str, last_seq: i64) -> ControlFuture<Result<bool, String>>;
    /// Files `session_recovered` and clears the banner, unless the session is no longer live or a trigger newer than `last_seq` was filed: `false`
    /// says it was left for the next tick.
    fn file_recovered(&self, event: EventInput, last_seq: i64) -> ControlFuture<Result<bool, String>>;
    /// Files `session_recovery_abandoned` and sets the banner, as one write.
    fn file_abandoned(&self, event: EventInput, banner: String) -> ControlFuture<Result<(), String>>;
}

/// What a tick asks of the resume side, besides the resume itself ([`FleetResumer`]): the two refusals that are structural, never a crash, and the
/// human pause.
pub trait Recoverer: FleetResumer {
    /// The session, or its manager, is paused by a human.
    fn paused(&self, session: &Session) -> bool;
    /// The live manager that already holds this manager's agent, so a resume would be refused for it (card 63edeb55).
    fn second_live_manager(&self, session: &Session) -> ControlFuture<Option<String>>;
    /// Why another worker or a merge holds this worker's task, so a resume would be refused for it (card 936dd348).
    fn task_claim_refusal(&self, session: &Session) -> ControlFuture<Option<String>>;
}

/// Whether a resumed manager has anything to re-check, so it must be told. TS `computeWakeImpact` + `isNoOpManagerWake` with `causal: false`.
/// Named gap (card 0753e355, item 337f9f61): until that is ported the answer is [`TellOnStake`].
pub trait WakeImpact: Send + Sync {
    /// `true` when the wake has nothing to re-check and the manager resumes silently (decision c9e51581).
    fn is_no_op(&self, manager: &Session, live_workers: usize, queued_io_replayed: usize) -> ControlFuture<bool>;
}

/// The interim answer: a manager is told only when it has a stake in the death, a live worker or queued work replayed to it. A spend-safe
/// under-approximation of TS `isNoOpManagerWake` (it can stay silent where TS would tell, never tell where TS stays silent about an idle fleet).
pub struct TellOnStake;

impl WakeImpact for TellOnStake {
    fn is_no_op(&self, _: &Session, live_workers: usize, queued_io_replayed: usize) -> ControlFuture<bool> {
        let no_stake = live_workers == 0 && queued_io_replayed == 0;
        Box::pin(async move { no_stake })
    }
}

/// Tells every resumed manager: the test double for a watcher test that is not about the impact.
#[cfg(test)]
pub struct AlwaysTell;

#[cfg(test)]
impl WakeImpact for AlwaysTell {
    fn is_no_op(&self, _: &Session, _: usize, _: usize) -> ControlFuture<bool> {
        Box::pin(async { false })
    }
}

#[derive(Clone)]
pub struct StoreWorld {
    store: Store,
    env: Env,
}

impl StoreWorld {
    pub fn new(store: Store, env: Env) -> Self {
        Self { store, env }
    }
}

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

impl WatchStore for StoreWorld {
    fn trigger_ids(&self) -> ControlFuture<Result<Vec<String>, String>> {
        let store = self.store.clone();
        let kinds = TRIGGERS.iter().map(|kind| (*kind).to_owned()).collect();
        Box::pin(async move { store.events_worker_ids_with_kind(kinds).await.map_err(text) })
    }

    fn session(&self, session_id: &str) -> ControlFuture<Result<Option<Session>, String>> {
        let (store, id) = (self.store.clone(), session_id.to_owned());
        Box::pin(async move { store.session_get(id).await.map_err(text) })
    }

    fn max_attempts(&self, project_id: &str) -> ControlFuture<Result<Option<f64>, String>> {
        let (store, env, id) = (self.store.clone(), self.env.clone(), project_id.to_owned());
        Box::pin(async move {
            let Some(project) = store.project_get(id).await.map_err(text)? else { return Ok(None) };
            let stored = store.project_config_override(project.id).await.map_err(text)?;
            let config = resolve_config(stored.as_ref().map(|read| &read.typed), None, &env.layer);
            Ok(Some(config.orchestration.crash_recovery_max_attempts.0))
        })
    }

    fn read(&self, session_id: &str) -> ControlFuture<Result<Option<CrashRead>, String>> {
        let (store, id) = (self.store.clone(), session_id.to_owned());
        Box::pin(async move { store.crash_read(id).await.map_err(text) })
    }

    fn superseded(&self, session_id: &str) -> ControlFuture<Result<bool, String>> {
        let (store, id) = (self.store.clone(), session_id.to_owned());
        Box::pin(async move { store.session_superseded_by_recycle(id).await.map_err(text) })
    }

    fn live_workers(&self, manager_id: &str) -> ControlFuture<Result<usize, String>> {
        let (store, id) = (self.store.clone(), manager_id.to_owned());
        Box::pin(async move {
            let workers = store.session_workers(id).await.map_err(text)?;
            Ok(workers.iter().filter(|worker| worker.process_state == "live").count())
        })
    }

    fn file_attempt(&self, event: EventInput, last_seq: i64, expected_state: &str) -> ControlFuture<Result<bool, String>> {
        let (store, state) = (self.store.clone(), expected_state.to_owned());
        Box::pin(async move { store.crash_file_attempt(event, last_seq, state).await.map_err(text) })
    }

    fn unfile_attempt(&self, session_id: &str, last_seq: i64) -> ControlFuture<Result<bool, String>> {
        let (store, id) = (self.store.clone(), session_id.to_owned());
        Box::pin(async move { store.crash_unfile_attempt(id, last_seq).await.map_err(text) })
    }

    fn file_recovered(&self, event: EventInput, last_seq: i64) -> ControlFuture<Result<bool, String>> {
        let store = self.store.clone();
        Box::pin(async move { store.crash_file_recovered(event, last_seq).await.map_err(text) })
    }

    fn file_abandoned(&self, event: EventInput, banner: String) -> ControlFuture<Result<(), String>> {
        let store = self.store.clone();
        Box::pin(async move { store.crash_file_abandoned(event, banner).await.map_err(text) })
    }
}

/// The resume service, asked the way a resume itself asks, so the skips and the refusal cannot drift apart.
#[derive(Clone)]
pub struct ResumeRecoverer {
    service: ResumeService,
    paused: Arc<dyn PauseControl>,
}

impl ResumeRecoverer {
    pub fn new(service: ResumeService, paused: Arc<dyn PauseControl>) -> Self {
        Self { service, paused }
    }
}

impl FleetResumer for ResumeRecoverer {
    fn resume_decided(&self, session_id: &str, decided_at: KillEpoch) -> ControlFuture<Result<(), crate::resume::ResumeError>> {
        FleetResumer::resume_decided(&self.service, session_id, decided_at)
    }

    fn kill_epoch(&self) -> KillEpoch {
        FleetResumer::kill_epoch(&self.service)
    }

    fn wait_released(&self, session_id: &str) -> ControlFuture<()> {
        FleetResumer::wait_released(&self.service, session_id)
    }
}

impl Recoverer for ResumeRecoverer {
    fn paused(&self, session: &Session) -> bool {
        self.paused.is_paused(&session.id) || session.parent_session_id.as_deref().is_some_and(|parent| self.paused.is_paused(parent))
    }

    fn second_live_manager(&self, session: &Session) -> ControlFuture<Option<String>> {
        let (service, session) = (self.service.clone(), session.clone());
        Box::pin(async move { service.second_live_holder(&session).await })
    }

    fn task_claim_refusal(&self, session: &Session) -> ControlFuture<Option<String>> {
        let (service, session) = (self.service.clone(), session.clone());
        Box::pin(async move { service.task_claim_refusal(&session) })
    }
}

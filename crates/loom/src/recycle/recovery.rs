//! Whether a down session will be resumed by the crash-recovery watchdog. TS: `willRecoverAutomatically` and `isCrashRecoveryEligible`
//! (orchestration/crash-recovery-watcher.ts:173, :264), the question a halted recycle asks before it reclaims or promises a recovery.
//! @decision 09b14f15 — a "wait for its automatic recovery" promise is gated on a RECORDED trigger, never on eligibility alone: an intended stop is
//! eligible and has no trigger, and nothing would ever wake it.
//! @decision 91ac2b79 — `ignore_pause`: a human pause is reversible and gates new work only, so a keep-waiting decision must not give up on it.
//! Named gap: the exit recorder files `session_died` (`StoreRecorder::with_crash_filing`), but nothing files `worker_report_undelivered` until the
//! `worker_report` relay lands (card 0c394753). The watcher (`crash_watch`, card 8d661ee4) judges the same two events and the same roles, through the
//! same `TRIGGERS` and `RECOVERABLE_ROLES`.

use std::sync::Arc;

use loom_contract::config::resolve_config;
use loom_contract::event::OrchestrationEvent;
use loom_contract::session::Session;
use loom_store::{Store, StoreError};

use crate::env::Env;
use crate::resume::ResumeService;
use crate::wake::PauseControl;

/// The roles the watchdog recovers (TS `RECOVERABLE_ROLE_MAP`, `RECOVERABLE_ROLES` at orchestration/crash-recovery-watcher.ts:43).
pub(crate) const RECOVERABLE_ROLES: [&str; 4] = ["manager", "worker", "platform", "assistant"];
/// The events that start a recovery episode (TS `RECOVERY_TRIGGER_KINDS`, :140).
pub(crate) const TRIGGERS: [&str; 2] = loom_store::CRASH_TRIGGERS;

/// What the answer reads of the world, all of it already fetched: the answer itself is a pure function of these.
pub struct Facts<'a> {
    pub role: Option<&'a str>,
    pub engine_session_id: Option<&'a str>,
    /// The row's resumability is `dead`.
    pub dead: bool,
    /// The session's events as the subject (`events_for_worker`), oldest first.
    pub events: &'a [OrchestrationEvent],
    pub superseded: bool,
    /// `orchestration.crashRecoveryMaxAttempts` of the session's project; `None` when the project is gone.
    pub max_attempts: Option<f64>,
    /// The session or its parent is paused by a human.
    pub paused: bool,
}

fn last_index(events: &[OrchestrationEvent], is: impl Fn(&str) -> bool) -> Option<usize> {
    events.iter().rposition(|e| is(&e.kind))
}

/// Would the watchdog's next tick attempt this session's resume: a trigger is on record and no recovery has closed it since, and the session is eligible.
pub fn will_recover_automatically(facts: &Facts<'_>, ignore_pause: bool) -> bool {
    let Some(trigger) = last_index(facts.events, |kind| TRIGGERS.contains(&kind)) else { return false };
    if last_index(facts.events, |kind| kind == "session_recovered").is_some_and(|recovered| recovered >= trigger) {
        return false;
    }
    eligible(facts, ignore_pause)
}

fn eligible(facts: &Facts<'_>, ignore_pause: bool) -> bool {
    if !facts.role.is_some_and(|role| RECOVERABLE_ROLES.contains(&role)) {
        return false;
    }
    if facts.engine_session_id.is_none_or(str::is_empty) || facts.dead || facts.superseded {
        return false;
    }
    let Some(max) = facts.max_attempts.filter(|max| *max > 0.0) else { return false };
    if facts.paused && !ignore_pause {
        return false;
    }
    let episode_start = facts.events.iter().rev().find(|e| e.kind == "session_recovered").map_or("", |e| e.ts.as_str());
    let attempts = facts.events.iter().filter(|e| e.kind == "session_resume_attempt" && e.ts.as_str() > episode_start).count();
    (attempts as f64) < max
}

/// The real world of the question: the store's events and rows, the resume service's durability probe and the human pause registry.
#[derive(Clone)]
pub struct Recovery {
    store: Store,
    resume: ResumeService,
    env: Env,
    paused: Arc<dyn PauseControl>,
}

impl Recovery {
    pub fn new(store: Store, resume: ResumeService, env: Env, paused: Arc<dyn PauseControl>) -> Self {
        Self { store, resume, env, paused }
    }

    /// TS `willRecoverAutomatically` over the session's current rows.
    pub async fn will_recover(&self, session: &Session, ignore_pause: bool) -> Result<bool, StoreError> {
        let events = self.store.events_for_worker(session.id.clone()).await?;
        let superseded = self.store.session_superseded_by_recycle(session.id.clone()).await?;
        let max_attempts = self.max_attempts(&session.project_id).await?;
        let paused = self.paused.is_paused(&session.id) || session.parent_session_id.as_deref().is_some_and(|id| self.paused.is_paused(id));
        let facts = Facts {
            role: session.role.as_deref(),
            engine_session_id: session.engine_session_id.as_deref(),
            dead: session.resumability == "dead",
            events: &events,
            superseded,
            max_attempts,
            paused,
        };
        Ok(will_recover_automatically(&facts, ignore_pause))
    }

    /// The down successor completed a turn, is durably resumable and will be resumed: the halted watch keeps waiting through a pause (decision 91ac2b79).
    pub async fn waiting_for_recovery(&self, fresh: &Session) -> Result<bool, StoreError> {
        Ok(fresh.turn_seq > 0 && self.resume.durably_resumable(fresh).await && self.will_recover(fresh, true).await?)
    }

    async fn max_attempts(&self, project_id: &str) -> Result<Option<f64>, StoreError> {
        let Some(project) = self.store.project_get(project_id.to_owned()).await? else { return Ok(None) };
        let stored = self.store.project_config_override(project.id).await?;
        let config = resolve_config(stored.as_ref().map(|read| &read.typed), None, &self.env.layer);
        Ok(Some(config.orchestration.crash_recovery_max_attempts.0))
    }
}

#[cfg(test)]
mod tests;

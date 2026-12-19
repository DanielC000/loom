//! What a due wake does to a PARKED worker. TS: `SessionService.resumeForWake` and `resumeForWakeSync` (sessions/service.ts:12898-12956).
//!
//! A park is a stop that keeps the session resumable; its timed wake brings the worker back as the same engine session, but only when the
//! manager's cap has a seat. Order matters and is the reference's: the pause first, then the cap, then the claim. Every outcome of the cap
//! check is a DEFER (the wake is put back and tried on the next tick, decision e6277d9c), a full cap tells the manager once per episode, and a
//! failure that no later tick can fix drops the wake and tells the manager, who is the only party left that can bring the worker back.
//!
//! A wake for any other session resumes as it always did. The one difference from the reference: a start refused as `StartError::ExitPending`
//! waits for the next tick on BOTH paths (O26); the reference has no such state. The tick's own liveness read is true during an exit write, so
//! this is reached only by a race (record 2fbc4cf3, named residuals).
//! @decision eae46e99 — a parked worker's timed wake reads the opt-in current-plan block AFTER the resume and queues it ALONE, ahead of the wake's
//! own note. ACCEPTED RESIDUAL, as in the reference: a crash between the wake's claim and its note (at most the two bounded git calls of the plan
//! read) loses that note-to-self, and only when a plan is set.

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};

use loom_contract::number::js_number_text;
use loom_contract::project::Project;
use loom_contract::session::Session;
use loom_session::{ClaimRefusal, StartError};
use loom_store::{EventInput, Store};
use serde_json::json;

use super::{KillEpoch, PauseControl, Presence, WakeFailure, WakeHost, WakeResume};
use crate::current_plan::{resolve_current_plan_block, PlanEnv};
use crate::nudge::{Nudge, NudgeKind, NudgeReceipt, Nudges};
use crate::resume::{ResumeClaim, ResumeError, ResumeOpts, ResumeService, Resumed, WorkerCapacity};

/// The opt-in current-plan block of a project (`orchestration.kickoffPlanFile`), `None` when unset or unavailable.
pub trait PlanBlocks: Send + Sync {
    fn block<'a>(&'a self, project: &'a Project) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>>;
}

impl PlanBlocks for PlanEnv {
    fn block<'a>(&'a self, project: &'a Project) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(resolve_current_plan_block(project, self))
    }
}

pub struct ParkWakeHost {
    store: Store,
    resume: ResumeService,
    pause: Arc<dyn PauseControl>,
    nudges: Arc<dyn Nudges>,
    plans: Arc<dyn PlanBlocks>,
    /// The parked workers whose manager has been told their wake is waiting for a seat, so a wake deferred tick after tick tells it once
    /// (`parkWakeDeferredNotified`). Held only for the insert and the remove, never across an await.
    notified: Mutex<HashSet<String>>,
}

fn paused_text() -> String {
    "park wake deferred: orchestration paused".to_owned()
}

impl ParkWakeHost {
    pub fn new(
        store: Store,
        resume: ResumeService,
        pause: Arc<dyn PauseControl>,
        nudges: Arc<dyn Nudges>,
        plans: Arc<dyn PlanBlocks>,
    ) -> Self {
        Self { store, resume, pause, nudges, plans, notified: Mutex::new(HashSet::new()) }
    }

    fn forget_episode(&self, session_id: &str) {
        self.notified.lock().unwrap_or_else(PoisonError::into_inner).remove(session_id);
    }

    /// The worker is parked, its manager has a seat for it, and the claim decides: the whole of `resumeForWakeSync`'s parked branch.
    async fn resume_parked(&self, session: &Session, manager: &str, decided_at: KillEpoch) -> Result<WakeResume, WakeFailure> {
        if self.pause.is_paused(manager) {
            return Err(WakeFailure::Deferred(paused_text()));
        }
        let capacity =
            self.resume.worker_capacity(manager).await.map_err(|error| WakeFailure::Deferred(format!("park wake deferred: {error}")))?;
        if capacity.is_full() {
            self.cap_full(session, manager, &capacity).await;
            return Err(WakeFailure::Deferred("park wake deferred: worker cap full".to_owned()));
        }
        self.forget_episode(&session.id);
        let project = self.store.project_get(session.project_id.clone()).await.ok().flatten();
        let opts = ResumeOpts { claim: ResumeClaim::ParkWake, decided_at: Some(decided_at), ..ResumeOpts::default() };
        match self.resume.resume_outcome(&session.id, opts).await {
            Ok(Resumed::Started(_)) => {
                self.queue_plan(session, project.as_ref()).await;
                Ok(WakeResume::Resumed)
            }
            Ok(Resumed::AlreadyLive(_)) => Ok(WakeResume::Superseded),
            Err(ResumeError::Claim(refused)) if matches!(refused.kind, ClaimRefusal::CapFull { .. }) => {
                // The seat went between the read and the claim: the same episode, judged by the claim.
                if let Ok(capacity) = self.resume.worker_capacity(manager).await {
                    self.cap_full(session, manager, &capacity).await;
                }
                Err(WakeFailure::Deferred(refused.message()))
            }
            Err(error) if waits(&error) => Err(WakeFailure::Deferred(format!("park wake deferred: {error}"))),
            Err(error) => {
                self.dropped(session, manager, &error.to_string()).await;
                Err(WakeFailure::Dropped(error.to_string()))
            }
        }
    }

    /// The cap-full episode: the audit event and the manager's nudge, once until the worker comes back (service.ts:12926-12936).
    async fn cap_full(&self, session: &Session, manager: &str, capacity: &WorkerCapacity) {
        if !self.notified.lock().unwrap_or_else(PoisonError::into_inner).insert(session.id.clone()) {
            return;
        }
        let event = EventInput {
            manager_session_id: manager.to_owned(),
            kind: "worker_park_wake_deferred".to_owned(),
            detail: json!({ "phase": "cap_full", "cap": capacity.cap, "live": capacity.live }),
            worker_session_id: Some(session.id.clone()),
            task_id: session.task_id.clone(),
        };
        if let Err(error) = self.store.event_append(event).await {
            tracing::warn!(%error, session = %session.id, "[wake] the park-wake deferral could not be filed");
        }
        let text = format!(
            "[loom:park-wake-deferred] parked worker {}{} is due to resume but your worker cap ({}) is full — its wake is deferred and retried each tick. Free a slot (worker_stop/worker_park another) or worker_unpark it once one frees.",
            session.id,
            task_suffix(session),
            js_number_text(capacity.cap.0),
        );
        self.tell_manager(manager, text).await;
    }

    async fn dropped(&self, session: &Session, manager: &str, reason: &str) {
        let text = format!(
            "[loom:park-wake-dropped] parked worker {}{} could not be resumed at its timed wake ({reason}); the wake is gone and the worker is still parked. Fix the cause and worker_unpark it, or worker_stop it.",
            session.id,
            task_suffix(session),
        );
        self.tell_manager(manager, text).await;
    }

    async fn tell_manager(&self, manager: &str, text: String) {
        let role = self.store.session_get(manager.to_owned()).await.ok().flatten().and_then(|session| session.role);
        drop(self.nudges.send(Nudge { session_id: manager.to_owned(), role, text, task_id: None, kind: NudgeKind::Warning }));
    }

    /// The plan rides ALONE, as its own turn ahead of the wake's own note: a timed wake has no manager text to append it to.
    async fn queue_plan(&self, session: &Session, project: Option<&Project>) {
        let Some(block) = (match project {
            Some(project) => self.plans.block(project).await,
            None => None,
        }) else {
            return;
        };
        drop(self.nudges.send(Nudge {
            session_id: session.id.clone(),
            role: session.role.clone(),
            text: block,
            task_id: session.task_id.clone(),
            kind: NudgeKind::Agent,
        }));
    }

    async fn resume_plain(&self, session_id: &str, decided_at: KillEpoch) -> Result<WakeResume, WakeFailure> {
        // @decision 2f667dc3 — a plain wake is exempt from the pause (the reference's wake tick reads no pause), but a kill-all that fired since it decided still
        // refuses it.
        let opts = ResumeOpts { decided_at: Some(decided_at), pause_exempt: true, ..ResumeOpts::default() };
        match self.resume.resume(session_id, opts).await {
            Ok(_) => Ok(WakeResume::Resumed),
            Err(error) if error.is_halt() || matches!(&error, ResumeError::Start(start) if start_waits(start)) => {
                Err(WakeFailure::Deferred(format!("wake deferred: {error}")))
            }
            Err(error) => Err(WakeFailure::Dropped(error.to_string())),
        }
    }
}

/// Whether a failed start clears by waiting: a transient refusal, or a daemon that is stopping (`Closed`: the wake goes back for the next boot, it
/// is never dropped for a shutdown).
fn start_waits(start: &StartError) -> bool {
    start.is_transient() || matches!(start, StartError::Closed)
}

/// Whether a failed park-wake resume clears by waiting: a claim refused for a reason that passes (a start or merge in flight, an unreadable
/// tracker), an id whose previous run is still writing its exit row, or a daemon that is stopping. Typed, never read off the message (decision
/// e6277d9c).
fn waits(error: &ResumeError) -> bool {
    match error {
        ResumeError::Claim(refused) => refused.transient,
        ResumeError::Start(start) => start_waits(start),
        _ => false,
    }
}

fn task_suffix(session: &Session) -> String {
    session.task_id.as_deref().map(|task| format!(" (task {task})")).unwrap_or_default()
}

impl WakeHost for ParkWakeHost {
    fn presence(&self, session_id: &str) -> Presence {
        if self.resume.is_exiting(session_id) {
            Presence::Exiting
        } else if self.resume.is_live_or_starting(session_id) {
            Presence::Running
        } else {
            Presence::Absent
        }
    }

    async fn resume(&self, session_id: &str) -> Result<WakeResume, WakeFailure> {
        // The decision begins here, before any read: a kill-all that fires after this refuses the resume at its claim.
        let decided_at = self.pause.kill_epoch();
        if self.resume.is_exiting(session_id) {
            return Err(WakeFailure::Deferred(format!("wake deferred: {}", StartError::ExitPending(session_id.to_owned()))));
        }
        let session = match self.store.session_get(session_id.to_owned()).await {
            Ok(session) => session,
            Err(error) => return Err(WakeFailure::Dropped(ResumeError::from(error).to_string())),
        };
        if let Some(session) = session {
            if let (Some("worker"), Some(manager)) = (session.role.as_deref(), session.parent_session_id.as_deref()) {
                match self.store.session_is_worker_parked(session.id.clone()).await {
                    Ok(true) => return self.resume_parked(&session, manager, decided_at).await,
                    Ok(false) => {}
                    Err(error) => return Err(WakeFailure::Dropped(ResumeError::from(error).to_string())),
                }
            }
        }
        self.resume_plain(session_id, decided_at).await
    }

    fn nudge(&self, nudge: Nudge) -> NudgeReceipt {
        self.nudges.send(nudge)
    }
}

#[cfg(test)]
mod tests {
    use loom_session::{ClaimMode, ClaimRefused};

    use super::*;

    fn claim(refused: ClaimRefused) -> ResumeError {
        ResumeError::Claim(refused)
    }

    /// Decision e6277d9c: the kind is typed, never read off the message. A start or merge in flight, an unreadable tracker and an exit row still
    /// being written clear by waiting; a live holder, a parked holder and every other failure do not.
    #[test]
    fn only_a_failure_that_clears_by_waiting_defers_a_park_wake() {
        let task = || Some("t1".to_owned());
        let mode = ClaimMode::ParkWake;
        assert!(waits(&claim(ClaimRefused::spawn_in_flight(mode, task()))));
        assert!(waits(&claim(ClaimRefused::merge_in_flight(mode, task(), "op".to_owned()))));
        assert!(waits(&claim(ClaimRefused::facts_unavailable(mode, task()))));
        assert!(
            waits(&ResumeError::Start(StartError::ExitPending("w1".to_owned()))),
            "O26: the previous run's exit row is still being written"
        );
        assert!(!waits(&claim(ClaimRefused::live_worker(mode, task(), "w2".to_owned()))));
        assert!(!waits(&claim(ClaimRefused::parked(mode, task(), "w2".to_owned()))));
        assert!(waits(&ResumeError::Start(StartError::Closed)), "a stopping daemon defers the wake, never drops it");
        assert!(!waits(&ResumeError::Start(StartError::Duplicate("w1".to_owned()))));
        assert!(!waits(&ResumeError::NotFound));
        assert!(!waits(&ResumeError::WorkerRetired));
    }
}

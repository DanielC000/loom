//! Bringing a stopped session back: the human resume and the Archive restore. TS: `SessionService.resume` and `restoreSession`
//! (sessions/service.ts:5166, :11040), reached by `POST /api/sessions/:id/resume` and `/restore`.
//!
//! The checks run in the reference's order and with its texts (`checks`); the start itself is `start::StartCtx::start_claude_session` under
//! `ClaimBuilder::resume`, whose claim makes the one-live-worker-per-task refusals. See `docs/decisions/5e4b0230-resume-service.md` for what this
//! build does not carry over from the reference.
//! @decision 5e4b0230 — the row is flipped live BEFORE the start (the reference's M5 ordering, so a fast exit's `exited` wins) and rolled back on
//! any failure; a refused claim puts the row back exactly as it was, never `exited` with an error.

mod assemble;
mod capacity;
mod checks;
mod durable;
mod error;
mod fleet;
mod fresh;
mod fresh_prompt;
mod probes;
mod recycle;

use std::sync::Arc;

use loom_contract::config::resolve_config;
use loom_contract::enums::SessionRole;
use loom_contract::maybe::Maybe;
use loom_contract::profile::resolve::{profile_spawn_role, resolve_profile};
use loom_contract::secret::Secret;
use loom_contract::session::Session;
use loom_gateway::project_validate::rebind::{manager_session_barred_from, OperationalDirs};
use loom_gateway::project_validate::PathProbe;
use loom_gateway::{ControlFuture, ProjectDirs, ResumeFailure, SessionControl, StartFailure, StartKind, StopMode};
use loom_store::{CapabilitySurface, EventInput, Store};
use serde_json::json;

use crate::current_plan::PlanEnv;
use crate::deploy_staleness::StalenessSource;
use crate::env::Env;
use crate::spawn::claim::ClaimBuilder;
use crate::spawn::resolve::{resolve_agent_spawn, ExistingRow, GrantCheck, ResolvedSpawn};
use crate::spawn::sources::SpawnSources;
use crate::start::StartCtx;
use crate::wake::KillEpoch;

use assemble::{resolved_start, resume_skills, ResumeFacts};
pub use capacity::WorkerCapacity;
pub(crate) use checks::row_refusal;
use checks::Checks;
pub use durable::{durably_resumable, is_durably_resumable, transcript_present};
pub use error::{
    safe_failure_reason, ResumeError, MANAGER_SESSION_BARRED, RESUME_TASK_FAILED, SETUP_SESSION_RESUME_BARRED, UNKNOWN_REASON_FALLBACK,
};
pub use fleet::{resume_fleet, resume_fleet_as, resume_fleet_decided, FleetEntry, FleetReport, FleetResumer, Pass, RetryPolicy, Skipped};
pub use fresh::ScheduledStart;
pub use probes::{FsProbes, Probes};
pub use recycle::Successor;

/// Which claim a resume makes: what decides its wording and whether the worker cap is judged (and when). A plain resume has no cap.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ResumeClaim {
    /// Boot, crash recovery and the REST routes.
    #[default]
    Plain,
    /// A manager's `worker_resume` and `worker_unpark`: the cap is judged after the claim and a full cap is refused for good.
    WorkerResume,
    /// A parked worker's timed wake: the cap is judged first and a full cap defers the wake.
    ParkWake,
}

/// Which door a rolled-back start came through; it only words the row's `last_error` and the log lines.
#[derive(Debug, Clone, Copy)]
enum Door {
    Resume,
    Start,
}

impl Door {
    fn noun(self) -> &'static str {
        match self {
            Door::Resume => "resume",
            Door::Start => "start",
        }
    }
}

/// What a resume did. `AlreadyLive`: the registry held the session when the resume ran (another path won the race), so nothing was started and the
/// caller owns no follow-up of a resume it did not make.
#[derive(Debug, Clone)]
pub enum Resumed {
    Started(Session),
    AlreadyLive(Session),
}

impl Resumed {
    pub fn into_session(self) -> Session {
        match self {
            Self::Started(session) | Self::AlreadyLive(session) => session,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ResumeOpts {
    /// The human's escape hatch: a recycled or retired session may be brought back. Never lifts a second live manager, the task claim, or any
    /// check that is not about retirement.
    pub allow_superseded: bool,
    /// The narrow lift of a manager's explicit `worker_resume` (decision e6277d9c): it passes the worker-retirement refusal and nothing else. It
    /// is never folded into `allow_superseded`, which would also pass the recycle refusals.
    pub lift_worker_retirement: bool,
    pub claim: ResumeClaim,
    /// Whether the human pause does not hold this start back. Only the human's own resume sets it; every unattended start (boot, crash recovery, a
    /// wake) is held by the pause AT ITS CLAIM, where a start that passed its own pause check before the latch is still caught. Never folded into
    /// `allow_superseded` (@decision 2f667dc3).
    pub pause_exempt: bool,
    /// The kill epoch the caller read when it decided to start, before any check that reads state. `None` reads it when the service is entered, which is
    /// later than the caller's own decision; the claim builder itself reads none.
    pub decided_at: Option<KillEpoch>,
}

impl ResumeOpts {
    /// The human's resume (the REST routes): the escape hatch on, the plain claim, exempt from the pause (a human resume after a kill is legitimate;
    /// one decided before the kill is still refused by its epoch).
    pub fn human() -> Self {
        Self { allow_superseded: true, pause_exempt: true, ..Self::default() }
    }
}

struct Inner {
    /// Held from the first check to the start's return, so two resumes never interleave their checks, live-flip and start. The singleton scans
    /// (manager, setup, platform) read a registry the start has not reached yet, so only this lock makes them one decision.
    /// @decision 5e4b0230 — every other caller of `start_claude_session` (fresh spawn, recycle, boot resume) must take this same lock, or the
    /// singletons must move into the registry's claim.
    gate: tokio::sync::Mutex<()>,
    /// How many resumes have reached the gate (held or waiting): a test anchors on a second one being blocked behind the first.
    #[cfg(test)]
    gate_arrivals: std::sync::atomic::AtomicUsize,
    store: Store,
    start: Arc<StartCtx>,
    sources: Arc<SpawnSources>,
    claims: ClaimBuilder,
    probes: Arc<dyn Probes>,
    path_probe: Arc<dyn PathProbe>,
    env: Env,
    /// What a fresh start's current-plan read needs from the daemon's environment.
    plans: PlanEnv,
    /// What a manager's fresh start reads its deploy-staleness notice from.
    staleness: Arc<dyn StalenessSource>,
}

#[derive(Clone)]
pub struct ResumeService {
    inner: Arc<Inner>,
}

/// A manager's `maxConcurrentWorkers` as the slot count a claim is judged against: the reference judges `cap - live - inFlight <= 0`, so a
/// fraction rounds up and a cap that is zero, negative or not a number admits nothing.
pub fn worker_limit(configured: f64) -> usize {
    if configured.is_nan() || configured <= 0.0 {
        0
    } else {
        configured.ceil() as usize
    }
}

/// A fresh per-start hook credential: two random 128-bit ids, as text.
fn new_hook_token() -> Secret {
    Secret::from(format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple()))
}

fn event(manager: &str, kind: &str, worker: Option<&Session>, detail: serde_json::Value) -> EventInput {
    EventInput {
        manager_session_id: manager.to_owned(),
        kind: kind.to_owned(),
        detail,
        worker_session_id: worker.map(|session| session.id.clone()),
        task_id: worker.and_then(|session| session.task_id.clone()),
    }
}

impl ResumeService {
    pub fn new(
        store: Store,
        start: Arc<StartCtx>,
        sources: Arc<SpawnSources>,
        claims: ClaimBuilder,
        path_probe: Arc<dyn PathProbe>,
        env: Env,
        staleness: Arc<dyn StalenessSource>,
    ) -> Self {
        let probes = Arc::new(FsProbes::new(start.claude_dirs().projects_root()));
        let plans =
            PlanEnv { base_env: env.inherited.0.clone(), sentinel_dir: env.home.join("tmp").join("git-sentinel"), store: store.clone() };
        Self {
            inner: Arc::new(Inner {
                gate: Default::default(),
                #[cfg(test)]
                gate_arrivals: Default::default(),
                store,
                start,
                sources,
                claims,
                probes,
                path_probe,
                env,
                plans,
                staleness,
            }),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_probes(self, probes: Arc<dyn Probes>) -> Self {
        let inner = Arc::try_unwrap(self.inner).unwrap_or_else(|_| panic!("a service is configured before it is shared"));
        Self { inner: Arc::new(Inner { probes, ..inner }) }
    }

    /// Whether the registry holds the id at all (a start in progress and an exit still being written included): a resume of it is a no-op.
    pub fn is_live_or_starting(&self, session_id: &str) -> bool {
        self.inner.start.registry().is_live_or_starting(session_id)
    }

    /// Whether the id's run has ended while its exit row is still being written (the registry's own answer).
    pub fn is_exiting(&self, session_id: &str) -> bool {
        self.inner.start.registry().is_exiting(session_id)
    }

    /// The live manager that would refuse this manager's resume because it holds the agent (TS `findSupersedingLiveManager`, service.ts:4453). It runs
    /// the resume's own check, so the two cannot drift. `None` for any other role; a read that fails answers `None`, and the resume then asks again.
    pub(crate) async fn second_live_holder(&self, session: &Session) -> Option<String> {
        if session.role.as_deref() != Some("manager") {
            return None;
        }
        match self.checks().second_live_manager(session).await {
            Err(ResumeError::SecondLiveManager { holder }) => Some(holder),
            _ => None,
        }
    }

    /// Why a worker's task is held by another worker or a merge: the registry's own judgement of the claim a resume would make, read-only (TS
    /// `findTaskClaimRefusal`, service.ts:3536).
    pub(crate) fn task_claim_refusal(&self, session: &Session) -> Option<String> {
        let claim = self.inner.claims.resume(session, ClaimBuilder::admit(&ResumeOpts::default(), self.kill_epoch()));
        self.inner.start.registry().claim_refusal(&claim).map(|refused| refused.message())
    }

    /// Whether the row could be resumed from its engine transcript and working directory alone (TS `isDurablyResumable`).
    pub async fn durably_resumable(&self, session: &Session) -> bool {
        durable::durably_resumable(&self.inner.probes, session).await
    }

    fn checks(&self) -> Checks<'_> {
        Checks { store: &self.inner.store, registry: self.inner.start.registry(), probes: &self.inner.probes }
    }

    /// `restoreSession`: a session stamped dead is only shown again (view-only), any other is resumed with the human's override.
    pub async fn restore(&self, session_id: &str) -> Result<(), ResumeError> {
        self.restore_at(session_id, self.kill_epoch()).await
    }

    /// [`Self::restore`] for a click that decided at `decided_at`, read by the caller before anything else.
    pub async fn restore_at(&self, session_id: &str, decided_at: KillEpoch) -> Result<(), ResumeError> {
        let opts = ResumeOpts::human();
        let _held = self.inner.gate.lock().await;
        let session = self.inner.store.session_get(session_id.to_owned()).await?.ok_or(ResumeError::NotFound)?;
        if session.resumability == "dead" {
            self.inner.store.session_restore(session.id).await?;
            return Ok(());
        }
        self.resume_held(session_id, opts, decided_at).await.map(|_| ())
    }

    /// The kill epoch a start decides under: callers read it before any check of their own and pass it in `ResumeOpts::decided_at`.
    pub fn kill_epoch(&self) -> KillEpoch {
        self.inner.claims.kill_epoch()
    }

    pub async fn resume(&self, session_id: &str, opts: ResumeOpts) -> Result<Session, ResumeError> {
        self.resume_outcome(session_id, opts).await.map(Resumed::into_session)
    }

    /// `resume`, saying whether this call started the session.
    pub async fn resume_outcome(&self, session_id: &str, opts: ResumeOpts) -> Result<Resumed, ResumeError> {
        #[cfg(test)]
        self.inner.gate_arrivals.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let decided_at = opts.decided_at.unwrap_or_else(|| self.kill_epoch());
        let _held = self.inner.gate.lock().await;
        self.resume_held(session_id, opts, decided_at).await
    }

    /// The resume itself; the caller holds `gate`. A session the registry holds at all (starting included) is already alive.
    async fn resume_held(&self, session_id: &str, opts: ResumeOpts, decided_at: KillEpoch) -> Result<Resumed, ResumeError> {
        let inner = &*self.inner;
        let session = inner.store.session_get(session_id.to_owned()).await?.ok_or(ResumeError::NotFound)?;
        if inner.start.registry().is_live_or_starting(&session.id) {
            return Ok(Resumed::AlreadyLive(session));
        }
        let checks = self.checks();
        let role = session.role.as_deref().map(SessionRole::from);
        if role == Some(SessionRole::Manager) {
            checks.second_live_manager(&session).await?;
        }
        row_refusal(&session)?;
        checks.engine_transcript(&session).await?;
        checks.working_directory(&session).await?;
        if !opts.allow_superseded && checks.superseded_by_recycle(&session.id).await? {
            return Err(ResumeError::Recycled);
        }
        if !opts.allow_superseded
            && inner.store.events_has_worker_event_kind(session.id.clone(), "recycle_successor_retired".to_owned()).await?
        {
            return Err(ResumeError::SuccessorRetired);
        }
        let retirement_active = inner.store.events_is_worker_retirement_active(session.id.clone()).await?;
        if !opts.allow_superseded && !opts.lift_worker_retirement && retirement_active {
            return Err(ResumeError::WorkerRetired);
        }
        let was_parked = role == Some(SessionRole::Worker) && inner.store.session_is_worker_parked(session.id.clone()).await?;
        let project = inner.store.project_get(session.project_id.clone()).await?.ok_or(ResumeError::ProjectNotFound)?;
        if role == Some(SessionRole::Manager) && self.manager_barred(&session, &project).await? {
            return Err(ResumeError::ManagerBarred);
        }
        if role == Some(SessionRole::Setup) {
            checks.setup_sibling(&session).await?;
        }
        if role == Some(SessionRole::Platform) {
            checks.platform_lead(&session, inner.env.dev).await?;
        }
        let stored = inner.store.project_config_override(project.id.clone()).await?;
        let config = resolve_config(stored.as_ref().map(|read| &read.typed), None, &inner.env.layer);
        let agent = inner.store.agent_get(session.agent_id.clone()).await?;
        let spawn = match &agent {
            Some(agent) => {
                let force_plain = self.effective_force_plain(&session, agent).await?;
                let check = GrantCheck::ExistingRow(ExistingRow::Resume);
                Some(resolve_agent_spawn(&inner.store, agent, &config.permission, role.as_ref(), force_plain, check).await?)
            }
            None => None,
        };
        let sources = inner.sources.resolve(Some(&project.id), &config.session_env).await;
        let hook_token = new_hook_token();
        let start = resolved_start(ResumeFacts {
            session: &session,
            project: &project,
            config: &config,
            spawn: spawn.as_ref(),
            sources,
            env: &inner.env,
            claim: self.claim_for(&session, &opts, decided_at, worker_limit(config.orchestration.max_concurrent_workers.0)),
            hook_token,
            now_iso: loom_store::iso_now(),
        })?;
        self.flip_live_and_start(&session, start).await?;
        let profile_id = agent.as_ref().and_then(|agent| agent.profile_id.clone());
        let lift = ((opts.allow_superseded || opts.lift_worker_retirement) && retirement_active).then_some(if opts.allow_superseded {
            "allow_superseded_resume"
        } else {
            "manager_worker_resume"
        });
        self.after_start(&session, spawn.as_ref(), profile_id, lift, was_parked).await;
        Ok(Resumed::Started(Session { process_state: "live".to_owned(), busy: false, ..session }))
    }

    fn claim_for(&self, session: &Session, opts: &ResumeOpts, decided_at: KillEpoch, limit: usize) -> loom_session::ClaimKey {
        let claims = &self.inner.claims;
        let admission = ClaimBuilder::admit(opts, decided_at);
        match opts.claim {
            ResumeClaim::Plain => claims.resume(session, admission),
            ResumeClaim::WorkerResume => claims.worker_resume(session, limit, admission),
            ResumeClaim::ParkWake => claims.park_wake(session, limit, admission),
        }
    }

    /// Ends the park epoch of a worker that has come back, only once its start succeeded (decision e6277d9c: a failed resume stays parked). The
    /// park's OWN wake is deleted and the unpark filed in ONE transaction, at the chokepoint every resume path funnels through, so a human resume
    /// or a restart never leaves a "your timed park has ended" nudge pending for a worker that is no longer parked (service.ts:5418-5430), and a
    /// deferred wake's put-back can never land between the two.
    async fn end_park(&self, session: &Session, manager: &str) {
        let unparked = event(manager, "worker_unparked", Some(session), json!({ "reason": "resume" }));
        if let Err(error) = self.inner.store.wake_end_park(session.id.clone(), unparked).await {
            tracing::warn!(%error, session = %session.id, "the park could not be ended after a resume (bookkeeping only)");
        }
    }

    /// `effectiveForcePlain`: the row's own sticky `forcedPlain`, or a role-less row whose agent's CURRENT profile would confer a spawnable role
    /// (decisions 963462f5, f900237d).
    async fn effective_force_plain(&self, session: &Session, agent: &loom_contract::agent::Agent) -> Result<bool, ResumeError> {
        if session.forced_plain == Some(true) {
            return Ok(true);
        }
        if session.role.is_some() {
            return Ok(false);
        }
        let Some(profile_id) = agent.profile_id.clone() else { return Ok(false) };
        let Some(profile) = self.inner.store.profile_get(profile_id).await? else { return Ok(false) };
        let resolved = resolve_profile(agent, Some(&profile));
        Ok(profile_spawn_role(resolved.role.as_ref()).is_some())
    }

    /// `managerSessionBarredFrom`: a project no manager session can start in. A probe that panicked answered nothing, so it bars.
    async fn project_barred(&self, project: &loom_contract::project::Project) -> bool {
        let inner = &*self.inner;
        let dirs = ProjectDirs::under(&inner.env.home, &inner.env.project_work_root);
        let (probe, reserved, repo) = (Arc::clone(&inner.path_probe), project.reserved, project.repo_path.clone());
        let (home, worktrees) = (inner.env.home.to_string_lossy().into_owned(), dirs.worktrees.to_string_lossy().into_owned());
        tokio::task::spawn_blocking(move || {
            manager_session_barred_from(probe.as_ref(), reserved, &repo, OperationalDirs { loom_home: &home, worktrees_dir: &worktrees })
        })
        .await
        .unwrap_or(true)
    }

    /// `project_barred`, and the `manager_session_barred` event the reference files before a resume refuses.
    async fn manager_barred(&self, session: &Session, project: &loom_contract::project::Project) -> Result<bool, ResumeError> {
        let inner = &*self.inner;
        let barred = self.project_barred(project).await;
        if barred {
            let live_workers: Vec<String> = inner
                .store
                .session_workers(session.id.clone())
                .await?
                .into_iter()
                .filter(|worker| worker.process_state == "live")
                .map(|worker| worker.id)
                .collect();
            let detail = json!({ "source": "resume", "projectId": project.id, "repoPath": project.repo_path, "reserved": project.reserved, "liveWorkerIds": live_workers });
            inner.store.event_append(event(&session.id, "manager_session_barred", None, detail)).await?;
        }
        Ok(barred)
    }

    /// The live-flip, the unarchive and the start, in the reference's order (decision 5e4b0230), with the rollback of every failure.
    async fn flip_live_and_start(&self, session: &Session, start: crate::start::ResolvedStart) -> Result<(), ResumeError> {
        let store = &self.inner.store;
        store.session_flip_fresh_live(session.id.clone()).await?;
        if let Err(error) = store.session_restore(session.id.clone()).await {
            let error = ResumeError::Store(error);
            self.roll_back(session, &error, Door::Resume).await;
            return Err(error);
        }
        self.launch(session, start, Door::Resume).await
    }

    /// The start itself, with the rollback of its failure.
    async fn launch(&self, session: &Session, start: crate::start::ResolvedStart, door: Door) -> Result<(), ResumeError> {
        match self.inner.start.start_claude_session(start).await {
            Ok(_) => Ok(()),
            Err(error) => {
                let error = ResumeError::from(error);
                self.roll_back(session, &error, door).await;
                if error.is_killed() {
                    // Fail closed: a worker whose retirement could not be filed answers a store fault, not the halt, so a wake is dropped rather than put back.
                    self.retire_killed(session).await?;
                }
                Err(error)
            }
        }
    }

    /// A worker whose start the kill-all refused at its claim is retired like the one it stopped: in the reference its start would have been live and
    /// retired synchronously, and retirement is what cancels its wakes and bars every automatic start after it, a wake that was put back included. A
    /// human resume lifts it (`allow_superseded`). Any other role is untouched (@decision 2f667dc3).
    /// One transaction: the wakes, the `worker_retired` event and the close of an open crash episode (`Store::worker_retire_killed`), so a failure leaves
    /// none of the three and the caller refuses the start for it.
    async fn retire_killed(&self, session: &Session) -> Result<(), ResumeError> {
        match self.inner.store.worker_retire_killed(session.id.clone(), "kill_all_workers".to_owned()).await {
            Ok(_) => Ok(()),
            Err(error) => {
                tracing::error!(%error, session = %session.id, "the retirement of a worker whose start the kill-all refused failed; the start stays refused");
                Err(ResumeError::Store(error))
            }
        }
    }

    /// `reconcileFailedSpawn` and the re-archive of the reference; for a start that never began, the row is put back as it was, except the usage-limit episode the fresh-live flip already cleared.
    async fn roll_back(&self, session: &Session, error: &ResumeError, door: Door) {
        if error.leaves_row() {
            return;
        }
        let store = &self.inner.store;
        let unstarted = error.is_unstarted();
        let state = if unstarted { session.process_state.clone() } else { "exited".to_owned() };
        let noun = door.noun();
        if let Err(e) = store.session_set_process_state(session.id.clone(), state).await {
            tracing::warn!(%e, session = %session.id, "the row could not be rolled back after a failed {noun}");
        }
        if !unstarted {
            let message = format!("session spawn failed before it could start: {}", error.text_for(door));
            if let Err(e) = store.session_set_last_error(session.id.clone(), Some(message)).await {
                tracing::warn!(%e, session = %session.id, "the spawn failure could not be recorded");
            }
        }
        if session.archived_at.is_some() {
            let at = unstarted.then(|| session.archived_at.clone()).flatten();
            if let Err(e) = store.session_archive(session.id.clone(), at).await {
                tracing::warn!(%e, session = %session.id, "the archive stamp could not be restored after a failed {noun}");
            }
        }
    }

    /// What the reference does once the spawn has succeeded. The session is live from here: every step is bookkeeping, and a failure is logged,
    /// never reported (the owner would retry and double-start it, decision 2fd55955).
    async fn after_start(
        &self,
        session: &Session,
        spawn: Option<&ResolvedSpawn>,
        profile_id: Option<String>,
        lift_retirement: Option<&str>,
        was_parked: bool,
    ) {
        let store = &self.inner.store;
        let note = |what: &str, error: loom_store::StoreError| tracing::warn!(%error, session = %session.id, "{what} failed after a resume (bookkeeping only)");
        if session.resumability == "dead" {
            if let Err(e) = store.session_set_resumability(session.id.clone(), "resumable".to_owned()).await {
                note("clearing the dead stamp", e);
            }
        }
        let skills = resume_skills(session, spawn.and_then(|spawn| spawn.profile_role.as_ref()));
        if skills.dropped {
            let patch = CapabilitySurface { skills: Maybe::Null, ..CapabilitySurface::default() };
            if let Err(e) = store.session_set_capability_surface(session.id.clone(), patch).await {
                note("persisting the dropped skills", e);
            }
            self.file_skills_dropped(session, spawn, profile_id).await;
        }
        let manager = session.parent_session_id.clone().unwrap_or_default();
        if let Some(reason) = lift_retirement {
            let lifted = event(&manager, "worker_retirement_lifted", Some(session), json!({ "reason": reason }));
            if let Err(e) = store.event_append(lifted).await {
                note("filing the retirement lift", e);
            }
        }
        if was_parked {
            self.end_park(session, &manager).await;
        }
    }

    async fn file_skills_dropped(&self, session: &Session, spawn: Option<&ResolvedSpawn>, profile_id: Option<String>) {
        let Some(role) = session.role.as_deref() else { return };
        let profile_role = spawn.and_then(|spawn| spawn.profile_role.as_ref()).map(SessionRole::as_str);
        let reason = loom_contract::profile::session_grants::locked_role_skills_dropped_reason(role, profile_role);
        let detail = json!({
            "sessionRole": role, "agentId": session.agent_id, "profileId": profile_id, "profileRole": profile_role,
            "reason": reason, "trigger": "resume",
        });
        if let Err(error) = self.inner.store.event_append(event(&session.id, "locked_role_skills_dropped", Some(session), detail)).await {
            tracing::warn!(%error, session = %session.id, "the dropped-skills audit event could not be filed");
        }
    }
}

/// Runs `work` on a task of its own and waits for it: a caller that stops waiting (a dropped request) cannot leave a row flipped live with nothing
/// started, or skip what follows the start.
async fn detached<T: Send + 'static>(
    work: impl std::future::Future<Output = Result<T, ResumeError>> + Send + 'static,
) -> Result<T, ResumeError> {
    tokio::spawn(work).await.unwrap_or(Err(ResumeError::TaskFailed))
}

impl SessionControl for ResumeService {
    fn stop(&self, session_id: String, mode: StopMode) -> ControlFuture<Result<(), String>> {
        let service = self.clone();
        let how = match mode {
            StopMode::Graceful => loom_pty::KillMode::Graceful,
            StopMode::Hard => loom_pty::KillMode::Hard,
        };
        Box::pin(async move {
            let inner = &service.inner;
            crate::session_stop::stop_session(&inner.store, &inner.start, &session_id, how).await.map_err(|error| error.to_string())
        })
    }

    fn kill_all_workers(&self) -> ControlFuture<Result<loom_gateway::KillOutcome, String>> {
        let service = self.clone();
        Box::pin(async move {
            let inner = &service.inner;
            crate::session_stop::kill_all_workers(&inner.store, &inner.start).await.map_err(|error| error.to_string())
        })
    }

    fn resume(&self, session_id: String) -> ControlFuture<Result<Session, ResumeFailure>> {
        let service = self.clone();
        let opts = ResumeOpts { decided_at: Some(service.kill_epoch()), ..ResumeOpts::human() };
        Box::pin(async move { detached(async move { service.resume(&session_id, opts).await }).await.map_err(ResumeError::into_failure) })
    }

    fn restore(&self, session_id: String) -> ControlFuture<Result<(), ResumeFailure>> {
        let service = self.clone();
        let decided_at = service.kill_epoch();
        Box::pin(async move {
            detached(async move { service.restore_at(&session_id, decided_at).await }).await.map_err(ResumeError::into_failure)
        })
    }

    fn start(&self, agent_id: String, kind: StartKind) -> ControlFuture<Result<Session, StartFailure>> {
        let service = self.clone();
        let decided_at = service.kill_epoch();
        Box::pin(async move {
            detached(async move { service.start_at(&agent_id, kind, decided_at).await }).await.map_err(ResumeError::into_start_failure)
        })
    }
}

#[cfg(test)]
mod tests;

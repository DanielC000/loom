//! The claim each kind of worker start makes, built from the row it starts. TS: `resumeTaskClaimRefusalDetail` and `claimTaskWorktreeRefusalDetail`
//! (sessions/service.ts:3494-3534), whose checks the registry makes over its own slots; what it cannot see, a merge in flight and a parked
//! worker, are the facts closures built here (decisions 936dd348, 641cc62c, e6277d9c).
//!
//! The held task and manager are read from the row inside each builder, never passed in as a flag: a caller that could say "this is a worker" or
//! "this manager" for a session it did not read would hold the wrong task.

use std::sync::Arc;

use loom_contract::session::Session;
use loom_session::{ClaimFacts, ClaimKey, ClaimMode, ClaimRefused, Held};
use loom_store::Store;
use tokio::runtime::Handle;

use crate::resume::ResumeOpts;
use crate::wake::{KillEpoch, PauseControl};

/// The tracker could not read its state, so it can say neither "a merge is in flight" nor "none is".
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TrackerUnreadable;

/// The merge or gate operations in flight, keyed by task (TS `inFlightMergeTaskIds`) and by session (TS `hasLiveGateForSession`). The merge path
/// owns it; it is a trait so this module does not depend on the merge and a test can name an operation.
///
/// A real implementation answers `Ok(None)` only when it READ its state and found nothing in flight. A state it cannot read is `Err`, which the
/// claim turns into [`ClaimRefused::facts_unavailable`]: a start that cannot tell whether a merge is running must not go ahead.
pub trait MergeTracker: Send + Sync + 'static {
    /// The op id of a merge or batch in flight for `task_id`, when there is one.
    fn op_for_task(&self, task_id: &str) -> Result<Option<String>, TrackerUnreadable>;

    /// The op id of any gate (a self-check or a merge) live for this worker's session, taskless or not (service.ts:6703).
    fn op_for_session(&self, session_id: &str) -> Result<Option<String>, TrackerUnreadable>;
}

/// The tracker of a daemon whose merge path is not built: no merge or gate is ever in flight, so none refuses a resume.
/// P8-7 owes the real merge and gate registry, and with it the real implementation of both reads.
pub struct NoMerges;

impl MergeTracker for NoMerges {
    fn op_for_task(&self, _task_id: &str) -> Result<Option<String>, TrackerUnreadable> {
        Ok(None)
    }

    fn op_for_session(&self, _session_id: &str) -> Result<Option<String>, TrackerUnreadable> {
        Ok(None)
    }
}

/// What a worker start answers to at its claim, beyond its task: the human pause and the kill-all it must not outlive (@decision 2f667dc3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Admission {
    /// Only the human's own start is exempt from the pause; fail closed, so a start that says nothing is held.
    pub pause_exempt: bool,
    /// The kill epoch read when the start decided to go ahead; a kill-all since refuses it, the human's start included.
    pub decided_at: KillEpoch,
}

/// Builds the [`ClaimKey`] of a start. The facts it attaches run on the registry's blocking thread, after the start's slot is in place.
#[derive(Clone)]
pub struct ClaimBuilder {
    store: Store,
    runtime: Handle,
    merges: Arc<dyn MergeTracker>,
    pause: Arc<dyn PauseControl>,
}

/// The worker task a resumed row holds: only a worker with a non-empty task holds one (service.ts:3527).
fn worker_task(session: &Session) -> Option<&str> {
    (session.role.as_deref() == Some("worker")).then_some(session.task_id.as_deref()).flatten().filter(|task| !task.is_empty())
}

/// One read of the merge tracker as a refusal: an op in flight refuses, an unreadable state fails closed, and nothing in flight lets it pass.
fn judged(mode: ClaimMode, task: Option<&str>, read: Result<Option<String>, TrackerUnreadable>) -> Option<ClaimRefused> {
    let task = task.map(str::to_owned);
    match read {
        Ok(Some(op)) => Some(ClaimRefused::merge_in_flight(mode, task, op)),
        Ok(None) => None,
        Err(TrackerUnreadable) => {
            tracing::warn!("[claim] the merge tracker could not be read; the start is refused");
            Some(ClaimRefused::facts_unavailable(mode, task))
        }
    }
}

impl ClaimBuilder {
    pub fn new(store: Store, runtime: Handle, merges: Arc<dyn MergeTracker>, pause: Arc<dyn PauseControl>) -> Self {
        Self { store, runtime, merges, pause }
    }

    /// The kill epoch a start reads when it decides to go ahead.
    pub fn kill_epoch(&self) -> KillEpoch {
        self.pause.kill_epoch()
    }

    /// The admission of a start that was called with `opts` and decided at `decided_at`. The epoch is the caller's to read, never read here: a start that
    /// reached its claim without one would decide at the claim itself and never be refused by a kill.
    pub fn admit(opts: &ResumeOpts, decided_at: KillEpoch) -> Admission {
        Admission { pause_exempt: opts.pause_exempt, decided_at }
    }

    /// A fresh worker start's claim: no task and no manager to hold, only the halt fact. A fresh start is the human's own (pause-exempt), so only a
    /// kill-all since it decided refuses it (@decision 2f667dc3).
    pub fn fresh_worker(&self, decided_at: KillEpoch) -> ClaimKey {
        let admission = Self::admit(&ResumeOpts::human(), decided_at);
        self.claim(
            ClaimMode::Spawn,
            Held { worker: true, ..Held::default() },
            None,
            None,
            self.halt_fact(ClaimMode::Spawn, None, None, admission),
        )
    }

    /// A resume that is no manager's call: boot, crash recovery and the REST routes. It carries NO cap, but it passes the row's own manager, so the
    /// resumed worker counts against that manager's cap for as long as it lives; without it the worker would sit outside the cap for good.
    pub fn resume(&self, session: &Session, admission: Admission) -> ClaimKey {
        if session.role.as_deref() != Some("worker") {
            // Only a worker's row claims a task (service.ts:3527).
            return ClaimKey::none();
        }
        let task = worker_task(session);
        let held = Held { task_id: task.map(str::to_owned), manager_id: session.parent_session_id.clone(), worker: true };
        let halt = self.halt_fact(ClaimMode::Resume, task, session.parent_session_id.as_deref(), admission);
        self.claim(ClaimMode::Resume, held, Some(session.id.clone()), self.merge_fact(ClaimMode::Resume, task, None), halt)
    }

    /// A manager's `worker_resume` and `worker_unpark`: the claim, then the cap of the row's own manager, which a full cap refuses for good. It
    /// also refuses while a gate is live for the worker's session, a taskless worker included (service.ts:12867).
    ///
    /// The manager is the row's `parent_session_id`, never a caller's argument. The caller must already have refused a worker that is not its own
    /// (service.ts:12846, "not your worker"): this builder does not repeat that check.
    pub fn worker_resume(&self, session: &Session, limit: usize, admission: Admission) -> ClaimKey {
        self.capped_resume(ClaimMode::WorkerResume, session, limit, admission)
    }

    /// A parked worker's timed wake: the cap of the row's own manager first, and a full cap defers the wake. Unlike `worker_resume` it takes no
    /// session-gate fact: the reference's `resumeForWakeSync` goes through `resume()`, whose claim is task-keyed (service.ts:3527), and a park
    /// is refused while a gate is live (`parkRefusal`, :12752).
    pub fn park_wake(&self, session: &Session, limit: usize, admission: Admission) -> ClaimKey {
        self.capped_resume(ClaimMode::ParkWake, session, limit, admission)
    }

    /// `worker_spawn`: a live holder, a spawn in flight, a merge in flight or a PARKED worker refuses it, then `manager_id`'s cap.
    pub fn spawn(&self, task_id: Option<&str>, manager_id: &str, limit: usize, admission: Admission) -> ClaimKey {
        let task = task_id.filter(|task| !task.is_empty());
        let held = Held { task_id: task.map(str::to_owned), manager_id: None, worker: true };
        let facts = task.map(|task| self.spawn_side_fact(ClaimMode::Spawn, task, None));
        let halt = self.halt_fact(ClaimMode::Spawn, task, Some(manager_id), admission);
        self.claim(ClaimMode::Spawn, held, None, facts, halt).with_cap(manager_id, limit)
    }

    /// `worker_recycle` of `predecessor`: the same checks as a spawn, the predecessor excluded, and NO cap (a recycle is a 1:1 swap). The
    /// successor passes the predecessor's manager so a third party's cap counts it.
    pub fn recycle(&self, predecessor: &Session, admission: Admission) -> ClaimKey {
        let task = predecessor.task_id.as_deref().filter(|task| !task.is_empty());
        let held = Held { task_id: task.map(str::to_owned), manager_id: predecessor.parent_session_id.clone(), worker: true };
        let facts = task.map(|task| self.spawn_side_fact(ClaimMode::Recycle, task, Some(predecessor.id.clone())));
        let halt = self.halt_fact(ClaimMode::Recycle, task, predecessor.parent_session_id.as_deref(), admission);
        self.claim(ClaimMode::Recycle, held, Some(predecessor.id.clone()), facts, halt)
    }

    /// A resume that counts against the row's own manager's cap. A row with no manager (or no worker role) has no cap to judge and resumes as a
    /// plain one, as the reference's park wake does for any session but a worker with a parent (service.ts:12920).
    fn capped_resume(&self, mode: ClaimMode, session: &Session, limit: usize, admission: Admission) -> ClaimKey {
        let Some(manager_id) = session.parent_session_id.as_deref().filter(|_| session.role.as_deref() == Some("worker")) else {
            return self.resume(session, admission);
        };
        let task = worker_task(session);
        let held = Held { task_id: task.map(str::to_owned), manager_id: None, worker: true };
        let gate_session = (mode == ClaimMode::WorkerResume).then_some(session.id.as_str());
        let halt = self.halt_fact(mode, task, Some(manager_id), admission);
        self.claim(mode, held, Some(session.id.clone()), self.merge_fact(mode, task, gate_session), halt).with_cap(manager_id, limit)
    }

    /// The key with the halt fact first and the start's own facts after it: a start held back by the pause or a kill is refused for that, whatever else
    /// its task says.
    fn claim(&self, mode: ClaimMode, held: Held, exclude: Option<String>, facts: Option<ClaimFacts>, halt: ClaimFacts) -> ClaimKey {
        let mut key = ClaimKey::new(mode, held);
        if let Some(exclude) = exclude {
            key = key.excluding(exclude);
        }
        key.with_facts(match facts {
            Some(facts) => Box::new(move || halt().or_else(facts)),
            None => halt,
        })
    }

    /// The pause and the kill-all, judged where the start's slot is already in place (the registry runs a fact after the reservation), so a start that
    /// passed its own checks before the latch is still caught. Linearized with the kill: the route bumps the epoch and latches the pause BEFORE it
    /// sweeps the registry, so a start either has a slot the sweep stops or reaches this fact after the bump and is refused (@decision 2f667dc3).
    /// The pause is the worker's manager's own scope or the global one; a worker with no manager answers to the global scope.
    fn halt_fact(&self, mode: ClaimMode, task: Option<&str>, manager: Option<&str>, admission: Admission) -> ClaimFacts {
        let pause = Arc::clone(&self.pause);
        let (task, manager) = (task.map(str::to_owned), manager.map(str::to_owned));
        Box::new(move || {
            if pause.kill_epoch() != admission.decided_at {
                return Some(ClaimRefused::killed(mode, task));
            }
            let paused = match &manager {
                Some(manager) => pause.is_paused(manager),
                None => pause.is_globally_paused(),
            };
            (paused && !admission.pause_exempt).then(|| ClaimRefused::paused(mode, task))
        })
    }

    /// A resume's only fact: a merge or gate in flight, for the task and, when `gate_session` is given, for that session (a taskless worker
    /// included). A resume is the parked row itself, so a parked worker never refuses it (service.ts:3511). `None` when there is nothing to read.
    fn merge_fact(&self, mode: ClaimMode, task: Option<&str>, gate_session: Option<&str>) -> Option<ClaimFacts> {
        if task.is_none() && gate_session.is_none() {
            return None;
        }
        let merges = Arc::clone(&self.merges);
        let (task, gate_session) = (task.map(str::to_owned), gate_session.map(str::to_owned));
        Some(Box::new(move || {
            if let Some(task) = &task {
                if let Some(refused) = judged(mode, Some(task.as_str()), merges.op_for_task(task)) {
                    return Some(refused);
                }
            }
            gate_session.and_then(|session| judged(mode, task.as_deref(), merges.op_for_session(&session)))
        }))
    }

    /// A spawn's or recycle's facts, in the reference's order: a merge in flight, then a PARKED worker other than `exclude`. The parked read goes
    /// to the store, and a store error refuses the start rather than letting it through.
    fn spawn_side_fact(&self, mode: ClaimMode, task: &str, exclude: Option<String>) -> ClaimFacts {
        let (merges, store, runtime, task) = (Arc::clone(&self.merges), self.store.clone(), self.runtime.clone(), task.to_owned());
        Box::new(move || {
            if let Some(refused) = judged(mode, Some(task.as_str()), merges.op_for_task(&task)) {
                return Some(refused);
            }
            match runtime.block_on(store.parked_session_for_task(task.clone(), exclude)) {
                Ok(Some(holder)) => Some(ClaimRefused::parked(mode, Some(task), holder)),
                Ok(None) => None,
                Err(error) => {
                    tracing::warn!("[claim] the parked worker of a task could not be read: {error}");
                    Some(ClaimRefused::facts_unavailable(mode, Some(task)))
                }
            }
        })
    }
}

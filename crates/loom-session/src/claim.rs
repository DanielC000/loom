//! The claim a session start makes on its task and on its manager's worker cap, and the refusal when it cannot have them.
//!
//! The registry evaluates a [`ClaimKey`] while it holds the sessions write lock over every slot, a start in progress included, so two starts for
//! one task or for the last free worker slot can never both pass (the reference gets that from running synchronously: service.ts:11361-11390).

/// Leading text of a resume's refusal; the REST resume and restore routes map any message starting with it to a 409 (service.ts:2822).
pub const TASK_CLAIM_RESUME_REFUSAL_PREFIX: &str = "cannot resume this worker: its task";

/// Which path is claiming; it decides the wording and which checks apply (the reference words each path's refusal differently).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaimMode {
    /// No claim: a start that is not a worker's.
    Plain,
    /// `worker_spawn`.
    Spawn,
    /// `worker_recycle`: reuses the predecessor's worktree, which `exclude` names.
    Recycle,
    /// A resume of a stopped worker that is no manager's call (boot, crash recovery, the REST routes): no cap. Its refusal is never lifted by any
    /// option (decision 936dd348, no `allowSuperseded`).
    Resume,
    /// A manager's `worker_resume` and `worker_unpark`: the cap is judged after the claim (service.ts:12788-12795) and a full cap is refused, never queued.
    WorkerResume,
    /// A parked worker's timed wake: the cap is judged BEFORE the claim (service.ts:12822-12839) and a full cap DEFERS the wake (decision e6277d9c).
    ParkWake,
}

impl ClaimMode {
    /// Every resume path words its refusals as a resume.
    pub fn is_resume(self) -> bool {
        matches!(self, ClaimMode::Resume | ClaimMode::WorkerResume | ClaimMode::ParkWake)
    }

    /// Only the park wake looks at the cap before the task's claim; every other capped path judges it last.
    pub fn cap_before_claim(self) -> bool {
        self == ClaimMode::ParkWake
    }
}

/// What a start holds while it runs and, once live, for as long as it lives: what other claims are judged against.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Held {
    pub task_id: Option<String>,
    pub manager_id: Option<String>,
    /// The start is a worker's, task and manager or not: a fresh worker has neither. The one fact a sweep can read of a slot whose row it cannot.
    pub worker: bool,
}

/// A check the registry cannot make from its own slots: a merge in flight, a parked worker. It runs on the blocking thread AFTER the start's
/// slot is in place and before anything is written, so a start that races it is already visible to other claims. A parked worker sets its
/// marker before it gives its slot back, so a slot-first order cannot miss one.
pub type ClaimFacts = Box<dyn FnOnce() -> Option<ClaimRefused> + Send>;

/// A manager's `maxConcurrentWorkers`, for a path that checks it (spawn, a manager's resume, a park wake); a plain resume does not
/// (service.ts:5279) and a recycle never does (it is a 1:1 swap, never routed through spawn's cap admit: service.ts 17826-18290). It names the manager it counts, so a cap can never be set without one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cap {
    pub manager_id: String,
    pub limit: usize,
}

pub struct ClaimKey {
    pub mode: ClaimMode,
    pub held: Held,
    /// The session the claim does not count as a holder: a resume's own row, a recycle's predecessor (service.ts:3494).
    pub exclude: Option<String>,
    pub cap: Option<Cap>,
    pub facts: Option<ClaimFacts>,
}

impl ClaimKey {
    pub fn none() -> Self {
        Self { mode: ClaimMode::Plain, held: Held::default(), exclude: None, cap: None, facts: None }
    }

    pub fn new(mode: ClaimMode, held: Held) -> Self {
        Self { mode, held, exclude: None, cap: None, facts: None }
    }

    #[must_use]
    pub fn excluding(mut self, session_id: impl Into<String>) -> Self {
        self.exclude = Some(session_id.into());
        self
    }

    #[must_use]
    pub fn with_cap(mut self, manager_id: impl Into<String>, limit: usize) -> Self {
        debug_assert!(self.mode != ClaimMode::Recycle, "a recycle is a 1:1 swap and carries no cap (service.ts 17826-18290)");
        let manager_id = manager_id.into();
        self.held.manager_id = Some(manager_id.clone());
        self.cap = Some(Cap { manager_id, limit });
        self
    }

    #[must_use]
    pub fn with_facts(mut self, facts: ClaimFacts) -> Self {
        self.facts = Some(facts);
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClaimRefusal {
    /// Another worker of the task is alive (verified liveness, never a database flag: decision 936dd348).
    LiveWorker,
    /// A spawn, recycle or resume of the task has not finished (service.ts:3528, 11361, 17891).
    SpawnInFlight,
    MergeInFlight {
        op: String,
    },
    /// A parked worker still owns the task; spawn-side only (service.ts:3511, decision e6277d9c).
    Parked,
    /// The manager's worker cap is full (live plus in-flight).
    CapFull {
        cap: usize,
    },
    /// A fact the claim needs could not be read (the parked-worker read of a spawn or recycle, or the merge tracker of any path), so the claim
    /// cannot be judged and the start fails closed (the reference's reads throw out of the start). Its text is never a resume refusal, so a REST
    /// resume route answers it as a server error and a boot pass counts it a failure; it is `transient`, so a park wake defers on it. A spawn
    /// or recycle tool must answer it as a tool error, never as a cap-queue rejection (P8-7 owes that wiring).
    FactsUnavailable,
    /// The human pause is on for the worker's manager and the start is not the human's own.
    Paused,
    /// A kill-all fired after the start decided to go ahead: the emergency stop covers everything that was in flight when it fired.
    Killed,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{}", self.message())]
pub struct ClaimRefused {
    pub kind: ClaimRefusal,
    pub mode: ClaimMode,
    /// The session holding the task, for the kinds that have one.
    pub holder: Option<String>,
    pub task_id: Option<String>,
    /// The claim clears on its own (a spawn or merge in flight); a durable holder never does. A parked worker's timed wake defers on this and
    /// drops otherwise (service.ts:12843, decision e6277d9c), so it is typed, never read off the message text.
    pub transient: bool,
}

impl ClaimRefused {
    pub fn live_worker(mode: ClaimMode, task_id: Option<String>, holder: String) -> Self {
        Self { kind: ClaimRefusal::LiveWorker, mode, holder: Some(holder), task_id, transient: false }
    }

    pub fn spawn_in_flight(mode: ClaimMode, task_id: Option<String>) -> Self {
        Self { kind: ClaimRefusal::SpawnInFlight, mode, holder: None, task_id, transient: true }
    }

    pub fn merge_in_flight(mode: ClaimMode, task_id: Option<String>, op: String) -> Self {
        Self { kind: ClaimRefusal::MergeInFlight { op }, mode, holder: None, task_id, transient: true }
    }

    pub fn parked(mode: ClaimMode, task_id: Option<String>, holder: String) -> Self {
        Self { kind: ClaimRefusal::Parked, mode, holder: Some(holder), task_id, transient: false }
    }

    pub fn cap_full(mode: ClaimMode, cap: usize) -> Self {
        Self { kind: ClaimRefusal::CapFull { cap }, mode, holder: None, task_id: None, transient: mode == ClaimMode::ParkWake }
    }

    pub fn facts_unavailable(mode: ClaimMode, task_id: Option<String>) -> Self {
        Self { kind: ClaimRefusal::FactsUnavailable, mode, holder: None, task_id, transient: true }
    }

    /// Clears once the human lifts the pause, so a park wake defers on it.
    pub fn paused(mode: ClaimMode, task_id: Option<String>) -> Self {
        Self { kind: ClaimRefusal::Paused, mode, holder: None, task_id, transient: true }
    }

    /// A later start of the same worker is a new decision, so a park wake defers on it too.
    pub fn killed(mode: ClaimMode, task_id: Option<String>) -> Self {
        Self { kind: ClaimRefusal::Killed, mode, holder: None, task_id, transient: true }
    }

    /// Whether the start was held back by the emergency controls rather than by a fact of its task: a boot pass skips it, never counts a crash.
    pub fn is_halt(&self) -> bool {
        matches!(self.kind, ClaimRefusal::Paused | ClaimRefusal::Killed)
    }

    /// Whether a kill-all fired after the start decided: the worker it would have started is one the kill stops, so it is retired (@decision 2f667dc3).
    pub fn is_killed(&self) -> bool {
        self.kind == ClaimRefusal::Killed
    }

    /// The whole message the reference throws for this path.
    pub fn message(&self) -> String {
        let task = self.task_id.as_deref().unwrap_or("");
        let resume = self.mode.is_resume();
        let again = if resume { "resume" } else { "re-spawn" };
        let tail = match &self.kind {
            ClaimRefusal::Paused => return "the start was refused: orchestration is paused".to_owned(),
            ClaimRefusal::Killed => return "the start was refused: kill-all stopped orchestration while it was starting".to_owned(),
            ClaimRefusal::FactsUnavailable => {
                return "the task's claim could not be checked because its state could not be read; retry".to_owned()
            }
            ClaimRefusal::CapFull { cap } => {
                return match self.mode {
                    ClaimMode::WorkerResume => {
                        format!("worker concurrency cap reached ({cap}); retry when a slot frees (a resume is not queued)")
                    }
                    ClaimMode::ParkWake => "park wake deferred: worker cap full".to_owned(),
                    _ => format!("concurrency cap reached ({cap})"),
                }
            }
            ClaimRefusal::SpawnInFlight => match self.mode {
                ClaimMode::Spawn => {
                    return format!(
                        "worker_spawn taskId '{task}' already has a spawn or recycle in flight; wait for it to finish before re-spawning"
                    )
                }
                ClaimMode::Recycle => {
                    return format!("worker_recycle: taskId '{task}' already has a spawn or recycle in flight; retry once it settles")
                }
                ClaimMode::Resume | ClaimMode::WorkerResume | ClaimMode::ParkWake | ClaimMode::Plain => {
                    "has a spawn or recycle in flight; resume after it settles".to_owned()
                }
            },
            ClaimRefusal::LiveWorker => format!(
                "already has a live worker ({}); stop or recycle it before {}",
                self.holder.as_deref().unwrap_or(""),
                if resume { "resuming" } else { "re-spawning" }
            ),
            ClaimRefusal::MergeInFlight { .. } if self.mode == ClaimMode::WorkerResume => {
                return "a merge or gate for that worker's task is in flight; retry after it settles".to_owned()
            }
            ClaimRefusal::MergeInFlight { op } => format!("has a merge for this task in flight [op {op}]; {again} after it settles"),
            ClaimRefusal::Parked => {
                format!("has a PARKED worker ({}); worker_unpark or worker_stop it first", self.holder.as_deref().unwrap_or(""))
            }
        };
        match self.mode {
            ClaimMode::Resume | ClaimMode::ParkWake => format!("{TASK_CLAIM_RESUME_REFUSAL_PREFIX} {tail}"),
            ClaimMode::WorkerResume => format!("that worker's task {tail}"),
            ClaimMode::Spawn => format!("worker_spawn taskId '{task}' {tail}"),
            ClaimMode::Recycle => format!("worker_recycle: taskId '{task}' {tail}"),
            ClaimMode::Plain => tail,
        }
    }
}

/// TS `isResumeRefusal` (gateway/server.ts:527): a resume's own "cannot be resumed" refusals, a 409 on every route that resumes.
pub fn is_resume_refusal(message: &str) -> bool {
    message == "session has no engine id to resume"
        || message.starts_with("session is no longer resumable")
        || message.starts_with(TASK_CLAIM_RESUME_REFUSAL_PREFIX)
}

/// A boot or crash-recovery resume that failed with a task-claim refusal is not a crash: it is skipped, never counted as a failure
/// (service.ts:9291-9296, 9907-9913, decision 936dd348).
pub fn is_task_claim_skip(role_is_worker: bool, reason: &str) -> bool {
    role_is_worker && reason.starts_with(TASK_CLAIM_RESUME_REFUSAL_PREFIX)
}

/// The first eight characters of an id, as the boot log lines print it.
pub fn short(session_id: &str) -> &str {
    session_id.get(..8).unwrap_or(session_id)
}

/// The boot pass's log line for a skip (service.ts:9296).
pub fn boot_skip_line(session_id: &str, reason: &str) -> String {
    format!("[restart] resumeFleetOnBoot: worker {} NOT resumed (not a failure) — {reason}", short(session_id))
}

/// The crash-recovery watcher's log line for a skip (service.ts:9912).
pub fn crash_recovery_skip_line(session_id: &str, reason: &str) -> String {
    format!("[crash-recovery] worker {} NOT resumed (not a failure) — {reason}", short(session_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task() -> Option<String> {
        Some("t1".to_owned())
    }

    /// The assertion text of judge scenarios seq-finding-resume-ignores-the-task-holder (seq-sessions.mjs:239) and
    /// db-recycling-a-worker-moves-its-scheduled-wakes-to-the-successor (b1-db-r2-sessions.mjs:110): both `startsWith` this string.
    #[test]
    fn a_resume_refused_for_a_live_holder_says_what_both_judge_scenarios_assert() {
        let refused = ClaimRefused::live_worker(ClaimMode::Resume, task(), "w2".to_owned());
        assert_eq!(
            refused.message(),
            "cannot resume this worker: its task already has a live worker (w2); stop or recycle it before resuming"
        );
        assert!(is_resume_refusal(&refused.message()), "the REST routes answer it 409");
        assert!(!refused.transient, "another live worker is durable");
    }

    #[test]
    fn every_refusal_carries_the_reference_wording_for_its_path() {
        let cases = [
            (
                ClaimRefused::live_worker(ClaimMode::Spawn, task(), "w2".into()),
                "worker_spawn taskId 't1' already has a live worker (w2); stop or recycle it before re-spawning",
            ),
            (
                ClaimRefused::live_worker(ClaimMode::Recycle, task(), "w2".into()),
                "worker_recycle: taskId 't1' already has a live worker (w2); stop or recycle it before re-spawning",
            ),
            (
                ClaimRefused::spawn_in_flight(ClaimMode::Spawn, task()),
                "worker_spawn taskId 't1' already has a spawn or recycle in flight; wait for it to finish before re-spawning",
            ),
            (
                ClaimRefused::spawn_in_flight(ClaimMode::Recycle, task()),
                "worker_recycle: taskId 't1' already has a spawn or recycle in flight; retry once it settles",
            ),
            (
                ClaimRefused::spawn_in_flight(ClaimMode::Resume, task()),
                "cannot resume this worker: its task has a spawn or recycle in flight; resume after it settles",
            ),
            (
                ClaimRefused::merge_in_flight(ClaimMode::Resume, task(), "op9".into()),
                "cannot resume this worker: its task has a merge for this task in flight [op op9]; resume after it settles",
            ),
            (
                ClaimRefused::merge_in_flight(ClaimMode::WorkerResume, task(), "op9".into()),
                "a merge or gate for that worker's task is in flight; retry after it settles",
            ),
            (
                ClaimRefused::merge_in_flight(ClaimMode::Spawn, task(), "op9".into()),
                "worker_spawn taskId 't1' has a merge for this task in flight [op op9]; re-spawn after it settles",
            ),
            (
                ClaimRefused::parked(ClaimMode::Spawn, task(), "w3".into()),
                "worker_spawn taskId 't1' has a PARKED worker (w3); worker_unpark or worker_stop it first",
            ),
            (ClaimRefused::cap_full(ClaimMode::Spawn, 3), "concurrency cap reached (3)"),
            (
                ClaimRefused::cap_full(ClaimMode::WorkerResume, 3),
                "worker concurrency cap reached (3); retry when a slot frees (a resume is not queued)",
            ),
            (ClaimRefused::cap_full(ClaimMode::ParkWake, 3), "park wake deferred: worker cap full"),
            (
                ClaimRefused::live_worker(ClaimMode::WorkerResume, task(), "w2".into()),
                "that worker's task already has a live worker (w2); stop or recycle it before resuming",
            ),
            (
                ClaimRefused::spawn_in_flight(ClaimMode::ParkWake, task()),
                "cannot resume this worker: its task has a spawn or recycle in flight; resume after it settles",
            ),
        ];
        for (refused, text) in cases {
            assert_eq!(refused.message(), text);
        }
    }

    #[cfg(debug_assertions)]
    #[test]
    #[should_panic(expected = "carries no cap")]
    fn a_recycle_claim_cannot_carry_a_cap() {
        let _ = ClaimKey::new(ClaimMode::Recycle, Held::default()).with_cap("m", 1);
    }

    #[test]
    fn only_a_claim_that_clears_on_its_own_is_transient() {
        assert!(ClaimRefused::spawn_in_flight(ClaimMode::Resume, task()).transient);
        assert!(ClaimRefused::merge_in_flight(ClaimMode::Resume, task(), "o".into()).transient);
        assert!(!ClaimRefused::live_worker(ClaimMode::Resume, task(), "w".into()).transient);
        assert!(!ClaimRefused::parked(ClaimMode::Spawn, task(), "w".into()).transient);
        assert!(!ClaimRefused::cap_full(ClaimMode::Spawn, 1).transient);
        assert!(!ClaimRefused::cap_full(ClaimMode::WorkerResume, 1).transient, "a manager's resume is refused, not deferred");
        assert!(ClaimRefused::cap_full(ClaimMode::ParkWake, 1).transient, "a full cap defers a park wake (e6277d9c)");
    }

    #[test]
    fn an_unreadable_fact_refuses_the_start_without_passing_for_a_resume_refusal_or_a_skip() {
        for mode in [ClaimMode::Spawn, ClaimMode::Recycle, ClaimMode::Resume, ClaimMode::WorkerResume, ClaimMode::ParkWake] {
            let refused = ClaimRefused::facts_unavailable(mode, task());
            assert!(refused.transient, "{mode:?}: a later read can succeed");
            assert!(!is_resume_refusal(&refused.message()), "{mode:?}: a route answers it as a server error, never a 409");
            assert!(!is_task_claim_skip(true, &refused.message()), "{mode:?}: a boot pass counts it a failure");
        }
    }

    #[test]
    fn the_409_mapping_and_the_boot_skip_read_the_prefix_and_nothing_looser() {
        assert!(is_resume_refusal("session has no engine id to resume"));
        assert!(is_resume_refusal("session is no longer resumable: x"));
        assert!(is_resume_refusal("cannot resume this worker: its task has a merge"));
        assert!(!is_resume_refusal("cannot resume this worker"), "the prefix is 'its task'");
        assert!(!is_resume_refusal("not: cannot resume this worker: its task"), "a prefix, not a substring");
        assert!(is_task_claim_skip(true, "cannot resume this worker: its task already has a live worker (w)"));
        assert!(!is_task_claim_skip(false, "cannot resume this worker: its task already has a live worker (w)"), "workers only");
        assert!(!is_task_claim_skip(true, "session has no engine id to resume"), "an ordinary refusal is a failure");
    }

    #[test]
    fn a_start_held_by_the_pause_or_a_kill_all_is_a_halt_that_no_text_check_reads_as_a_task_claim() {
        for mode in [ClaimMode::Spawn, ClaimMode::Recycle, ClaimMode::Resume, ClaimMode::WorkerResume, ClaimMode::ParkWake] {
            for refused in [ClaimRefused::paused(mode, task()), ClaimRefused::killed(mode, task())] {
                assert!(refused.is_halt() && refused.transient, "{mode:?}: a later decision can succeed, so a park wake defers");
                assert!(!is_resume_refusal(&refused.message()), "{mode:?}: it is not one of the reference's task-claim refusals");
                assert!(!is_task_claim_skip(true, &refused.message()), "{mode:?}: the boot pass classifies it by kind, never by text");
            }
        }
        assert_eq!(ClaimRefused::paused(ClaimMode::Resume, task()).message(), "the start was refused: orchestration is paused");
        assert_eq!(
            ClaimRefused::killed(ClaimMode::Resume, task()).message(),
            "the start was refused: kill-all stopped orchestration while it was starting"
        );
        assert!(!ClaimRefused::cap_full(ClaimMode::Resume, 1).is_halt());
        assert!(!ClaimRefused::facts_unavailable(ClaimMode::Resume, task()).is_halt());
    }

    #[test]
    fn the_skip_log_lines_name_eight_characters_of_the_session() {
        let reason = "cannot resume this worker: its task already has a live worker (w2); stop or recycle it before resuming";
        assert_eq!(
            boot_skip_line("0123456789abcdef", reason),
            format!("[restart] resumeFleetOnBoot: worker 01234567 NOT resumed (not a failure) — {reason}")
        );
        assert_eq!(crash_recovery_skip_line("abc", "r"), "[crash-recovery] worker abc NOT resumed (not a failure) — r");
    }
}

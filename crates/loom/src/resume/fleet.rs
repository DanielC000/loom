//! The core of the boot fleet resume (TS `SessionService.resumeFleetOnBoot`, service.ts:8982): each entry of a caller-supplied list is resumed through
//! the same `ResumeService::resume` the REST routes use, so a boot resume is a `start_with` start under the resume claim and never an `adopt`.
//! What this does not carry: the restart intent that supplies the list (P8-11), the per-role continuation nudges and the parked-usage hold (card
//! 8d661ee4). See `docs/decisions/0a9c4778-boot-fleet-resume-core.md`.

use std::time::Duration;

use loom_contract::enums::SessionRole;
use loom_gateway::ControlFuture;
use loom_session::{boot_skip_line, crash_recovery_skip_line, is_task_claim_skip, short};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::{ResumeError, ResumeOpts, ResumeService, RESUME_TASK_FAILED};
use crate::wake::KillEpoch;

/// One session the fleet resume should bring back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FleetEntry {
    pub session_id: String,
    pub role: Option<SessionRole>,
}

/// How hard a resume is retried when its refusal is transient (the id's previous run is still writing its exit row).
#[derive(Debug, Clone, Copy)]
pub struct RetryPolicy {
    /// Tries per entry, the first included.
    pub attempts: u32,
    /// The wall clock for all of one entry's waiting. A wait never starts after it, and one in progress ends at it.
    pub deadline: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self { attempts: 5, deadline: Duration::from_secs(30) }
    }
}

/// What the pass needs of the resume it drives.
pub trait FleetResumer: Send + Sync {
    /// Resumes a session that the pass decided to start at `decided_at` (the kill epoch the pass read before any check of its own): its claim is refused if a
    /// kill-all has fired since. There is no epoch-less resume, and no default: a start that carried no epoch would decide at its claim and no kill would refuse it.
    fn resume_decided(&self, session_id: &str, decided_at: KillEpoch) -> ControlFuture<Result<(), ResumeError>>;
    /// The kill epoch a pass reads when it begins. No default, for the same reason.
    fn kill_epoch(&self) -> KillEpoch;
    /// Returns when the registry holds nothing under the id any more: the event a transient refusal waits for.
    fn wait_released(&self, session_id: &str) -> ControlFuture<()>;
    /// Asked before every attempt, a retry included: `Some(reason)` ends the entry as a failure and nothing is resumed. By default nothing bars.
    fn bar(&self, _session_id: &str) -> ControlFuture<Option<String>> {
        Box::pin(async { None })
    }
}

impl FleetResumer for ResumeService {
    fn resume_decided(&self, session_id: &str, decided_at: KillEpoch) -> ControlFuture<Result<(), ResumeError>> {
        let (service, id) = (self.clone(), session_id.to_owned());
        Box::pin(async move { service.resume(&id, ResumeOpts { decided_at: Some(decided_at), ..ResumeOpts::default() }).await.map(|_| ()) })
    }

    fn kill_epoch(&self) -> KillEpoch {
        ResumeService::kill_epoch(self)
    }

    fn wait_released(&self, session_id: &str) -> ControlFuture<()> {
        let (service, id) = (self.clone(), session_id.to_owned());
        Box::pin(async move { service.inner.start.registry().wait_released(&id).await })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skipped {
    pub session_id: String,
    pub reason: String,
}

/// The outcome of one pass. An entry is in exactly one list.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct FleetReport {
    pub resumed: Vec<String>,
    /// Entries whose resume failed. Only these feed a "could not resume" page.
    pub failed: Vec<Skipped>,
    /// Workers refused by the task claim: housekeeping, never a failure (decision 936dd348).
    pub task_claim_skipped: Vec<Skipped>,
    /// Rows this daemon cannot resume at all (codex): refused by name, never a silent failure. A caller that counts failures counts these too.
    pub refused: Vec<Skipped>,
    /// Entries the pass stopped before finishing, because the daemon is stopping.
    pub interrupted: Vec<String>,
}

/// Which boot path drives the pass; only its log lines differ.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pass {
    /// The restart-intent fleet resume (TS `resumeFleetOnBoot`).
    Restart,
    /// The crash recovery (TS `recoverCrashOrphanedWorkers`).
    CrashRecovery,
}

impl Pass {
    fn skip_line(self, id: &str, reason: &str) -> String {
        match self {
            Pass::Restart => boot_skip_line(id, reason),
            Pass::CrashRecovery => crash_recovery_skip_line(id, reason),
        }
    }

    fn failed_line(self, id: &str, reason: &str) -> String {
        match self {
            Pass::Restart => format!("[restart] resumeFleetOnBoot: session {id} could not be resumed — {reason}"),
            Pass::CrashRecovery => format!("[crash-recovery] resume({}) failed: {reason}", short(id)),
        }
    }

    fn refused_line(self, id: &str, reason: &str) -> String {
        let tag = match self {
            Pass::Restart => "[restart] resumeFleetOnBoot",
            Pass::CrashRecovery => "[crash-recovery]",
        };
        format!("{tag} session {} REFUSED, not resumable on this daemon (its stamp is untouched) — {reason}", short(id))
    }
}

enum Outcome {
    Resumed,
    Skipped(String),
    Failed(String),
    Refused(String),
    Interrupted,
}

/// Resumes `entries` one after another. A transient refusal is retried up to `policy`, each retry after the id was released; `cancel` ends the
/// pass between attempts and during a wait. An attempt in progress is never cut short: it holds the resume gate and may be mid-spawn.
pub async fn resume_fleet<R: FleetResumer>(
    resumer: &R,
    entries: &[FleetEntry],
    policy: RetryPolicy,
    cancel: &CancellationToken,
) -> FleetReport {
    resume_fleet_as(Pass::Restart, resumer, entries, policy, cancel).await
}

/// `resume_fleet` for a named boot path; the pass decides at the kill epoch it reads here.
pub async fn resume_fleet_as<R: FleetResumer>(
    pass: Pass,
    resumer: &R,
    entries: &[FleetEntry],
    policy: RetryPolicy,
    cancel: &CancellationToken,
) -> FleetReport {
    resume_fleet_decided(pass, resumer, entries, policy, cancel, resumer.kill_epoch()).await
}

/// [`resume_fleet_as`] for a caller that decided earlier, at `decided_at`: every attempt of every entry, a retry included, is refused at its claim if
/// a kill-all has fired since.
pub async fn resume_fleet_decided<R: FleetResumer>(
    pass: Pass,
    resumer: &R,
    entries: &[FleetEntry],
    policy: RetryPolicy,
    cancel: &CancellationToken,
    decided_at: KillEpoch,
) -> FleetReport {
    let mut report = FleetReport::default();
    for (at, entry) in entries.iter().enumerate() {
        if cancel.is_cancelled() {
            report.interrupted.extend(entries[at..].iter().map(|rest| rest.session_id.clone()));
            break;
        }
        let id = entry.session_id.clone();
        match resume_one(resumer, entry, policy, cancel, decided_at).await {
            Outcome::Resumed => report.resumed.push(id),
            Outcome::Skipped(reason) => {
                tracing::info!("{}", pass.skip_line(&id, &reason));
                report.task_claim_skipped.push(Skipped { session_id: id, reason });
            }
            Outcome::Failed(reason) => {
                tracing::warn!("{}", pass.failed_line(&id, &reason));
                report.failed.push(Skipped { session_id: id, reason });
            }
            Outcome::Refused(reason) => {
                tracing::warn!("{}", pass.refused_line(&id, &reason));
                report.refused.push(Skipped { session_id: id, reason });
            }
            Outcome::Interrupted => report.interrupted.push(id),
        }
    }
    report
}

async fn resume_one<R: FleetResumer>(
    resumer: &R,
    entry: &FleetEntry,
    policy: RetryPolicy,
    cancel: &CancellationToken,
    decided_at: KillEpoch,
) -> Outcome {
    let deadline = Instant::now() + policy.deadline;
    let mut attempt = 1;
    loop {
        if let Some(reason) = resumer.bar(&entry.session_id).await {
            return Outcome::Failed(reason);
        }
        // On a task of its own, as the REST path runs it: a panic is this entry's failure, and a pass that is dropped cannot abandon an attempt mid-start.
        let error = match tokio::spawn(resumer.resume_decided(&entry.session_id, decided_at)).await {
            Ok(Ok(())) => return Outcome::Resumed,
            Ok(Err(error)) => error,
            Err(joined) => {
                tracing::error!("[resume] the resume of {} ended abnormally: {joined}", short(&entry.session_id));
                return Outcome::Failed(RESUME_TASK_FAILED.to_owned());
            }
        };
        // A stop that arrived during the attempt closes the registry, so the attempt fails (`Closed`) for the stop's own reason: not a failure.
        if cancel.is_cancelled() {
            return Outcome::Interrupted;
        }
        let reason = error.to_string();
        if error.is_codex_refusal() {
            return Outcome::Refused(reason);
        }
        if !error.is_transient() {
            let worker = entry.role == Some(SessionRole::Worker);
            let skipped = is_task_claim_skip(worker, &reason) || (worker && error.is_halt());
            return if skipped { Outcome::Skipped(reason) } else { Outcome::Failed(reason) };
        }
        if attempt >= policy.attempts {
            return Outcome::Failed(reason);
        }
        // `biased`: a stop already requested wins over a release that is ready at once, so no attempt starts after it.
        let released = tokio::select! {
            biased;
            () = cancel.cancelled() => return Outcome::Interrupted,
            released = tokio::time::timeout_at(deadline, resumer.wait_released(&entry.session_id)) => released,
        };
        if released.is_err() {
            return Outcome::Failed(reason);
        }
        attempt += 1;
    }
}

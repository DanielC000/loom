//! The boot crash recovery: resume each crash-orphaned manager before its workers, and say what happened. TS: `SessionService.recoverCrashOrphanedWorkers`
//! (sessions/service.ts:9733). Every resume goes through `resume_fleet_as`, so it is a `start_with` start under the resume claim and never an adopt.
//! A nudge goes through `nudge::Nudges` (card 8d661ee4). What is not here: the kickoff escalations and the worktree-integrity check (card ee039ba2), the
//! wake-impact test (card 0753e355); the NUL scan that fills `Plan::nul` (card 2fe0d8a9). The retired and consolidated sets come from `late` (card e004f55a).
//! @decision 9fc41af5 — this runs only on a boot that captured no restart intent; the caller decides, never this module.
//! @decision sha:b9c5512a — a manager is resumed before its workers, a parked session gets no nudge, a manager gets its summary even when every
//! worker failed.
//! See `docs/decisions/579bb935-crash-recovery-executor.md`.

use std::collections::{HashMap, HashSet};

use loom_contract::enums::SessionRole;
use loom_gateway::ControlFuture;
use loom_session::short;
use loom_store::{millis_from_iso, EventInput, Store};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::nudge_text::{manager_summary, worker_blocked_nudge, worker_continue_nudge, Boot, Tally, WorktreeCheck};
use super::nul_scan::{nul_filled_notice_line, NulScan};
use super::recheck::worker_bar;
use super::{CrashOrphanedWorker, ReportedState};
use crate::nudge::{Nudge, NudgeKind, Nudges};
use crate::resume::{resume_fleet_decided, safe_failure_reason, FleetEntry, FleetResumer, Pass, ResumeError, RetryPolicy};
use crate::wake::KillEpoch;

/// What the recovery reads of a session row.
#[derive(Debug, Clone, Default)]
pub struct SessionFacts {
    pub task_id: Option<String>,
    pub rate_limited_until: Option<String>,
    pub role: Option<String>,
}

impl SessionFacts {
    /// TS `isParked`: a usage hold that has not yet run out. An unreadable time is not a hold, as `NaN > now` is false in the reference.
    fn parked_at(&self, now_ms: i64) -> bool {
        self.rate_limited_until.as_deref().and_then(millis_from_iso).is_some_and(|until| until > now_ms)
    }
}

/// The two store touches the recovery makes. A read that fails reads as an empty row (the reference's `getSession` does not throw).
pub trait RecoveryStore: Send + Sync {
    fn facts(&self, session_id: &str) -> ControlFuture<SessionFacts>;
    fn append(&self, event: EventInput) -> ControlFuture<Result<(), String>>;
    /// Why `worker_id` must not be resumed now, read fresh before each attempt (see `recheck`). A read that fails bars it: nothing is resumed unchecked.
    fn worker_bar(&self, worker_id: &str, manager_id: &str) -> ControlFuture<Option<String>>;
}

impl RecoveryStore for Store {
    fn facts(&self, session_id: &str) -> ControlFuture<SessionFacts> {
        let (store, id) = (self.clone(), session_id.to_owned());
        Box::pin(async move {
            match store.session_get(id.clone()).await {
                Ok(Some(row)) => SessionFacts { task_id: row.task_id, rate_limited_until: row.rate_limited_until, role: row.role },
                Ok(None) => SessionFacts::default(),
                Err(error) => {
                    tracing::warn!("[crash-recovery] reading session {} failed: {error}", short(&id));
                    SessionFacts::default()
                }
            }
        })
    }

    fn append(&self, event: EventInput) -> ControlFuture<Result<(), String>> {
        let store = self.clone();
        Box::pin(async move { store.event_append(event).await.map(|_| ()).map_err(|error| error.to_string()) })
    }

    fn worker_bar(&self, worker_id: &str, manager_id: &str) -> ControlFuture<Option<String>> {
        let (store, worker, manager) = (self.clone(), worker_id.to_owned(), manager_id.to_owned());
        Box::pin(async move {
            match worker_bar(&store, &worker, &manager).await {
                Ok(bar) => bar.map(str::to_owned),
                Err(error) => {
                    tracing::warn!("[crash-recovery] re-checking {} failed: {error}", short(&worker));
                    Some("it could not be re-checked before the resume".to_owned())
                }
            }
        })
    }
}

/// A worker's resumer: the pass's own, asked `worker_bar` before every attempt, the first and each retry.
struct Guarded<'a, R, S> {
    resumer: &'a R,
    store: &'a S,
    manager_id: &'a str,
}

impl<R: FleetResumer, S: RecoveryStore> FleetResumer for Guarded<'_, R, S> {
    fn resume_decided(&self, session_id: &str, decided_at: KillEpoch) -> ControlFuture<Result<(), ResumeError>> {
        self.resumer.resume_decided(session_id, decided_at)
    }

    fn kill_epoch(&self) -> KillEpoch {
        self.resumer.kill_epoch()
    }

    fn wait_released(&self, session_id: &str) -> ControlFuture<()> {
        self.resumer.wait_released(session_id)
    }

    fn bar(&self, session_id: &str) -> ControlFuture<Option<String>> {
        self.store.worker_bar(session_id, self.manager_id)
    }
}

/// A nudge the recovery decided on, to a session whose role it already knows. The summary goes to every manager the pass resumed (the upper bound of
/// what `isNoOpManagerWake` will let through, card 0753e355).
fn nudge(session_id: &str, role: &str, text: String, task_id: Option<String>) -> Nudge {
    Nudge { session_id: session_id.to_owned(), role: Some(role.to_owned()), text, task_id, kind: NudgeKind::Warning }
}

/// Everything one recovery pass reads.
pub struct Plan<'a> {
    pub workers: &'a [CrashOrphanedWorker],
    /// Managers with no candidate worker (TS `soloManagerIds`).
    pub solo_managers: &'a [String],
    pub retired: &'a HashSet<String>,
    pub consolidated: &'a HashSet<String>,
    pub nul: &'a HashMap<String, NulScan>,
    pub busy_at_crash: &'a HashMap<String, bool>,
    pub boot: &'a Boot,
    /// The instant a usage hold is judged against, read once for the pass.
    pub now_ms: i64,
    /// The kill epoch the pass read when it began; every resume of the pass is refused at its claim if a kill-all has fired since.
    pub decided_at: KillEpoch,
    pub policy: RetryPolicy,
}

/// TS's return struct, plus the codex rows refused by name and what a stop left unattempted.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Recovered {
    pub resumed: Vec<String>,
    pub skipped_parked: Vec<String>,
    pub failed: Vec<String>,
    pub managers_failed: Vec<String>,
    pub retired_skipped: Vec<String>,
    pub consolidated_skipped: Vec<String>,
    /// Rows this daemon cannot resume (codex). Also counted in `failed` / `managers_failed`, as the reference counts any resume it could not do.
    pub refused: Vec<String>,
    /// Sessions the pass never finished because the daemon is stopping. They are not failures.
    pub interrupted: Vec<String>,
}

enum Attempt {
    Resumed,
    /// A task-claim refusal (decision 936dd348): not a crash, counted nowhere.
    ClaimSkip,
    Failed {
        reason: String,
        refused: bool,
    },
    Interrupted,
}

async fn attempt<R: FleetResumer>(
    resumer: &R,
    id: &str,
    role: Option<SessionRole>,
    plan: &Plan<'_>,
    cancel: &CancellationToken,
) -> Attempt {
    let entry = FleetEntry { session_id: id.to_owned(), role };
    let report = resume_fleet_decided(Pass::CrashRecovery, resumer, &[entry], plan.policy, cancel, plan.decided_at).await;
    if !report.interrupted.is_empty() {
        return Attempt::Interrupted;
    }
    if !report.task_claim_skipped.is_empty() {
        return Attempt::ClaimSkip;
    }
    if let Some(refused) = report.refused.into_iter().next() {
        return Attempt::Failed { reason: refused.reason, refused: true };
    }
    match report.failed.into_iter().next() {
        Some(failed) => Attempt::Failed { reason: failed.reason, refused: false },
        None => Attempt::Resumed,
    }
}

struct Group<'a> {
    manager_id: &'a str,
    workers: Vec<&'a CrashOrphanedWorker>,
}

struct FailedWorker {
    id: String,
    task_id: Option<String>,
    reported_state: Option<ReportedState>,
    awaiting_review: bool,
    reason: String,
}

pub(super) fn state_json(state: Option<ReportedState>) -> Value {
    match state {
        Some(ReportedState::Done) => json!("done"),
        Some(ReportedState::Blocked) => json!("blocked"),
        None => Value::Null,
    }
}

async fn append_guarded<S: RecoveryStore>(store: &S, event: EventInput) {
    let (kind, manager) = (event.kind.clone(), event.manager_session_id.clone());
    if let Err(error) = store.append(event).await {
        tracing::warn!("[crash-recovery] appendEvent({kind}) failed for {}: {error}", short(&manager));
    }
}

fn event(manager: &str, kind: &str, worker: Option<&str>, task_id: Option<String>, detail: Value) -> EventInput {
    EventInput {
        manager_session_id: manager.to_owned(),
        kind: kind.to_owned(),
        detail,
        worker_session_id: worker.map(str::to_owned),
        task_id,
    }
}

/// One `crash_recovery_nul_filled` per flagged worker, over ALL candidates and before any filtering or resume, so the damage is named even when the
/// nudge is withheld (card 5643ce01). Never on a clean stop: it loses no delayed writes.
async fn file_nul_findings<S: RecoveryStore>(store: &S, plan: &Plan<'_>) {
    if plan.boot.clean_stop {
        return;
    }
    for candidate in plan.workers {
        let Some(scan) = plan.nul.get(&candidate.worker_session_id).filter(|scan| scan.count > 0) else { continue };
        let task_id = store.facts(&candidate.worker_session_id).await.task_id;
        let detail = json!({
            "count": scan.count, "trackedCount": scan.tracked_count, "untrackedCount": scan.untracked_count,
            "paths": scan.paths, "untrackedPaths": scan.untracked_paths,
        });
        let nul = event(&candidate.manager_session_id, "crash_recovery_nul_filled", Some(&candidate.worker_session_id), task_id, detail);
        append_guarded(store, nul).await;
    }
}

/// The managers to resume, each with the candidate workers it owns, in the order TS visits them. A retired manager (decision 08c81809) is never
/// resumed and a consolidated one (decision 4775165f) is not attempted: its workers are real, so they count as failed.
fn group<'a>(plan: &'a Plan<'_>, out: &mut Recovered) -> Vec<Group<'a>> {
    let mut groups: Vec<Group<'a>> = Vec::new();
    for worker in plan.workers {
        let manager = worker.manager_session_id.as_str();
        if plan.retired.contains(manager) {
            out.retired_skipped.push(manager.to_owned());
            continue;
        }
        if plan.consolidated.contains(manager) {
            if !out.consolidated_skipped.iter().any(|id| id == manager) {
                out.consolidated_skipped.push(manager.to_owned());
            }
            out.failed.push(worker.worker_session_id.clone());
            continue;
        }
        match groups.iter_mut().find(|g| g.manager_id == manager) {
            Some(existing) => existing.workers.push(worker),
            None => groups.push(Group { manager_id: manager, workers: vec![worker] }),
        }
    }
    for solo in plan.solo_managers {
        if plan.retired.contains(solo) {
            if !out.retired_skipped.contains(solo) {
                out.retired_skipped.push(solo.clone());
            }
            continue;
        }
        if plan.consolidated.contains(solo) {
            if !out.consolidated_skipped.contains(solo) {
                out.consolidated_skipped.push(solo.clone());
            }
            continue;
        }
        if !groups.iter().any(|g| g.manager_id == solo) {
            groups.push(Group { manager_id: solo, workers: Vec::new() });
        }
    }
    groups
}

/// Runs the recovery. `cancel` ends it between attempts; whatever it had not finished is in `interrupted`, never in `failed`.
pub async fn recover_crash_orphaned<R, S, N>(resumer: &R, store: &S, sink: &N, plan: &Plan<'_>, cancel: &CancellationToken) -> Recovered
where
    R: FleetResumer,
    S: RecoveryStore,
    N: Nudges,
{
    let mut out = Recovered::default();
    file_nul_findings(store, plan).await;
    let groups = group(plan, &mut out);
    for (at, group) in groups.iter().enumerate() {
        if cancel.is_cancelled() {
            interrupt_from(&groups[at..], &mut out);
            return out;
        }
        if recover_group(resumer, store, sink, plan, cancel, group, &mut out).await.is_err() {
            interrupt_from(&groups[at + 1..], &mut out);
            return out;
        }
    }
    out
}

fn interrupt_from(groups: &[Group<'_>], out: &mut Recovered) {
    for group in groups {
        out.interrupted.push(group.manager_id.to_owned());
        out.interrupted.extend(group.workers.iter().map(|w| w.worker_session_id.clone()));
    }
}

/// `Err(())` means the stop ended the group: what it left is already in `out.interrupted`.
async fn recover_group<R, S, N>(
    resumer: &R,
    store: &S,
    sink: &N,
    plan: &Plan<'_>,
    cancel: &CancellationToken,
    group: &Group<'_>,
    out: &mut Recovered,
) -> Result<(), ()>
where
    R: FleetResumer,
    S: RecoveryStore,
    N: Nudges,
{
    let manager_id = group.manager_id;
    let manager = store.facts(manager_id).await; // read BEFORE the resume: a resume never touches the park fields
    let manager_parked = manager.parked_at(plan.now_ms);
    match attempt(resumer, manager_id, None, plan, cancel).await {
        Attempt::Interrupted => {
            interrupt_from(std::slice::from_ref(group), out);
            return Err(());
        }
        Attempt::Failed { reason, refused } => {
            out.managers_failed.push(manager_id.to_owned());
            if refused {
                out.refused.push(manager_id.to_owned());
            }
            out.failed.extend(group.workers.iter().map(|w| w.worker_session_id.clone()));
            file_manager_failure(store, group, &reason).await;
            return Ok(());
        }
        // A claim skip is a worker rule and a manager is never given the worker role, so that arm is unreachable here; it is counted as a resume.
        Attempt::Resumed | Attempt::ClaimSkip => {}
    }
    let mut tally = Tally {
        workers: group.workers.len(),
        recovered: 0,
        worktree: WorktreeCheck::Unchecked,
        nul_flagged: Vec::new(),
        awaiting_done: 0,
        awaiting_blocked: 0,
        failed: 0,
    };
    let mut failed_detail: Vec<FailedWorker> = Vec::new();
    for (position, worker) in group.workers.iter().enumerate() {
        let id = worker.worker_session_id.as_str();
        let facts = store.facts(id).await;
        let worker_parked = facts.parked_at(plan.now_ms);
        let guarded = Guarded { resumer, store, manager_id };
        match attempt(&guarded, id, Some(SessionRole::Worker), plan, cancel).await {
            Attempt::Interrupted => {
                out.interrupted.extend(group.workers[position..].iter().map(|w| w.worker_session_id.clone()));
                return Err(());
            }
            Attempt::ClaimSkip => continue,
            Attempt::Failed { reason, refused } => {
                out.failed.push(id.to_owned());
                if refused {
                    out.refused.push(id.to_owned());
                }
                tally.failed += 1;
                failed_detail.push(FailedWorker {
                    id: id.to_owned(),
                    task_id: facts.task_id,
                    reported_state: worker.reported_state,
                    awaiting_review: worker.awaiting_review,
                    reason: safe_failure_reason(&reason),
                });
                continue;
            }
            Attempt::Resumed => {}
        }
        out.resumed.push(id.to_owned());
        tally.recovered += 1;
        let scan = if plan.boot.clean_stop { None } else { plan.nul.get(id) };
        let line = nul_filled_notice_line(scan);
        if !line.is_empty() {
            tally.nul_flagged.push(format!("(worker {}: {line})", short(id)));
        }
        if worker_parked {
            out.skipped_parked.push(id.to_owned()); // resumed live; honour the park, no nudge
            continue;
        }
        let nul_clause = if line.is_empty() { String::new() } else { format!(" {line}.") };
        let text = if worker.awaiting_review {
            if worker.reported_state == Some(ReportedState::Blocked) {
                tally.awaiting_blocked += 1;
                Some(worker_blocked_nudge(plan.boot, &nul_clause))
            } else {
                tally.awaiting_done += 1;
                None // a done report awaits its manager: no continue-nudge (decision 959a5fb7)
            }
        } else {
            Some(worker_continue_nudge(plan.boot, &nul_clause))
        };
        if let Some(text) = text {
            drop(sink.send(nudge(id, "worker", text, facts.task_id)));
        }
    }
    if manager_parked {
        // The summary is skipped to honour the park, so a worker that failed would otherwise be named nowhere durable (card 55d40cfd).
        if !failed_detail.is_empty() {
            let workers: Vec<Value> = failed_detail
                .iter()
                .map(|f| {
                    json!({
                        "workerSessionId": f.id, "taskId": f.task_id, "reportedState": state_json(f.reported_state),
                        "awaitingReview": f.awaiting_review, "reason": f.reason,
                    })
                })
                .collect();
            let detail = json!({ "workerCount": failed_detail.len(), "workers": workers });
            append_guarded(store, event(manager_id, "parked_manager_workers_unresumed", None, None, detail)).await;
        }
        return Ok(());
    }
    let platform = manager.role.as_deref() == Some("platform");
    let text = manager_summary(plan.boot, platform, (!group.workers.is_empty()).then_some(&tally));
    drop(sink.send(nudge(manager_id, manager.role.as_deref().unwrap_or("manager"), text, None)));
    Ok(())
}

#[cfg(test)]
mod tests;

/// `manager_crash_resume_failed` (decision 0c90ebe4): never left unguarded, or a throw would end every later manager's attempt too.
async fn file_manager_failure<S: RecoveryStore>(store: &S, group: &Group<'_>, raw_reason: &str) {
    let mut workers = Vec::new();
    for worker in &group.workers {
        let task_id = store.facts(&worker.worker_session_id).await.task_id;
        workers.push(json!({
            "workerSessionId": worker.worker_session_id, "taskId": task_id,
            "reportedState": state_json(worker.reported_state), "awaitingReview": worker.awaiting_review,
        }));
    }
    let detail = json!({ "workerCount": group.workers.len(), "reason": safe_failure_reason(raw_reason), "workers": workers });
    append_guarded(store, event(group.manager_id, "manager_crash_resume_failed", None, None, detail)).await;
}

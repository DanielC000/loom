//! The boot's NUL scan over every candidate worktree, behind one hard wall-clock budget. TS: `startNulFilledScan` (orchestration/nul-scan-boot.ts:41) and
//! the condition at its caller (index.ts:904).
//! @decision 2fe0d8a9 — the budget is a deadline every scan is raced against, never a sleep, and the runtime thread never runs a scan: each one is a
//! blocking job. A scan still running at the deadline is ABANDONED, never retried and never aborted (a blocking job cannot be); its worker is simply
//! absent from the map, which the executor reads as "not scanned". The map is built only after every lane has ended, so a late scan cannot add to it.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use loom_contract::session::Session;
use tokio::task::JoinSet;
use tokio::time::{timeout_at, Instant};

use super::{NulScan, WorktreeScan};
use crate::recover::CrashOrphanedWorker;

/// The wall-clock budget for ALL candidate scans (TS `NUL_SCAN_TOTAL_BUDGET_MS`, 20 000 ms).
pub const NUL_SCAN_TOTAL_BUDGET: Duration = Duration::from_secs(20);
/// Worktrees scanned at once (TS `NUL_SCAN_PARALLELISM`): each is one git child plus a few hundred small reads.
pub const NUL_SCAN_PARALLELISM: usize = 3;

/// A worker's id and its worktree path; `None` when the row has none, which is not scanned.
pub type Candidate = (String, Option<PathBuf>);

/// Whether a boot scans at all: only after a stop that left no clean-stop marker, and only when there is a worker to scan (TS index.ts:904, which
/// also needs `!restartIntent`; the Rust boot has no restart-intent branch, so every boot is the crash path).
pub fn should_scan(clean_stop: bool, workers: usize) -> bool {
    !clean_stop && workers > 0
}

/// One candidate per crash-orphaned worker, with the worktree path `worktree_of` answers for its id (an empty path counts as none, as in TS).
pub fn candidates(workers: &[CrashOrphanedWorker], worktree_of: impl Fn(&str) -> Option<String>) -> Vec<Candidate> {
    workers
        .iter()
        .map(|w| {
            let path = worktree_of(&w.worker_session_id).filter(|p| !p.is_empty()).map(PathBuf::from);
            (w.worker_session_id.clone(), path)
        })
        .collect()
}

/// What one lane did: the scans that answered, and how many attempts SETTLED (answered, found nothing to say, or panicked) inside the budget.
#[derive(Default)]
struct LaneOutcome {
    found: Vec<(String, NulScan)>,
    settled: usize,
}

/// How the candidates fared, apart from the map: the budget is blamed only for the scans it cut off or never started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Report {
    /// Candidates with a worktree path (the ones that are attempted at all).
    pub with_worktree: usize,
    /// Attempts that ended inside the budget, whatever they answered.
    pub settled: usize,
    /// Attempts that ended with a scan result.
    pub scanned: usize,
}

impl Report {
    /// Cut off by the deadline, or never started because it had passed.
    pub fn out_of_budget(&self) -> usize {
        self.with_worktree - self.settled
    }

    /// Ended inside the budget with no result: git failed or timed out, the root was unreadable, or the job panicked.
    pub fn could_not_run(&self) -> usize {
        self.settled - self.scanned
    }
}

/// The worktree path each session row names, for [`candidates`]: the rows are the pre-update ones (`Prepared::recovered`), which the boot does not
/// write this column of.
pub fn worktree_of_rows(rows: &[Session]) -> impl Fn(&str) -> Option<String> + '_ {
    move |id| rows.iter().find(|session| session.id == id).and_then(|session| session.worktree_path.clone())
}

async fn lane(items: Arc<Vec<Candidate>>, next: Arc<AtomicUsize>, scanner: Arc<dyn WorktreeScan>, deadline: Instant) -> LaneOutcome {
    let mut out = LaneOutcome::default();
    loop {
        let Some((id, worktree)) = items.get(next.fetch_add(1, Ordering::SeqCst)) else { return out };
        if Instant::now() >= deadline {
            return out;
        }
        let Some(worktree) = worktree.clone() else { continue };
        let scanner = Arc::clone(&scanner);
        let job = tokio::task::spawn_blocking(move || scanner.scan(&worktree));
        match timeout_at(deadline, job).await {
            Ok(Ok(Some(scan))) => {
                out.settled += 1;
                out.found.push((id.clone(), scan));
            }
            Ok(_) => out.settled += 1,
            Err(_) => return out,
        }
    }
}

/// Scans every candidate that has a worktree, `lanes` at a time, and answers what finished within `budget`. Never fails and never takes longer than
/// the budget plus a scheduling tick.
pub async fn scan_worktrees(
    candidates: Vec<Candidate>,
    scanner: Arc<dyn WorktreeScan>,
    budget: Duration,
    lanes: usize,
) -> HashMap<String, NulScan> {
    run(candidates, scanner, budget, lanes).await.0
}

pub(super) async fn run(
    candidates: Vec<Candidate>,
    scanner: Arc<dyn WorktreeScan>,
    budget: Duration,
    lanes: usize,
) -> (HashMap<String, NulScan>, Report) {
    let deadline = Instant::now() + budget;
    let total = candidates.len();
    let with_worktree = candidates.iter().filter(|(_, path)| path.is_some()).count();
    let items = Arc::new(candidates);
    let next = Arc::new(AtomicUsize::new(0));
    let mut running = JoinSet::new();
    for _ in 0..lanes.clamp(1, total.max(1)) {
        running.spawn(lane(Arc::clone(&items), Arc::clone(&next), Arc::clone(&scanner), deadline));
    }
    let mut found = HashMap::new();
    let mut settled = 0;
    while let Some(done) = running.join_next().await {
        match done {
            Ok(lane) => {
                settled += lane.settled;
                found.extend(lane.found);
            }
            Err(error) => tracing::warn!("[boot] crash recovery: a NUL-scan lane ended abnormally: {error}"),
        }
    }
    let report = Report { with_worktree, settled, scanned: found.len() };
    let flagged = found.values().filter(|scan| scan.count > 0).count();
    if flagged > 0 {
        tracing::warn!("[boot] crash recovery: {flagged} worker worktree(s) hold NUL-filled files (named in the recovery notices)");
    }
    if report.out_of_budget() > 0 {
        tracing::warn!(
            "[boot] crash recovery: NUL-file scan left {} of {total} worktree(s) unscanned: out of budget ({}ms)",
            report.out_of_budget(),
            budget.as_millis()
        );
    }
    if report.could_not_run() > 0 {
        tracing::warn!(
            "[boot] crash recovery: NUL-file scan could not run on {} of {total} worktree(s) (git failed or timed out)",
            report.could_not_run()
        );
    }
    (found, report)
}

#[cfg(test)]
mod tests;

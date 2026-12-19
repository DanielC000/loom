//! What the boot decides about the sessions the last run left behind, before any session service exists: the two early recycle reconciles, the
//! crash-orphaned derivation and the archive backstop. TS: `runBootRecoveryPrefix` (sessions/boot-backstop.ts:57), whose steps `boot::prepare`
//! runs one by one, in that order (docs/boot-order.md row 11). Nothing here resumes a session: the consumers of these results are later cards.
//! @decision 08c81809 — the early reconciles run BEFORE `session_recover_stale` and the derivations: afterwards a reparent is invisible to them.
//! See `docs/decisions/717db802-derive-crash-orphaned-sessions-at-boot.md`.

mod archive;
mod awaiting;
mod execute;
mod halted;
pub(crate) mod late;
mod nudge_text;
mod nul_scan;
mod orphans;
mod recheck;
mod settle;
mod snapshot;
mod task;

use loom_session::short;

pub use archive::archive_recovered;
pub use awaiting::{derive_awaiting_review, AwaitingReview, ReportedState};
pub use execute::{recover_crash_orphaned, Plan, Recovered, RecoveryStore, SessionFacts};
pub use halted::{reconcile_halted_recycle_early, HaltedEarly};
pub use late::{FinishReconciles, Finished, HaltedReport, LateReconcile, LateResumer, ReconcileEarly, SettleReport};
pub use nudge_text::{
    build_blocked_resume_nudge_body, manager_summary, worker_blocked_nudge, worker_continue_nudge, Boot, Tally, WorktreeCheck,
    RESTART_ORIGIN_UNKNOWN, RESUME_NUDGE_TAIL,
};
pub use nul_scan::{
    candidates as nul_scan_candidates, nul_filled_notice_line, scan_worktree, scan_worktrees, should_scan, worktree_of_rows,
    GitWorktreeScan, NulScan, ScanLimits, WorktreeScan, NUL_SCAN_PARALLELISM, NUL_SCAN_TOTAL_BUDGET,
};
pub use orphans::{derive_crash_orphaned_managers, derive_crash_orphaned_workers, CrashOrphanedWorker};
pub use settle::{reconcile_recycle_settles_early, SettleEarly, Stranded};
pub use task::{RecoveryInputs, RecoveryTask, RECOVERY_STOP_BOUND};

/// A predecessor and the successor its lineage marker names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pair {
    pub predecessor_id: String,
    pub fresh_id: String,
}

/// A lineage moved back onto its predecessor, and how many children that moved. Zero on a continuation boot by design (decision 54434e27): the
/// idempotent re-run finds nothing left to move.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Moved {
    pub predecessor_id: String,
    pub fresh_id: String,
    pub reparented_workers: usize,
}

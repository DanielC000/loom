//! The words of the watcher's nudges and banner, as pure functions. TS: the string builds in `CrashRecoveryWatcher.tick`
//! (orchestration/crash-recovery-watcher.ts:468-592). Each nudge ends in the resume tail (`RESUME_NUDGE_TAIL`), added by the caller.

use loom_session::short;

use crate::recover::{ReportedState, RESUME_NUDGE_TAIL};

const LEAD: &str = "[loom:auto-recovered] Your session died unexpectedly and Loom auto-resumed it";

/// The nudge a resumed worker or assistant gets, `None` when it has nothing to continue: a worker whose `done` report still awaits its manager has
/// nothing left to do, and "continue your task" would send it back into finished work (decision 959a5fb7, card 24ed1edc).
pub(super) fn worker_nudge(role: &str, awaiting: Option<ReportedState>) -> Option<String> {
    let body = match (role, awaiting) {
        ("worker", Some(ReportedState::Done)) => return None,
        ("worker", Some(ReportedState::Blocked)) => crate::recover::build_blocked_resume_nudge_body(&format!("{LEAD}."), ""),
        ("worker", None) => format!(
            "{LEAD} — re-check your worktree's state, then continue your assigned task from where you left off. If you had already finished, call worker_report (done/blocked) so your manager isn't left waiting."
        ),
        _ => format!("{LEAD} — pick up where you left off with the human."),
    };
    Some(format!("{body}{RESUME_NUDGE_TAIL}"))
}

/// The nudge a resumed manager or platform lead gets, tailored to the trigger: a stranded worker report points straight at the review it missed.
pub(super) fn manager_nudge(role: &str, trigger: &str) -> String {
    let body = if trigger == "worker_report_undelivered" {
        "[loom:auto-recovered] Loom resumed you because a worker reported while you were stopped — its report reached nobody and its branch is waiting. Call worker_list: one or more workers are awaiting your review. Run the review→gate→merge loop on it, then continue orchestrating."
            .to_owned()
    } else if role == "platform" {
        format!(
            "{LEAD} — re-orient from your home board and your living resume doc, then continue your platform work from where you left off."
        )
    } else {
        format!("{LEAD} — re-check your workers' state AND worktrees (some may need attention) and continue orchestrating from where you left off.")
    };
    format!("{body}{RESUME_NUDGE_TAIL}")
}

/// The banner stamped on a session's `lastError` when the watcher gives up on it.
pub(super) fn crash_loop_banner(role: &str, session_id: &str, attempts: usize) -> String {
    format!(
        "[loom:crash-loop] {role} {} died {attempts}× after auto-resume — Loom STOPPED auto-resuming (crash-loop safety). It will NOT come back on its own: inspect its log, fix the cause, then resume it manually.",
        short(session_id)
    )
}

/// The heads-up to a live manager that its worker was given up on.
pub(super) fn parent_notice(worker_id: &str, task_id: Option<&str>, attempts: usize) -> String {
    let task = task_id.map(|task| format!(" (task {})", short(task))).unwrap_or_default();
    format!(
        "[loom:crash-loop] Your worker {worker_id}{task} died {attempts}× after auto-resume — Loom STOPPED auto-resuming it (crash-loop safety). It will NOT come back on its own. Inspect its log, then recycle/re-task it or fix the cause."
    )
}

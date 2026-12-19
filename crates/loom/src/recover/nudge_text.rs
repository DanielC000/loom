//! The texts of the crash recovery's nudges, as pure functions. TS: the string builds inside `recoverCrashOrphanedWorkers`
//! (sessions/service.ts:9749-10100) and the shared constants of orchestration/resume-nudge.ts. Nothing here delivers a nudge; delivery is card 8d661ee4.
//! @decision cfffeda6 — the blocked-worker sentence is written in exactly one place, `build_blocked_resume_nudge_body`.
//! @decision 0edda303 — the tail never claims every background shell was killed: a deliberately detached child can survive.
//! @decision 5d8dea5f — no bare-"Continue" disclaimer in the tail: the nudge is the one resume turn.
//! @decision 7d3899cb — the restart tag names an originator CLASS, never an identity, and only on `[loom:daemon-restarted]`.
//! See `docs/decisions/579bb935-crash-recovery-executor.md`.

/// `RESUME_NUDGE_TAIL` (resume-nudge.ts:18).
pub const RESUME_NUDGE_TAIL: &str =
    " (Note: this restart reset your file-read tracking — Read a file again before you Edit it, or the edit \
is rejected as \"not read yet\". It also killed terminal-tied background shells (a status check now reads \
<status>killed</status>, expected) — but not a DETACHED process such as a tracked dev-server helper; \
check before any install step.)";

/// `RESTART_ORIGIN_UNKNOWN` (resume-nudge.ts:40).
pub const RESTART_ORIGIN_UNKNOWN: &str =
    "(origin: unknown — no restart-intent was captured, so this could be a deliberate stop or a crash; \
the daemon cannot tell which, and it was NOT triggered by an agent's daemon_restart call)";

/// `buildBlockedResumeNudgeBody` (resume-nudge.ts:94): `prefix` is the call site's tag and lead-in, `extra` follows the final period unseparated.
pub fn build_blocked_resume_nudge_body(prefix: &str, extra: &str) -> String {
    format!(
        "{prefix} Your last report to your manager was worker_report(blocked) — you are still waiting on an answer, not mid-work. \
Re-state your blocker to your manager (worker_report again) rather than resuming the task as if nothing happened.{extra}"
    )
}

/// What the boot knows about why the daemon is coming back, shared by every nudge of one recovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Boot {
    /// A fresh shutdown marker was present: the previous stop was not a crash (decision be79aea2).
    pub clean_stop: bool,
    /// `crash.log` existed before this boot rotated it; false reads "killed from outside" (decision 2f146782).
    pub had_crash_log: bool,
    /// The boot's start as `toISOString` text (decision 572dd777).
    pub booted_at: String,
    pub supervisor_iteration: Option<u64>,
}

impl Boot {
    fn diagnostics(&self) -> String {
        let iteration = match (self.clean_stop, self.supervisor_iteration) {
            (true, _) | (false, None) => String::new(),
            (false, Some(1)) => " This boot is the supervisor's own iteration 1 (it was itself just started — not a supervisor-driven relaunch).".to_owned(),
            (false, Some(n)) => format!(" This boot is the supervisor's own relaunch iteration {n} (its loop relaunched the daemon in-process, not an external start)."),
        };
        format!(" Boot started {}.{iteration}", self.booted_at)
    }

    fn tag(&self) -> &'static str {
        if self.clean_stop {
            "[loom:daemon-restarted]"
        } else {
            "[loom:crash-recovered]"
        }
    }

    fn cause(&self) -> &'static str {
        if self.had_crash_log {
            "crashed"
        } else {
            "was killed from outside (no crash record was written)"
        }
    }
}

/// The nudge of a recovered worker that is not awaiting review. `nul_clause` is `""` or ` <line>.`.
pub fn worker_continue_nudge(boot: &Boot, nul_clause: &str) -> String {
    let diagnostics = boot.diagnostics();
    if boot.clean_stop {
        format!(
            "{} {RESTART_ORIGIN_UNKNOWN} The daemon was stopped and restarted (not a crash) — re-check your worktree's state, then continue your \
assigned task from where you left off. If you had already finished, call worker_report (done/blocked) so your manager isn't left waiting.{diagnostics}{RESUME_NUDGE_TAIL}",
            boot.tag()
        )
    } else {
        format!(
            "{} The daemon {} and Loom auto-resumed you on relaunch — re-check your worktree's state, then continue your assigned task from where you left off. \
If you had already finished, call worker_report (done/blocked) so your manager isn't left waiting.{nul_clause}{diagnostics}{RESUME_NUDGE_TAIL}",
            boot.tag(),
            boot.cause()
        )
    }
}

/// The nudge of a recovered worker whose last report was `blocked` (decision db05e657).
pub fn worker_blocked_nudge(boot: &Boot, nul_clause: &str) -> String {
    let diagnostics = boot.diagnostics();
    if boot.clean_stop {
        let prefix = format!("{} {RESTART_ORIGIN_UNKNOWN} The daemon was stopped and restarted (not a crash).", boot.tag());
        build_blocked_resume_nudge_body(&prefix, &diagnostics) + RESUME_NUDGE_TAIL
    } else {
        let prefix = format!("{} The daemon {} and Loom auto-resumed you on relaunch.", boot.tag(), boot.cause());
        build_blocked_resume_nudge_body(&prefix, &format!("{nul_clause}{diagnostics}")) + RESUME_NUDGE_TAIL
    }
}

/// What a worktree-existence check found on the recovered workers. The check is card 8d661ee4's, so a recovery without it says nothing about worktrees
/// rather than claim an unverified "nothing flagged".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorktreeCheck {
    Unchecked,
    AtRisk(usize),
    Clean,
}

/// The tally one manager's summary reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tally {
    pub workers: usize,
    pub recovered: usize,
    pub worktree: WorktreeCheck,
    /// `(worker <id8>: <line>)`, one per recovered worker with NUL-filled files.
    pub nul_flagged: Vec<String>,
    pub awaiting_done: usize,
    pub awaiting_blocked: usize,
    pub failed: usize,
}

impl Tally {
    fn parts(&self) -> String {
        let worktree = match (self.recovered, self.worktree) {
            (0, _) | (_, WorktreeCheck::Unchecked) => None,
            (_, WorktreeCheck::AtRisk(n)) => Some(format!(
                "{n} of those had a worktree that could not be confirmed intact as of resume (gone, broken, or in a shape this check can't verify — branch state isn't checked here) — check before trusting it"
            )),
            (_, WorktreeCheck::Clean) => Some(
                "a worktree-existence check as of resume found nothing flagged on the recovered ones (branch state not checked; a worktree can still be lost after this point)"
                    .to_owned(),
            ),
        };
        let parts = [
            Some(if self.recovered > 0 {
                format!("{} of your {} in-flight worker(s) were recovered and are back in worker_list", self.recovered, self.workers)
            } else {
                format!("none of your {} in-flight worker(s) could be recovered", self.workers)
            }),
            worktree,
            (!self.nul_flagged.is_empty()).then(|| format!("NUL-filled worktree files after the crash {}", self.nul_flagged.join(" "))),
            (self.awaiting_done > 0).then(|| {
                format!(
                    "{} of those already reported done and are awaiting your review/merge (worker_report_get is the durable, authoritative read — re-check there before merging)",
                    self.awaiting_done
                )
            }),
            (self.awaiting_blocked > 0).then(|| {
                format!(
                    "{} of those reported BLOCKED and are waiting on an answer from you (worker_report_get is the durable, authoritative read — re-check there before replying)",
                    self.awaiting_blocked
                )
            }),
            (self.failed > 0).then(|| format!("{} could not be resumed (check worker_list / logs)", self.failed)),
        ];
        parts.into_iter().flatten().collect::<Vec<_>>().join("; ")
    }
}

/// The summary a resumed manager or platform session is sent: `tally` is `None` for a solo manager (no candidate workers at all).
pub fn manager_summary(boot: &Boot, platform: bool, tally: Option<&Tally>) -> String {
    let lead = if boot.clean_stop {
        format!("{RESTART_ORIGIN_UNKNOWN} The daemon was stopped and restarted (not a crash) and Loom resumed")
    } else if boot.had_crash_log {
        "The daemon crashed and Loom auto-resumed".to_owned()
    } else {
        "The daemon was killed from outside (no crash record was written) and Loom auto-resumed".to_owned()
    };
    let (tag, diagnostics) = (boot.tag(), boot.diagnostics());
    match tally {
        None if platform => format!(
            "{tag} {lead} you — re-orient from your home board and your living resume doc, then continue your platform work.{diagnostics}{RESUME_NUDGE_TAIL}"
        ),
        None => format!("{tag} {lead} you — re-check your state and continue orchestrating.{diagnostics}{RESUME_NUDGE_TAIL}"),
        Some(tally) if platform => format!(
            "{tag} {lead} it — {}. Re-orient from your home board and your living resume doc, then continue your platform work.{diagnostics}{RESUME_NUDGE_TAIL}",
            tally.parts()
        ),
        Some(tally) => format!("{tag} {lead} it — {}. Re-check their state and continue orchestrating.{diagnostics}{RESUME_NUDGE_TAIL}", tally.parts()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TAIL: &str = " (Note: this restart reset your file-read tracking — Read a file again before you Edit it, or the edit is rejected as \"not read yet\". It also killed terminal-tied background shells (a status check now reads <status>killed</status>, expected) — but not a DETACHED process such as a tracked dev-server helper; check before any install step.)";
    const UNKNOWN: &str = "(origin: unknown — no restart-intent was captured, so this could be a deliberate stop or a crash; the daemon cannot tell which, and it was NOT triggered by an agent's daemon_restart call)";
    const AT: &str = "2026-12-10T09:11:59.683Z";

    fn boot(clean_stop: bool, had_crash_log: bool, iteration: Option<u64>) -> Boot {
        Boot { clean_stop, had_crash_log, booted_at: AT.to_owned(), supervisor_iteration: iteration }
    }

    #[test]
    fn the_shared_constants_are_the_reference_bytes() {
        assert_eq!(RESUME_NUDGE_TAIL, TAIL);
        assert_eq!(RESTART_ORIGIN_UNKNOWN, UNKNOWN);
    }

    #[test]
    fn the_crash_continue_nudge_reads_as_the_reference_with_each_cause_and_iteration() {
        let crashed = worker_continue_nudge(&boot(false, true, None), "");
        assert_eq!(
            crashed,
            format!(
                "[loom:crash-recovered] The daemon crashed and Loom auto-resumed you on relaunch — re-check your worktree's state, then continue your assigned task from where you left off. If you had already finished, call worker_report (done/blocked) so your manager isn't left waiting. Boot started {AT}.{TAIL}"
            )
        );
        let killed = worker_continue_nudge(
            &boot(false, false, Some(1)),
            " 1 modified file looks NUL-filled after the crash: a; restore from HEAD and re-apply.",
        );
        assert_eq!(
            killed,
            format!(
                "[loom:crash-recovered] The daemon was killed from outside (no crash record was written) and Loom auto-resumed you on relaunch — re-check your worktree's state, then continue your assigned task from where you left off. If you had already finished, call worker_report (done/blocked) so your manager isn't left waiting. 1 modified file looks NUL-filled after the crash: a; restore from HEAD and re-apply. Boot started {AT}. This boot is the supervisor's own iteration 1 (it was itself just started — not a supervisor-driven relaunch).{TAIL}"
            )
        );
        let relaunch = worker_continue_nudge(&boot(false, true, Some(3)), "");
        assert!(relaunch.contains(&format!("Boot started {AT}. This boot is the supervisor's own relaunch iteration 3 (its loop relaunched the daemon in-process, not an external start).{TAIL}")));
    }

    #[test]
    fn the_clean_stop_continue_nudge_carries_the_origin_class_and_never_the_iteration() {
        let text = worker_continue_nudge(&boot(true, true, Some(4)), " ignored nul clause.");
        assert_eq!(
            text,
            format!(
                "[loom:daemon-restarted] {UNKNOWN} The daemon was stopped and restarted (not a crash) — re-check your worktree's state, then continue your assigned task from where you left off. If you had already finished, call worker_report (done/blocked) so your manager isn't left waiting. Boot started {AT}.{TAIL}"
            )
        );
    }

    #[test]
    fn the_blocked_nudge_is_the_shared_body_in_both_variants() {
        let crash = worker_blocked_nudge(&boot(false, true, None), " NUL.");
        assert_eq!(
            crash,
            format!(
                "[loom:crash-recovered] The daemon crashed and Loom auto-resumed you on relaunch. Your last report to your manager was worker_report(blocked) — you are still waiting on an answer, not mid-work. Re-state your blocker to your manager (worker_report again) rather than resuming the task as if nothing happened. NUL. Boot started {AT}.{TAIL}"
            )
        );
        let clean = worker_blocked_nudge(&boot(true, true, None), " NUL.");
        assert_eq!(
            clean,
            format!(
                "[loom:daemon-restarted] {UNKNOWN} The daemon was stopped and restarted (not a crash). Your last report to your manager was worker_report(blocked) — you are still waiting on an answer, not mid-work. Re-state your blocker to your manager (worker_report again) rather than resuming the task as if nothing happened. Boot started {AT}.{TAIL}"
            )
        );
    }

    fn tally() -> Tally {
        Tally {
            workers: 3,
            recovered: 2,
            worktree: WorktreeCheck::Unchecked,
            nul_flagged: vec![],
            awaiting_done: 0,
            awaiting_blocked: 0,
            failed: 0,
        }
    }

    #[test]
    fn a_solo_manager_and_a_solo_platform_get_the_plain_heads_up() {
        let manager = manager_summary(&boot(false, true, None), false, None);
        assert_eq!(
            manager,
            format!("[loom:crash-recovered] The daemon crashed and Loom auto-resumed you — re-check your state and continue orchestrating. Boot started {AT}.{TAIL}")
        );
        let platform = manager_summary(&boot(true, true, None), true, None);
        assert_eq!(
            platform,
            format!(
                "[loom:daemon-restarted] {UNKNOWN} The daemon was stopped and restarted (not a crash) and Loom resumed you — re-orient from your home board and your living resume doc, then continue your platform work. Boot started {AT}.{TAIL}"
            )
        );
    }

    #[test]
    fn a_manager_summary_names_every_tally_part_in_the_reference_order() {
        let full = Tally {
            worktree: WorktreeCheck::AtRisk(1),
            nul_flagged: vec!["(worker abcd1234: n1)".to_owned(), "(worker bcde2345: n2)".to_owned()],
            awaiting_done: 1,
            awaiting_blocked: 2,
            failed: 1,
            ..tally()
        };
        assert_eq!(
            manager_summary(&boot(false, false, None), false, Some(&full)),
            format!(
                "[loom:crash-recovered] The daemon was killed from outside (no crash record was written) and Loom auto-resumed it — 2 of your 3 in-flight worker(s) were recovered and are back in worker_list; 1 of those had a worktree that could not be confirmed intact as of resume (gone, broken, or in a shape this check can't verify — branch state isn't checked here) — check before trusting it; NUL-filled worktree files after the crash (worker abcd1234: n1) (worker bcde2345: n2); 1 of those already reported done and are awaiting your review/merge (worker_report_get is the durable, authoritative read — re-check there before merging); 2 of those reported BLOCKED and are waiting on an answer from you (worker_report_get is the durable, authoritative read — re-check there before replying); 1 could not be resumed (check worker_list / logs). Re-check their state and continue orchestrating. Boot started {AT}.{TAIL}"
            )
        );
    }

    #[test]
    fn the_recovered_count_and_the_worktree_clause_follow_the_reference() {
        let none = Tally { recovered: 0, worktree: WorktreeCheck::Clean, failed: 3, ..tally() };
        let text = manager_summary(&boot(false, true, None), true, Some(&none));
        assert!(text.contains("it — none of your 3 in-flight worker(s) could be recovered; 3 could not be resumed (check worker_list / logs). Re-orient from your home board and your living resume doc, then continue your platform work. Boot started"), "{text}");
        let clean = Tally { worktree: WorktreeCheck::Clean, ..tally() };
        let text = manager_summary(&boot(false, true, None), false, Some(&clean));
        assert!(text.contains("recovered and are back in worker_list; a worktree-existence check as of resume found nothing flagged on the recovered ones (branch state not checked; a worktree can still be lost after this point). Re-check"), "{text}");
    }
}

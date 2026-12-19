# 579bb935 — the Rust boot resumes the crash-orphaned managers and workers, and records the nudges it would send

Card 579bb935 (P8-5 3c-4b-3, P2b). The predecessor 717db802 derives the crash-orphaned sessions and does not resume one. This card is the executor. The Lead's checkpoint rulings: the NUL scan and its budgeted pre-pass are card 2fe0d8a9 (this card takes the scan result as an injected map, empty until then); nudge delivery, the kickoff escalations, `computeWakeImpact` / `isNoOpManagerWake` and `classifyWorktreeIntegrity` are card 8d661ee4; the retired and consolidated sets are card e004f55a. Reference cites are the reference copy `packages/daemon/src`.

## What is built

- `recover::recover_crash_orphaned` (`recover/execute.rs`): TS `SessionService.recoverCrashOrphanedWorkers` (sessions/service.ts:9733-10103). Retired and consolidated filtering, grouping by manager plus solo managers, the manager resumed before its workers (the manager's usage hold read BEFORE the resume), a failed manager files `manager_crash_resume_failed` with the workers array through a guarded append, the per-worker loop (task-claim refusal counted nowhere, `failed_worker_detail`, `skipped_parked`, the done/blocked awaiting-review tally), `parked_manager_workers_unresumed`, and the return struct. Every resume goes through `resume_fleet_as(Pass::CrashRecovery, ...)`: a `start_with` start under the resume claim, never an adopt.
- `recover::nudge_text`: the crash-recovered / daemon-restarted worker nudge, the blocked variant through the single `build_blocked_resume_nudge_body`, the manager and platform summary, the solo heads-up, `RESUME_NUDGE_TAIL` and `RESTART_ORIGIN_UNKNOWN`: pure functions, tested against literals transcribed from the reference text. `recover::nul_scan`: `NulScan` and the notice line.
- `NudgeSink` and `RecordOnly`: a nudge is an intent handed to a sink. `RecordOnly` keeps and logs it (kind and id, never the text) and delivers nothing.
- `recover::RecoveryTask` and the `main.rs` wiring: the pass is a task started by `main`, waiting on the gateway's accept-ready signal (`serve_listening`'s `ready`), cancelled by `Stop::draining()`, joined for at most `RECOVERY_STOP_BOUND` before the sessions end.
- `resume_fleet_as` / `Pass` (log lines per boot path) and `FleetReport::refused` (a codex row refused by name); `resume::safe_failure_reason` (the redaction of a durable reason); `Stop::draining`; `loom_store::millis_from_iso` made public (the usage-hold read).

## Verdicts on the TS decisions in scope

| Record | Verdict |
|---|---|
| 9fc41af5 `recoverCrashOrphanedWorkers` runs only on a boot that captured no restart intent | KEEP, by construction: the executor never reads an intent, and `main` is the only caller. P8-11 adds the restart-intent branch and must skip this task when it takes it |
| sha:b9c5512a manager resumed before its workers; no nudge to a done/awaiting-review worker or a parked session; the manager summary even when every worker failed | KEEP. Tested over a scripted resumer (call order, a failed manager's workers never attempted, a parked worker resumed but never nudged, a summary naming "none of your N ... could be recovered") |
| 936dd348 a task-claim refusal is not a failure | KEEP. The worker role reaches `resume_fleet_as`, whose `is_task_claim_skip` decides; the pass counts it nowhere (not in `failed`, not in the manager's tally) |
| 959a5fb7 gate the continue-nudge and the "awaiting" count on `awaiting_review`, never on `reported_done` | KEEP. A consumed done report gets the continue-nudge |
| db05e657 a recovered `blocked` worker gets its own re-state-your-blocker nudge, tallied apart from `done` | KEEP |
| cfffeda6 the blocked sentence is written in one place | KEEP: `build_blocked_resume_nudge_body` |
| be79aea2 / 2f146782 / 572dd777 the nudge tag and lead follow the clean-stop marker, the prior-crash-log flag and the boot diagnostics | KEEP in text; UPDATE in source: the boot time is `iso_now()` read once at the top of `daemon()`, the crash-log flag is `Env::prior_crashlog` (the log is not rotated yet, P8-11), the iteration is `Env::supervisor_iteration` |
| 0edda303 / a305669e / 5d8dea5f / 7d3899cb the resume tail and the origin class | KEEP, byte for byte |
| 0c90ebe4 `manager_crash_resume_failed` is never an unguarded append | KEEP: a failing append is logged and the next manager is still attempted (tested) |
| 08c81809 / 4775165f the retired and consolidated skips | KEEP, with the sets empty until e004f55a (card e004f55a supplies them); both are consulted for every candidate and every solo id |
| 19db49ed a solo manager gets its own attempt | KEEP |
| e6277d9c a parked worker is never auto-resumed | KEEP (derivation, card 717db802); the executor's "parked" is the separate usage hold (`rate_limited_until`), as in TS |
| ee05750e the durable failure reason is an allowlist, never a raw error text | KEEP, as `safe_failure_reason` (see the deviation for the one extra entry) |
| 5643ce01 the NUL pre-pass | PARTLY: the consumption (one `crash_recovery_nul_filled` per flagged worker over ALL candidates before any filter, non-clean stop only, the notice line) is built; the scan and its 20 s / 3-lane budget are card 2fe0d8a9 |
| 3d72900f / 7970db77 the pre-crash busy flag and the kickoff-confirm escalations | NOT HERE: `busy_at_crash` rides on each intent for card 8d661ee4 |
| 9f7c59f1 / 06ebbb78 / 90b9e904 the durable nudge delivery | NOT HERE: card 8d661ee4 |
| ab8b2cc6 the worktree-existence note | NOT HERE: the summary omits the clause (`WorktreeCheck::Unchecked`) rather than claim an unverified "nothing flagged"; the text for both findings is built and tested for 8d661ee4 |

## Intentional deviations from the TS

- **Codex rows are refused by name.** TS resumes them. `resume` refuses a codex row (`row_refusal`), and the derivation keeps such a row (717db802), so the executor reports it in `Recovered::refused` with a `REFUSED, not resumable on this daemon (its stamp is untouched)` log line. It is also counted in `failed` / `managers_failed` and named in the events, as TS counts any resume it could not do. No new durable event kind.
- **The reason allowlist has one more entry.** `safe_failure_reason` passes the codex refusal text (static, identity-free) so a refused row is not rewritten to "unexpected error during resume". The reference list is otherwise matched exactly, by the variant's own text.
- **A transient refusal is retried** (`resume_fleet`, decision 0a9c4778); TS crash recovery takes the first failure. A retry re-runs the WHOLE `resume_held`, so its own gates run again (successor, retirement, missing engine id or transcript, the manager bar). Archive is NOT one of them: `resume_held` unarchives through `session_restore`, which is correct here only because the archive backstop archived every recovered row before the pass. Only `ExitPending` / `Duplicate` are retried, and those mean another owner holds the id; a session another path started meanwhile is reported as already live and counted resumed, as TS's `this.resume` does.
- **Every worker attempt, and every retry, re-reads the world first (`recover::recheck::worker_bar`, through `FleetResumer::bar`).** `prepare` derived the candidates before the gateway opened and the pass runs after it, so a change since then bars the resume: the task moved into the terminal lane or deleted (decided by the COLUMN only, as TS `crash-orphaned-workers.ts` and the derivation do: `merged_sha` is sticky, TS never nulls it, and a card moved back out of done gets a new worker, so it must never bar), a manager that is no longer live, a human stop (`worker_retired` active), a park, a recycle successor, or a vanished session row. TS's only window is the NUL-scan await. A bar is a counted failure (`failed`, the manager's tally) with a log line and no new durable event kind; its reason is not in the allowlist, so a durable record shows the fallback text. A read that fails bars too (nothing is resumed unchecked). The manager's own attempt is not re-checked: `resume_held` owns its gates (retired successor, recycle, the project bar). **Named residual:** `resume_held` has no human-stop gate for a manager, because a manager has no `worker_retired`-style marker. A crash-orphaned manager that a human resumes and stops again before the pass reaches its group is therefore resurrected, within a window that grows with the number of earlier groups. TS's synchronous loop has no such window. Closing it needs a manager stop marker, which does not exist.
- **Each attempt runs on a task of its own** (as the REST path does), so a panic is that entry's failure and the pass goes on; an attempt in progress is also never dropped with the pass. `RecoveryTask::stop` logs a pass that ended abnormally instead of discarding its `JoinError`.
- **A stop is not a failure.** TS has no cancel. Here a stop ends the pass between attempts and a failed attempt after the stop is not classified; what was left is `Recovered::interrupted`. A manager interrupted mid-group is not sent its summary.
- **The pass starts after Serve is accepting**, where TS runs it inline in `main()` after the listeners are up and AFTER the watchers: `CrashRecoveryWatcher.start()` is at index.ts:1770, before the recovery (1961-1989). Nothing at boot waits on a hook: `start_with` returns when the child is spawned (tested over the real resume service with a backend that never delivers a hook).
- **BOOT_ORDER obligation.** In TS these steps run AFTER the recovery: the queued-message recovery (:2004, which card 2ca18433 runs after the fleet resume), the dead-owner merge-op sweep, the orphaned gate-op sweep and `maybeAutoLaunchSetup` (:2093). When they are ported they must wait for this pass to COMPLETE, not only for Serve. Rust's `FirstRun` currently runs in `prepare`, before the pass, so the order differs from TS today.
- **`had_crash_log` is `Env::prior_crashlog` only.** TS `crashlog.ts:39` also checks `fs.existsSync(CRASHLOG_PATH)`. Obligation on P8-11 (the crash log is not rotated or read yet).
- **The summary log line** drops the marker reason TS prints (`clean <reason> stop marker found`): `Prepared::shutdown_marker` is not matched on its kind here.
- **A flagged path is cut at 120 characters, not 120 UTF-16 units.**
- **Every manager summary is recorded.** TS skips a manager with no stake (`isNoOpManagerWake`, 8d661ee4) and one whose kickoff escalation fires (`escalateDeferredManagerKickoffAtBoot`). The recorded set is therefore an upper bound.
- **Worker intents and the awaiting tallies are upper bounds too.** TS `escalateParkedKickoffAtBoot` (service.ts:9940) `continue`s BEFORE the awaiting tally and the worker nudge. Card 8d661ee4 must place that escalation before the tally, not only before the sink call, or a tally it should have skipped reaches the manager's summary.
- **Until 8d661ee4 every crash boot resumes recovered sessions into idle sessions with NO continue-nudge and NO summary delivered.** The Lead's accepted interim: the Rust daemon serves no real fleet yet.

## Do not

- Do not deliver a nudge from this module: delivery is card 8d661ee4's `enqueueDurableNudge` equivalent, behind `NudgeSink`.
- Do not start the pass before the gateway's `ready` fires, and do not make a resume wait on a hook.
- Do not abort the pass's task to meet a stop bound: an attempt in progress holds the resume gate and may be mid-spawn (mutant m6822 aborts it and is killed by `a_stop_never_cuts_an_attempt_in_progress_short`).
- Do not read the never-resurrect facts once, in `prepare`, and trust them for the pass: `worker_bar` re-reads them before every attempt and every retry.
- Do not store a raw resume error in a durable event: go through `safe_failure_reason`.
- Do not name a file `nul.rs` (a reserved device name on Windows; the module is `nul_scan`).
- Do not call the executor on a boot that captured a restart intent (decision 9fc41af5).

## Named gaps

- The restart-intent boot, the NUL scan (2fe0d8a9), the retired and consolidated sets (e004f55a), nudge delivery and the kickoff escalations (8d661ee4), the worktree-integrity note.
- Windows: the hosted Windows and Linux cargo run t3 on the trial merge is green (run 48556110456, 16 expected tests ok); see `judge/runs/579bb935/README.md`. The first trial (t1) was a compile failure, t2 is superseded.
- The judge scenarios cannot reach this code on Rust yet (no session-start route): see `judge/runs/579bb935/README.md`.

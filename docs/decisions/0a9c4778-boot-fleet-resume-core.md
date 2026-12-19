# 0a9c4778 — stale sessions are recovered at boot, and the fleet resume core retries a transient refusal

Card 0a9c4778 (P8-5 3c-4b-3). Scope cut by the Lead at the checkpoint: this card is the boot `recover_stale` wiring and the fleet-resume CORE over a caller-supplied entry list. The crash-orphaned derivation and the early recycle reconciles are card 717db802; the crash watcher, the durable nudges and `resumeFleetOnBoot`'s nudge body are card 8d661ee4; the restart intent that supplies the list is P8-11.

## What is built

- `boot::prepare` runs `Store::session_recover_stale` as step `ReconcileSessions`, right after `ResolveConfig` and before the shutdown marker is read and the listener binds (TS `index.ts` 494, `runBootRecoveryPrefix`, boot-backstop.ts:57-66). The pre-update rows (busy included) are `Prepared::recovered`; `main` leaves them for 717db802 and the boot logs TS's `[boot] reconciled N stale session(s) -> exited`.
- `resume::resume_fleet` resumes each entry through `ResumeService::resume` (a `start_with` start under the resume claim, never `adopt`), with `ResumeOpts::default()` (`allow_superseded` false, as TS's `this.resume(id, ...)`).
- `SessionRegistry::wait_released` is the event a retry waits on: the id has left the registry (its exit row has settled, or the start that reserved it gave up).

## Verdicts on the TS decisions in scope

| Record | Verdict |
|---|---|
| 08c81809 the early recycle reconciles run before `recoverStaleSessions` | KEEP. Nothing in Rust reconciles recycles yet, so the call order cannot be violated today; 717db802 must insert its steps directly before `ReconcileSessions`. `boot_order.rs` pins the step's position and `docs/boot-order.md` names the obligation |
| 3d72900f `recovered` is read before the UPDATE zeroes `busy` | KEEP. `recover_stale` selects, then updates, in one transaction; the boot test asserts `busy == true` on the returned row and `false` in the store |
| 936dd348 a worker refused by the task claim is skipped, never in `failed` | KEEP. `is_task_claim_skip(role is worker, message)` with `boot_skip_line`; the entry's role comes from the caller's entry, as TS's `e.role` |
| 39b58667 a stale duplicate setup row collapsing is housekeeping, not a failure | KEEP, NOT DONE here: `ResumeError::SetupSibling` lands in `failed` for now (the core has no caller until P8-11, so nothing outward). 8d661ee4 (the card that edits the pass for nudges) adds the `setup_resume_superseded` list and event |
| 09e9ba29 an entry's own throw never lands it in both `resumed` and `failed` | UPDATE. Each entry has exactly one outcome by construction; a Rust error is a value, and since card 579bb935 each attempt runs on a task of its own in the shared `resume_one`, so a panic inside a resume is that entry's failure (`RESUME_TASK_FAILED`) and the pass goes on, for `Pass::Restart` as well as the crash recovery; this matches TS's try/catch better than the first version, which let a panic end the pass |
| 08c81809 `resumeFleetOnBoot` filters a retired recycle successor out of the set into `retiredSkipped` (service.ts:9010-9016) | KEEP, NOT DONE: the core has no such filter, so a retired successor reaches `ResumeError::SuccessorRetired` and lands in `failed` (and would feed the owner's "could not resume" page). Owner: 8d661ee4 adds the `retired_skipped` list and the filter from the fleet-resume body; P8-11 supplies the entries. Nothing outward until a caller exists |
| the requester manager is resumed last, after everyone else (service.ts:9261-9262; it gets the last word and its own summary nudge) | KEEP, NOT DONE: the core resumes entries in the order given. Owner: 8d661ee4 (the body that orders and nudges); the P8-11 caller must pass the requester last until then |
| 17df54c5 the restart intent resumes the whole fleet | KEEP, later (P8-11): the intent supplies the entries |
| O26 `ExitPending` is transient; a recycle's "already has a spawn or recycle in flight" is a retry | KEEP. `StartError::is_transient` is the one classifier. Neither the recycle string nor a refused claim can arise from a boot resume (`ClaimMode::Resume`), which skips a refused worker claim instead of retrying it |

## Intentional deviations from the TS

- **A transient refusal is retried.** TS's `resumeFleetOnBoot` is synchronous and never retries. Rust retries `ResumeError::Start(ExitPending)` up to `RetryPolicy::attempts` (5) tries and `deadline` (30 s) of waiting, each wait ending when `wait_released` fires. Nothing at boot normally holds an id (the registry is empty), so this is a defensive path.
- **The pass is cancellable.** `resume_fleet` takes a `CancellationToken`: it stops between entries, and a wait in progress ends at once; the entries left are `interrupted`, never `failed`. An attempt already running is never cut short (it holds the resume gate and may be mid-spawn), so the deadline bounds the waits, not a single resume.
  A stop is deterministic: the cancel branch of the wait is `biased` first, and an attempt that fails after the stop was requested (the stop's `end_all` closes the registry, so it fails `Closed`) is interrupted without being classified. The `biased` order itself has no deterministic test (no await separates the check from the select), so the post-failure check carries the proof.
- **A per-entry warning is logged.** A failed entry logs `[restart] resumeFleetOnBoot: session <id> could not be resumed — <reason>` (the reason is the error's own text, no message content). TS logs only the aggregate (index.ts:1949-1960); the per-entry line is kept so a failure can be named.
- **No fleet notification at boot.** TS calls `notifyQuestionsIfSessionHasOpen` and `notifySessionChanged` per recovered row, but its listeners are installed when the gateway is built (server.ts:958, 974), after this step: they are no-ops there.

## Do not

- Do not move `ReconcileSessions` after the listener binds or after the shutdown marker is read.
- Do not route a boot resume through `SessionRegistry::adopt`: it takes no claim, so a second worker of a task would start.
- Do not put a task-claim skip in `failed`: that list feeds the owner-facing "could not resume" page.

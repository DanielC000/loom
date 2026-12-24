# aae153f4 — the owner sees what a kill-all could not do

## The gap

`POST /api/orchestration/kill` returned `incomplete`, and the web app ignored it: an ordinary success. When the session list could not be read, the kill threw before it stopped anything, and the same failing read made the page show no live worker, so its Kill all button was disabled.

## Decision

- **The workers to stop come from the pty host first.** `PtyHost.liveWorkerIds()` reads the live claude and codex maps in memory; each entry carries the role it was spawned with, so a manager, lead, companion, shell or plain session is never in the list. All of them are stopped, then barred, then the session list is read (guarded) and any live worker row the host did not list is stopped and barred too.
- **A list that cannot be read is reported** (`listUnread: true`), and the kill carries on. The exited-worker sources that read the database directly still run; parked workers are only known from the list and are not checked.
- **A worker whose row cannot be read** has its self-check gate cancelled by id and its worktree is not swept.
- **A bar that failed is owed, and the next kill-all always places it**, although the worker is no longer live. No merge or successor row exempts it: a worker with an old `merge_done` can run again, and an exemption let a kill answer clean while its wake was still there. An extra `worker_retired` on a merged or superseded row does no harm.
- **`stopped` counts a stop only where a live process stood behind it** (the host listed it, or `isAlive` said so). A row marked live with no process is stopped and barred but not counted. A count is not a confirmation that a process has exited.
- **The page shows the outcome** in both mounts until dismissed, with the server's numbers. An unfinished kill says only what was sent and never that no worker was found or none runs. The newest press decides which answer is shown; each mount disarms when its own latest press settles. A clean note goes when the pause is lifted.
- **Kill all is never disabled by the page's count.** A bar can be owed while no live worker is shown.
- **No answer from Loom is not an answered error.** A rejected fetch, or a 502/503/504 (a proxy in front of a stopped or blocked Loom; the kill route never sends them), means Loom may be down, so the text says to start it and does not forbid a restart. A proxy that reports such a Loom with any other status is still read as an answered error.
- **A merge alone does not exempt a worker** from the exited selection: the owner can resume a merged worker, and it can set a wake and end. A landing retires the worker, so an untouched merged one is skipped by the retirement check. The two boot reconciles append `merge_done` without retiring; such a row is barred only if an automatic path would resume it.
- **Pausing an id that is no session is refused** (404) in the route only. An omitted or null scope means global and is decided before any lookup. An id already covered by a pause is accepted, and a failed lookup never blocks a pause.

## Named gaps

- What is owed is kept in memory only, so a restart of the daemon loses it. A later kill-all then reaches such a worker only if it is live again or has a wake, a crash-recovery episode or a park of its own. The pause, if it was saved, holds it until Resume.
- A process whose exit was wrongly seen is not counted in `stopped`. This is older than this record.
- "All stops are sent first" does not mean all processes die first. node-pty defers a kill until the child's first output, and in review one such child ran until 22.2 s with a locked database. A detached grandchild waits for Loom's reaping (0.9 to 1.8 s with a free database, 30.4 s locked, measured in review). A console child that has produced output dies without the event loop running: 16 ms, or up to 10 s when it ignores the console close.
- With a locked database each bar waits for SQLite's busy timeout on the event loop (about 22 s for three workers) and the request answers late. The order of steps stays as it is, with no added yield.
- A database that stays locked past the kill makes the exit callback throw, which probably ends the daemon. This is older than this record and is card 6c8f2728.
- A standing manager pause cannot be seen by name or lifted in the web app.

## Do not

- Do not put a database read or write, or anything that can wait, before the stops of the host's workers, or between the stops and the bars.
- Do not bar between two stops: with a locked database each write waits, and the later workers would run on.
- Do not exempt an owed bar for any reason.
- Do not exempt a worker from a kill-all's bar because it merged.
- Do not count a row as a stop.
- Do not take the page's numbers for a kill from its own session list.
- Do not disable Kill all, or its confirm, because of a count or a running request.
- Do not let an unfinished kill claim that no worker was found or none runs.
- Do not move the unknown-id refusal into `OrchestrationControl.pause`, and do not let a failed lookup refuse a pause.

Tests: `packages/daemon/test/kill-all-incomplete.mjs`, `packages/web/test/kill-notice.mjs`, `packages/web/e2e/fleet-kill-outcome.spec.ts`.

## Run again after a merge that touches the kill path

For whoever merges main into this card's branch, or later changes `killAllWorkers`, `sessions/service.ts` near it, the pty host's live maps or the fleet controls. A clean text merge proves nothing here.

1. `pnpm build` (it runs the web unit tests, `kill-notice.mjs` among them).
2. In `packages/daemon`, each with `node test/<name>.mjs`: `kill-all-incomplete`, `spawn-late-halt-recheck`, `paused-manager-recycle`, `paused-resume-recycle`, `pause-hold-rules`, `pause-mid-pass`, `pause-store`, `pause-survives-restart`, `cli-status-pause`, `worker-park-and-resume`, `worker-retired-cancels-wakes`, `stop-worker-cancels-gate-before-sweep`, `sweep-strays-claim-before-reap`, `worker-spawn-cap-queue`, `worker-stop-reap`, `csrf-rebind`, `trust-tier`, `pty-hard-stop-win32-no-stale-pid-kill`.
3. `pnpm --filter @loom/daemon guards`, then every file in `CHANGED_TS_TEXT_SCANNER_REPO_PATHS` (import the list from the built `dist/git/worktrees.js`).
4. `pnpm --filter @loom/web test:e2e fleet-kill-outcome atlas-fleet-controls`.
5. Read by eye in `killAllWorkers`: no database call and no `await` before the stops, or between the stops and the bars; anything main added there breaks that.

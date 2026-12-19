# acc6c907 — `POST /api/orchestration/kill`: the global pause first, then the stop of every worker

Reference: this repo's own TS copy. The route is `gateway/server.ts:1161` (`{ stopped: await sessions.killAllWorkers() }`); `killAllWorkers` is
`sessions/service.ts:12966`.

## What was built

- `POST /api/orchestration/kill` (`Tier::Human`, the uniform loopback-secret guard of every `/api/*` write). The body is never read, but one the
  reference's parser refuses (malformed or empty JSON: 400; a form body: 415) is refused here by `object_body` BEFORE anything is paused or stopped. It
  then latches `PauseLatch::pause("global")`, awaits `SessionControl::kill_all_workers`, and answers `{"stopped": N}`. A gateway with no session layer
  refuses (500) rather than answering `{"stopped":0}`.
- `loom::session_stop::kill_all_workers`, behind `ResumeService`'s `SessionControl::kill_all_workers`, over the `KillHost` seam (rows, park check,
  retire, stop). One read of every unarchived worker row (`Store::session_workers_all`, the `listAllSessions` set narrowed to `role = 'worker'`).
  **Live** = the row says `live`; **parked** = a non-live row for which `Store::session_is_worker_parked` holds. Each LIVE worker is retired with
  `retire_worker_if_worker(.., "kill_all_workers")` (wakes cancelled, `worker_retired` filed) and THEN its hard stop is requested through the same
  `request_stop` the human stop uses; the parked checks and retirements come after all live workers. The answer is the number of live rows.
- A manager, the Platform Lead, a companion and a plain session are not workers and are never touched.

## Verdicts on the TS records read

| Record | Verdict |
|---|---|
| 289f2607 the pause is the FIRST statement, before any await | KEEP: `kill` latches before it awaits anything; the route test reads the latch from inside the fan-out. The record's gate-cancel and sweep half is a named gap below |
| e6277d9c a parked worker is retired by the kill, not only a live one | KEEP: the parked set is retired, never stopped (it has no process) and never counted |
| 4ee527d1 a stopped worker is retired (wakes cancelled, `worker_retired`) | KEEP: reason `kill_all_workers`, through the shared `retire_worker_if_worker` |
| service.ts:12976-12987 guard: the stop and retire walk stays synchronous before the first await, "keeps a wake tick out" | UPDATE: Rust awaits each store write, so the walk cannot be atomic; what the guard protects is kept by ORDER instead: a live worker is retired BEFORE its stop is requested. A wake that fires before the stop only nudges a still-live session; one after it finds the retirement filed and the resume refuses (`resume.rs:247`), so no wake respawns a killed worker |
| 6d484a46 the root-reap enumeration limiter (`killAllWorkers` needs no awareness of its queue) | KEEP, nothing to port: the tree reap is the registry's own stop path |
| 7b893d54 (prose: "stops, then calls pause") | OBSOLETE as prose: the code and 289f2607 pause FIRST; the record's sentence is wrong, not the code |

## Intentional deviations and named gaps

- **The one deviation: the walk continues past a failed parked read.** The reference reads `isWorkerParked` once, before any stop, and a throw there
  answers 500 with nothing stopped. Here the live workers are handled first and a failed park check is logged and skips only that worker, so such a read
  can never leave a live worker running. (Reading the rows themselves can still fail: that answers 500, with the pause latched and nothing stopped, as the
  reference's `listAllSessions` does.)
- **Parity, not a deviation: a failed retirement is logged and the walk continues** (the reference's retirement step has its own try/catch), and the worker
  is still stopped. The stop itself cannot fail in Rust (`request_stop` only asks), so there is no stop-failure path.
- **`stopped` keeps the reference's count**: every live-row worker, including one whose stop was a no-op (no engine in the registry) or whose retirement failed.
- **CLOSED by card `2f667dc3`, for every start path that reaches a claim: the resume paths, the wakes, the crash watcher AND the fresh worker start**
  (`POST /api/agents/:id/sessions`, which flips its row live and awaits before its claim). A worker whose start is in flight is swept from the registry and
  stopped, and a start decided before the kill is refused at its claim and its worker retired
  (`docs/decisions/2f667dc3-kill-all-stops-a-worker-whose-start-is-in-flight.md`). Still open, carded: the scheduler's manager start (a kill never stops a manager).
- **GAP, card `07749707`: the gate cancel and the worktree stray sweep are not ported.** The reference awaits `cancelWorkerGateThenSweep` for every live
  worker (cancel the worker's own self-check gate, bounded wait, then sweep its worktree for stray processes). Rust has no worker self-check gate and no
  worktree sweep (grep at `d7a55580e` finds neither). The card is deferred until one of them exists; when it does, `kill_workers_with` is where the
  call goes, after the retirements, awaited for the live workers only.
- **GAP (P8-7): the judge scenarios `orchestration-pause-resume-kill` and `worker-kill-route-retires-a-parked-worker-...` are not run against the Rust binary.**
  They mount the orchestration MCP and spawn workers, which Rust does not have yet. The kill is proved by the gateway and `loom` tests and their
  mutants (`judge/runs/acc6c907/README.md`) until those exist.
- **Not carried: the kickoff-confirm and report-nudge timers** a TS `retireWorkerSession` also clears; this build does not have them yet (the same
  obligation as `docs/decisions/7fe8ff98-session-stop-route.md`).
- **The kill itself is not awaited**, as in the reference: each stop is requested right after its worker's retirement and runs on a tracked task, so a worker's
  process may still be ending when the route answers. The daemon's own shutdown waits for these tasks.

## Do not

- Do not move the pause after the stop or after any await of the route.
- Do not request a live worker's stop before its retirement is filed: a wake tick between the two respawns the worker.
- Do not let a failed read or retirement of one worker end the walk, and do not read the parked set before the live workers are handled.
- Do not filter the walk on `process_state = 'live'` alone: a parked worker's wake would resume it after the owner's emergency stop.
- Do not duplicate the stop or the retirement: `request_stop` and `retire_worker_if_worker` are the human stop's own.
- Do not stop a non-worker (a manager, the Lead, a companion).

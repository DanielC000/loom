# fac2ad30: named jobs on a compute host (cluster card 2)

What card 2 of `docs/design/loom-cluster.md` built, and the choices the design left open. Builds on `0e742b2a-ssh-compute-hosts.md`; read that first.

## What exists

- `hosts/jobs.ts`: job validation, `defineJob` / `removeJob` (the ONLY writers of `host_jobs`), `bindJobArgs` (pure arg validation), `buildJobCommand` (the one place a command string is assembled), `jobCatalog`, and `JobRunRegistry` (start / await / cancel, in memory).
- Table `host_jobs` (host id + name unique). Per-project enablement is a third `project_host_settings` role, `jobs`, set the same way as `extra-leg` / `offload` (human REST or the Lead's `project_host_configure`, confirm-first for the Lead).
- Writers: human REST `PUT /api/hosts/:id/jobs`, `DELETE /api/hosts/:id/jobs/:name` (Tier 0), and the Platform Lead's `host_job_define` / `host_job_remove` / `host_job_list`.
- Worker surface (`role:"worker"` only): `job_list`, `job_run`, `job_result`, `job_cancel`. No manager, assistant, setup, auditor or core-tasks tool.
- A run is `runOnHost` + `HostLanes` unchanged: same pinned streaming ssh runner, same committed-sha archive, same exit-marker verdict, same scrubber, same per-host lane cap. Nothing parallel was added.

## Decisions

1. **The command text comes only from the job definition.** A worker passes a job NAME, an optional host NAME and integers. `bindJobArgs` refuses an unknown job, an undeclared arg, a string, a float, `NaN`, an out-of-range value and a missing required arg before any command is built. The declared integers reach the job as `LOOM_ARG_<NAME>=<digits>` assignments prepended to the human-authored text (`buildJobCommand`, which re-asserts each rendered value matches `-?\d{1,10}`). No agent-supplied string is ever interpolated.
2. **Args are env assignments, not template substitution.** The definition author quotes `"$LOOM_ARG_X"` themselves; there is no placeholder syntax for an agent value to escape from.
3. **A job runs the worker's COMMITTED branch tip** (like an offloaded self-check): uncommitted files are never sent, and an unresolvable tip refuses the run.
4. **Waiting is bounded.** `job_run` waits up to 90 s, then returns `state:"running"` with an opId; `job_result` waits again. Results live in process memory (cap 200); a daemon restart forgets an in-flight run and the audit trail keeps the outcome. At most 2 running jobs per worker session.
5. **Audit:** two `host_job_run` events per run, `phase:"started"` (before anything is sent) then `phase:"finished"` with outcome/duration/scrubbed tail. The kind is in `DURABLE_AUDIT_EVENT_KINDS`. Detail carries the validated integer args and never the command text.
6. **Logs:** scrubbed by the existing `hosts/scrub.ts` on receipt (inside `runOnHost`), spilled to the gate-spill dir, tail returned; the result says the output is untrusted data. A non-pass (`host-lost`, `host-busy`, `timeout`, `unverified`, `refused`, `cancelled`) is never a success.
7. **`job_list` never shows the command text** to the worker: it is not needed to call a job and it keeps the table's content out of agent context.
8. **The per-worker cap is reserved synchronously.** `JobRunRegistry.start` inserts the run into its table before the first `await` (the tip resolve) and releases it on every refusal path, so parallel `job_run` calls cannot all pass the cap.
9. **A worker session that ends cancels its jobs.** `SessionService.onPtyExit` (the one point every pty death reaches: stop, auto-retire, recycle's hard-stop, merge finalize) calls `JobRunRegistry.cancelSession`, which uses the same lane cancel as `job_cancel` (process-group kill for a running job, withdrawal for a queued one). Each run's `finished` audit row records outcome `cancelled` with the reason. A start still resolving its tip when the session ends is refused when it resumes. Parking stops the pty and so would cancel the jobs, therefore `parkRefusal` (both `park_me` and `worker_park`) refuses with `job-running` while the session has a running or queued job: parking is refused while a job runs; stopping or recycling cancels running jobs.
10. **Lane priority: a merge extra-leg is admitted ahead of queued worker-tier ops** (named jobs and offloaded self-checks) on the same host, FIFO within each tier, mirroring the gate semaphore's merge-before-worker tiering (`HostLanes.runExclusive` `priority:"high"`). A run already holding a lane is never preempted. A steady stream of merge legs can hold queued jobs off indefinitely on a host whose lane count is at or below the concurrent merges; this is bounded by `maxConcurrentGates` and accepted.
11. **A result names its code:** `job_run` / `job_result` return `sha` (the committed tip the job ran) and `shaIsCurrentTip` (whether the worker's branch tip, read when the result is fetched, is still that sha), so a result for superseded code is visible as such.
12. **A manager can cancel a worker's job through `gate_cancel`** (it finds host ops by id); a job shows there as gateType `worker`. That label is kept; both tool descriptions say so.

## Do not

- Do not add any tool, REST body field or config key on a project-agent surface that creates, edits or deletes a job, or that takes a command, a path, a shell string or a free-form arg. `hosts-trust-boundary.mjs` sweeps every non-Lead router for job-writer names and asserts the worker's job tools are exactly the four above.
- Do not add a string/array arg type. A new arg kind needs its own bounds-checked renderer and its own decision.
- Do not build a second ssh runner, scrubber or lane lock for jobs; extend `runOnHost` / `HostLanes`.
- Do not let a job run satisfy the local merge gate or be listed as a `gate_history` row.
- Do not put the job command text into an event row, a worker-visible tool result or a log line.

## Not covered (named)

- No Settings UI for the job table yet (REST and the Lead's tools exist); card 2's DoD does not require it, and a human can define jobs through the Lead.
- Real-Linux execution of a named job end to end was not run here; the daemon-side path is exercised against the same ssh fixture card 1's `hosts-remote-run.mjs` uses (see the test header for what it does and does not cover).

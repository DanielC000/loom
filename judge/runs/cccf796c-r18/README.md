# Card cccf796c, DB B1 round 18: run records

Round file `judge/traceability/b1-db-round18.tsv` (5 rows), scenarios `b1-db-r18-scheduler.mjs` (1), `b1-db-r18-strand.mjs` (2), `b1-db-r18-budget.mjs` (3), `b1-db-r18-reconcile.mjs` (1), helper `judge/lib/scheduler-budget.mjs`, mutants `judge/mutants/db-r18-mutants.mjs` (m3946-m3961, m3963-m3966, m3968-m3975, m4046, m4047 registered: 30; m3962 and m3967 are recorded survivors, not registered).

## Round-17 premise refuted
The scheduler-fire-failed L95 (auditor path) is NOT reachable through human REST: `POST /api/schedules` stamps `createdBy: "human"` (gateway/server.ts:1548), the Scheduler passes `spawnHumanAuthorized` from it (scheduler.ts:253) and `startAuditor` skips the grant-carryover check for it. The path is reached by a schedule the agent surface made: the Platform Lead's `schedule_create` (mcp/platform.ts:3501, `createdBy: "agent"`). The scenario uses that and keeps a human-REST twin as the control (it fires).

## Development runs (Windows)
- `sched-first.txt`: the auditor scenario green on the first run (its line endings were rewritten to CRLF by `working-tree-eol-guard.mjs --fix`, content unchanged).
- `strand-first.txt`: RED (the predecessor was resumed while SessionStart was still withheld, so the nudge never arrived: the scenario now lifts the withholding before the SIGKILL). `strand-second.txt`: RED, same cause with a better diagnostic. `strand-third.txt`: 2/2 green.
- `budget-first.txt`: 4/6 (the events come newest first, and a restarted daemon has no manager session to count). `budget-second.txt`: those two green. `budget-third.txt`: 4/4 green after the event waits became soft and the fire, stamp and shared-budget assertions were added.

## Mutants (Windows, rule 3, `--log-dir`)
- `mut-sched.txt` (+ `mut-sched/`): m3946-m3955, 10/10 killed by assertion.
- `mut-strand.txt` (+ `mut-strand/`) and `mut-rest.txt` (+ `mut-rest/`): first passes on earlier scenario texts. They hold the two survivors: m3967 (`mut-strand/mutant-m3967-...txt`) and m3962 (`mut-rest/mutant-m3962-...txt`), whose exact texts and causes are in `judge/traceability/gaps-round4.tsv` (mutually redundant; their combination is registered as m4047); m3962's first try (an empty replacement) made the dist unparseable, crashed the daemon and is not a kill (log removed). m3963 survived on the first scenario text and is killed after its check was added (`mut-final`).
- `mut-final.txt` (+ `mut-final/`): the final scenario texts, m3956-m3961, m3963-m3966, m3968-m3975: 18/18 killed by assertion, rule-3 confirmed.

## Linux (WSL2 Ubuntu 22.04, git 2.34.1, node 22.22.1, pnpm 10.6.4)
- A new tree `~/cccf796c-r18/t-1` from `git -c core.autocrlf=false -c core.eol=lf archive f6c6f4a2f`, `pnpm install --frozen-lockfile` and `pnpm build` (exit 0). `linux/setup-info.txt`: 7 text files with CR (install.ps1 and six spikes .bin). `linux/tree-compare.txt`: 12401 of 12402 indexed blobs equal the tip's, install.ps1 differs (pinned `eol=crlf`).
- `linux/sc-1.txt`: all 8 scenarios of the round green. `linux/mut-1.txt` to `mut-4.txt` (7, 8, 7, 6) with `linux/mut/`: all 28 registered mutants killed, rule-3 confirmed. Every log starts with the RAM line and ends with `EXIT=`.
- Not run on Linux: nothing in this round needs git >= 2.38; the carried git >= 2.38 legs (ff-unverified and batch rows) were NOT run: this host's WSL has git 2.34.1, a host skip.

## Fix round (review 1d42a149)
- The budget scenario's last check now also asserts the third manager's deferral, so it can no longer pass with no later pass. m4046 (the scheduler reads the due schedules of one pass only) is killed by that check, rule-3 confirmed, as is m3971 and the combined m3962+m3967 removal m4047. Windows: `budget-fix-win.txt` (3/3 green), `mut-fix-win.txt` + `mut-fix-win/` (3/3 killed). Linux: a fresh LF tree `~/cccf796c-r18/t-2` (`linux2/tree-info.txt`: tree sha and CR count 7), `linux2/budget.txt` (3/3 green), `linux2/mut.txt` + `linux2/mut/` (3/3 killed). `chk-*.txt` are the map-b1, build-matrix, check-row-notes, check-label-length and check-finds runs after the forward-merge of rust-port (all EXIT=0).

## Not covered
- Carried items not worked this round: A3 and A6-H of recycle-manager-halted-successor-dies, first-sight sections A and B, the nudge dedupe's later-enqueue case, K1/K3-K5, the git >= 2.38 Linux legs, m3823/m3824.
- A restart over a predecessor that was ALREADY exited (the platform lead's atomic handoff, TS section E) is not built, which is why m3967 survives.
- The lost-settle row accounts only sections B and F; sections A, C, D, E, G, H, I, J, K, L and M are Not asserted with reasons in the row.

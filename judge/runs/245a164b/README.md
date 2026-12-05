# Card 245a164b: two judge scenarios red in the full gated run, green alone

Gated landing 96b1c77c: 902/904 green. Both scenarios are green alone twice on rust-port (79661e40), so each is cross-scenario interference, not a daemon bug.

## Failure 2: rest-orchestration-events-read-filters-by-kind-...

Cause: an `S()` scenario on the shared daemon read `?kinds=spawn_worker` and asserted exactly its own two rows; the shared daemon holds every earlier scenario's spawns (the route's page cap is 200, the gate saw 200).
Fix: `own()`, so the daemon holds only this scenario's two managers. The assertion is unchanged (exact length, kinds and manager ids across every manager).
Proof (same loaded context: `--filter rest-worker-report-done-moves-the-card,rest-orchestration-events-read-filters`):
- old `S()` scenario: RED, `loaded-red-old-scenario.txt` (got 3 spawn rows, expected 2).
- fixed: GREEN, `loaded-green-fixed.txt`.

## Failure 1: pty-assistant-session-runs-in-the-project-repo-...

Cause: `promptsOf(id)` matched prompt events by pid alone. An OS pid is reused within one daemon's life, so a later engine that gets a dead engine's pid was credited with all of that earlier engine's prompts. The expected 1 / got 4 is that signature.
Evidence (not inference):
- 4 of 50 fake-engine logs left on the host (small, 180-250 events each) carry a pid with two boot records. One of them has 5 prompts by the first engine before the second boot; replaying that log, the old `promptsOf` gives the second session 6 prompts and the fixed one 1.
- `judge/tools/engine-events-selftest.mjs` (control line: pid-only matching returns `a1,a2,a3,b1` for the reusing session) is wired into the pre-run tools.
- The failing run's own fake log was deleted with its temp home, so its 3 extra prompts were not dumped. Not reproduced on demand: pid reuse cannot be forced, and a solo run plus a run with the preceding shard neighbours were green with the dump in place (the engine's only prompt was the companion brief).
- Not the watcher nudges or erase/redelivery theory: the resumed engine in the instrumented loaded run received no prompt at all after resume.
Fix: `judge/lib/engine-events.mjs` `promptsOfSession` attributes a prompt to the latest boot of its pid before it. `Context.promptsOf` uses it.
No-regression run under load, not proof the fix works: `loaded-green-fixed.txt` (assistant scenario after a worker-spawning neighbour and the events scenario, one shared daemon) had 0 reused pids, so the pid-reuse path was never exercised there; only the selftest's pid-reuse case and the log replay above exercise it.

## Fake engine that outlived the daemon's stop (shard 1, ~line 360)
Printed right after `db-schedule-name-migrates-...` and `db-landing-writes-one-merge-landing-started-...` completed; the log names no scenario and the shards interleave, so it was not attributed.

## Same classes elsewhere (listed here, since routed through per-boot readers by card f416ae81: `judge/runs/f416ae81/`)
- Pid-only event matching (same reuse exposure): `judge/lib/companion.mjs:25`, `judge/lib/drain.mjs:9,11`, `judge/lib/never-started.mjs:20`, `judge/scenarios/b1-pty-r3-drain.mjs:45`, `judge/scenarios/b1-db-r5-busy.mjs:24`, `judge/scenarios/b1-mcp-r5-board.mjs:83`, `judge/scenarios/b1-mcp-r8-companion-rig.mjs:13,19`, `judge/lib/runner.mjs` `engineTimeline`, `judge/scenarios/sessions.mjs:82`.
- Unfiltered global `fakeEvents()` prompt counts on the shared daemon: `judge/scenarios/sessions.mjs:127-128` (`judge-ping` filter, no pid scope).
- Shared-daemon kinds reads that are not filtered to the scenario's own sessions: none found. Every other `S()` reader filters by its own session or card id, or is `own()`.

## Diagnosis round: gated run 21476058 (899/904), five NEW reds that all passed in 96b1c77c

Both scenarios this card fixed now pass. Verdict per failure (evidence in the files named here):

| # | scenario | what timed out | uses `promptsOf`? | verdict |
|---|----------|----------------|-------------------|---------|
| 1 | companion-session-state-scope-and-order | `Ctx.session` ready (20 s default `waitFor`) | no | flake (stall) |
| 2 | mcp-column-changes-through-every-config-surface-... | `Ctx.startSession` engine booted (20 s) | no | flake (stall) |
| 3 | main-moved-outside-loom-two-ledger-hops-... | `Ctx.idle` kickoff (40 s) | yes, but cannot cause it | flake (stall); first-boot events unrecoverable |
| 4 | pty-worker-context-over-the-warn-floor-... | `Ctx.session` ready (20 s) | no | flake (stall) |
| 5 | persist-crash-keeps-session-resumable | daemon exited code 1 at start, 1.3 s in | no | unknown startup failure, not `promptsOf` |

Solo runs (`solo-*.txt`): each of the 5 scenarios green x2 on this branch and x2 on mainline 79661e40, 20/20. Mainline runs used mainline's `judge/` against this worktree's `packages/daemon/dist` (the branch diff is judge-only, `git diff --stat 79661e40 HEAD`). Durations match branch vs mainline within 1%. Free RAM before every run was >= 6.1 GB (floor 2.5 GB).
Failure 3 shard neighbours (`neighbours-branch-{1,2}.txt`, shard 0 order, the 4 scenarios before it plus itself): 5/5 green x2. Dumps `promptsof-old-vs-new-run{1,2}.jsonl` hold 12 `idle` calls: old (pid-only) and new (per-boot) counts are equal in all 12 (1 or 2 prompts, 1 boot). `preload-dump.mjs.txt` is the scratch preload that wrote them; `run1.sh.txt` is the run loop.

Where `promptsOf` is used: `runner.mjs` `Ctx.promptsOf` (line 143) is read by `Ctx.idle` (the wait predicate `promptsOf(id).length >= 1 && busy === false`, and its failure message) and by scenario/lib waits. `Ctx.session` (line 111, waits on the session row's `engineSessionId` + `reachedReadyAt`) and `Ctx.startSession` (line 124, waits on `bootOf`, a boot-record read) do not call it, so failures 1, 2, 4 cannot involve it.

Failure 3, why the per-boot rule cannot be the cause: the new count is a subset of the old one, and it drops a prompt only when a different session's boot record with the SAME pid precedes it, which needs two live processes with one pid. The failure's own `engineTimeline` reads by pid only (no `promptsOf`): `firstPrompt=never`, and that pid's whole log was 3 events (`boot`, `hook-start:SessionStart`, `hook:SessionStart`), so the engine of the latest boot never received the kickoff and its pid was not reused. `boots=2` with `sinceBootMs=4572` of a 40 s wait means the second boot started ~35 s into the wait, i.e. the daemon restarted a worker whose kickoff had not landed. Unknown: what the FIRST boot received (the failing run's fake log was deleted with its temp home).

Normal timings measured on this branch (solo, `Ctx` wrapper): `startSession` 0.3-1.2 s, `session` ready 4.5-5.5 s, `idle` 4.5 s or 17.7 s. The reds waited 20 s for a step that takes ~5 s.

Load signature in 21476058 vs 96b1c77c (902 scenarios timed in both): total scenario time 23,008,803 ms vs 23,208,014 ms (0.99x); exactly 1 scenario was >1.3x and >3 s slower, and it is failure 2 itself (its own 20 s timeout). The gate log has no timestamps. The reds sit at log lines 303, 676, 743, 818 (shard 0) and 1103 (shard 1), spread over the run, not clustered, and no slow neighbours precede them. So: isolated single-session stalls, not a sustained slow period.

Not run: a full judge pass (not asked for); the five failures were not reproduced, so a flake verdict is by exclusion and by the timing above, not by reproduction.

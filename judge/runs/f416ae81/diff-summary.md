# Card f416ae81: old (pid-keyed) vs new (per-boot) results at every routed call

Method: `old-vs-new-preload.mjs.txt` wrapped `Ctx.eventsOf`, `eventsOfBoot`, `promptsOf`, `bootOf`, `bootCount`; at each call it froze one snapshot of the fake log, computed the previous pid-keyed result and the new one from it, and counted the calls where they differ (compared as the full raw result, so any caller-side filter sees the same). Source (`judge/**`) carried no instrumentation. Run on commit 69efd667 against this worktree's built daemon, solo `--filter`, free RAM >= 3.2 GB before each run.
Runs: 1 = 11 scenarios (120 checks), 2 = 4 scenarios (147 checks), 3 = 4 scenarios (37 checks); all green, exit 0.
Result: `differing=0` at every site that ran. Every run had 0 reused pids (`reuseLogCalls=0`), so this shows the per-boot readers change nothing on ordinary logs; the pid-reuse case is `judge/tools/engine-events-selftest.mjs` plus `instrument-control.txt` (the same comparison on a reused-pid log does differ).
Not exercised by these runs: `Ctx.engineTimeline` (failure path only), `start-retries.mjs` `externalKill` (only on an outside kill).
Behaviour change, not covered by the zero-diff runs above: `externalKill` now reads the booted engine's own events via `eventsOfBoot`, so a LATER engine of another session that reused the pid and ended on its own no longer counts as this engine's self-end; the start is retried (it used to be refused as a self-end). `start-retries-selftest.mjs` has a case for it (our boot, another session's boot reusing the pid, that engine's `engine-exit`) and a control (our own exit before the reuse is still a self-end); with `eventsOfBoot`'s next-boot break removed the selftest fails on that case (exit 1), restored it passes.
Also routed in the fix round: `b1-pty-r5-context.mjs` erase-byte count (`stdin-raw` events of the manager's latest boot only, at log index >= the pre-sleep mark), `seq-board.mjs:301` and `e2e-terminal-ws.mjs:44` (`bootsOfSession`).

Columns: site, calls, calls where old != new, calls made with a reused pid in the log.

## run 1
judge/lib/companion.mjs:17 bootOf	calls=8	differing=0	reuseLogCalls=0
judge/lib/companion.mjs:18 bootOf	calls=3	differing=0	reuseLogCalls=0
judge/lib/companion.mjs:25 bootOf	calls=81	differing=0	reuseLogCalls=0
judge/lib/companion.mjs:25 eventsOfBoot	calls=81	differing=0	reuseLogCalls=0
judge/lib/drain.mjs:17 promptsOf	calls=102	differing=0	reuseLogCalls=0
judge/lib/drain.mjs:18 promptsOf	calls=2	differing=0	reuseLogCalls=0
judge/lib/drain.mjs:8 bootOf	calls=4	differing=0	reuseLogCalls=0
judge/lib/drain.mjs:9 eventsOfBoot	calls=20	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:144 bootOf	calls=33	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:145 bootOf	calls=10	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:178 bootCount	calls=6	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:178 bootOf	calls=3	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:189 promptsOf	calls=1184	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:225 bootOf	calls=16	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:226 bootOf	calls=1	differing=0	reuseLogCalls=0
judge/scenarios/b1-db-r5-busy.mjs:18 bootOf	calls=2	differing=0	reuseLogCalls=0
judge/scenarios/b1-db-r5-busy.mjs:21 promptsOf	calls=79	differing=0	reuseLogCalls=0
judge/scenarios/b1-db-r5-busy.mjs:22 promptsOf	calls=2	differing=0	reuseLogCalls=0
judge/scenarios/b1-db-r5-busy.mjs:23 bootOf	calls=1	differing=0	reuseLogCalls=0
judge/scenarios/b1-db-r5-busy.mjs:24 eventsOfBoot	calls=3	differing=0	reuseLogCalls=0
judge/scenarios/b1-db-r5-busy.mjs:31 promptsOf	calls=61	differing=0	reuseLogCalls=0
judge/scenarios/b1-db-r5-busy.mjs:32 promptsOf	calls=1	differing=0	reuseLogCalls=0
judge/scenarios/b1-mcp-r5-board.mjs:82 eventsOf	calls=24	differing=0	reuseLogCalls=0
judge/scenarios/b1-mcp-r8-companion-rig.mjs:11 bootOf	calls=2	differing=0	reuseLogCalls=0
judge/scenarios/b1-mcp-r8-companion-rig.mjs:13 bootOf	calls=78	differing=0	reuseLogCalls=0
judge/scenarios/b1-mcp-r8-companion-rig.mjs:13 eventsOfBoot	calls=78	differing=0	reuseLogCalls=0
judge/scenarios/b1-mcp-r8-companion-rig.mjs:19 bootOf	calls=6	differing=0	reuseLogCalls=0
judge/scenarios/b1-mcp-r8-companion-rig.mjs:19 eventsOfBoot	calls=6	differing=0	reuseLogCalls=0
judge/scenarios/b1-pty-r3-drain.mjs:44 bootOf	calls=1	differing=0	reuseLogCalls=0
judge/scenarios/b1-pty-r3-drain.mjs:45 eventsOfBoot	calls=28	differing=0	reuseLogCalls=0
judge/scenarios/b1-pty-r3-drain.mjs:59 promptsOf	calls=2	differing=0	reuseLogCalls=0
judge/scenarios/b1-pty-r5-modes.mjs:22 promptsOf	calls=9	differing=0	reuseLogCalls=0
judge/scenarios/b1-pty-r5-modes.mjs:23 bootCount	calls=3	differing=0	reuseLogCalls=0
judge/scenarios/b1-pty-r5-modes.mjs:30 eventsOfBoot	calls=126	differing=0	reuseLogCalls=0
judge/scenarios/b1-pty-r5-modes.mjs:9 eventsOfBoot	calls=6	differing=0	reuseLogCalls=0
judge/scenarios/sessions.mjs:76 bootOf	calls=1	differing=0	reuseLogCalls=0
judge/scenarios/sessions.mjs:78 promptsOf	calls=1	differing=0	reuseLogCalls=0
judge/scenarios/sessions.mjs:82 eventsOfBoot	calls=1	differing=0	reuseLogCalls=0

## run 2
judge/lib/drain.mjs:8 bootOf	calls=1	differing=0	reuseLogCalls=0
judge/lib/drain.mjs:9 eventsOfBoot	calls=5	differing=0	reuseLogCalls=0
judge/lib/idle.mjs:30 promptsOf	calls=111	differing=0	reuseLogCalls=0
judge/lib/idle.mjs:31 promptsOf	calls=1	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:144 bootOf	calls=15	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:145 bootOf	calls=6	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:189 promptsOf	calls=325	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:225 bootOf	calls=6	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:226 bootOf	calls=2	differing=0	reuseLogCalls=0
judge/scenarios/b1-idle-r2-parks.mjs:141 promptsOf	calls=1	differing=0	reuseLogCalls=0
judge/scenarios/seq-board.mjs:301 eventsOf	calls=4	differing=0	reuseLogCalls=0

## run 3
judge/lib/drain.mjs:8 bootOf	calls=1	differing=0	reuseLogCalls=0
judge/lib/drain.mjs:9 eventsOfBoot	calls=5	differing=0	reuseLogCalls=0
judge/lib/never-started.mjs:20 bootOf	calls=12	differing=0	reuseLogCalls=0
judge/lib/never-started.mjs:20 eventsOfBoot	calls=12	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:144 bootOf	calls=9	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:145 bootOf	calls=3	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:189 promptsOf	calls=204	differing=0	reuseLogCalls=0
judge/lib/runner.mjs:225 bootOf	calls=2	differing=0	reuseLogCalls=0
judge/scenarios/b1-db-r8-chain.mjs:13 bootOf	calls=2	differing=0	reuseLogCalls=0
judge/scenarios/b1-db-r8-chain.mjs:16 bootOf	calls=1	differing=0	reuseLogCalls=0
judge/scenarios/b1-db-r8-chain.mjs:37 bootOf	calls=2	differing=0	reuseLogCalls=0
judge/scenarios/b1-pty-r3-drain.mjs:44 bootOf	calls=1	differing=0	reuseLogCalls=0
judge/scenarios/b1-pty-r3-drain.mjs:45 eventsOfBoot	calls=28	differing=0	reuseLogCalls=0
judge/scenarios/b1-pty-r3-drain.mjs:59 promptsOf	calls=2	differing=0	reuseLogCalls=0

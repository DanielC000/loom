# d5d5511a r1: reap-engines selftest flake

Evidence for the intermittent `reap-engines-selftest.mjs` failure ("a running pid's command line carries its arguments", actual undefined).
Windows 11, node 22.16; the WSL run is Ubuntu-22.04, node 22.22. Every judge-side run below was RAM-gated (raw KB FreePhysicalMemory >= 2621440, value recorded per run) except the two runs labelled deliberate under-load.

## Findings

1. **PowerShell read timeout is real** (`repro-idle.txt`, `repro-loaded.txt`, script `repro-cmdline.mjs`). The exact read `readCommandLine` does takes ~350 ms idle (20/20 ok). Under deliberate load (32 busy-loop burners on 16 cpus, 4 parallel readers) 11/20 reads hit the 5 s timeout (`outcome=timeout`, the child was killed), the rest took 3-5.7 s. A timeout used to be returned as `null`, indistinguishable from "no command line".
2. **A second, independent mechanism the card did not name: a time bomb in the selftest.** The "unrelated" reference pid was spawned with a 60 s lifetime and read again at the very end of a run that takes ~65-67 s on this host. When the pid has already exited the read returns `undefined` with no PowerShell involvement at all. Unmodified HEAD in a scratch copy (`selftest-before-*.txt`): 6/12 green; failures are 5x "a running pid's command line carries its arguments" (the time bomb or the timeout) and 1x "an engine whose pid now runs something else is gone" (inferred to be the timeout via `engineGone`, not instrumented).
3. **Reaper path** (`judge/lib/teardown.mjs`, before the fix): `pidReused` treated an unreadable command line as "no proof, so ours", and `reapEngines` then killed the pid after the bound. A timed-out read therefore did not leak engines; it risked a wrong kill when both the command-line read and the creation-time read failed for a recycled pid. After the fix an unread command line is still reported as stuck (the scenario fails visibly) but is never killed (`NOT KILLED: identity unverified` in the detail line).

## Fix

- `readCommandLineOnce` returns `{cmd, why}` (`timed out`, `query failed`, `gone or empty`); `readCommandLineDetailed` retries only the first two, bounded at 3 attempts, logging each reason; `readCommandLine` keeps its old return shape.
- `reapEngines` kills only a pid whose command line was read and names this run's engine.
- The selftest's reference pid now lives 600 s (the `finally` kills it) and its final assertion prints the read's reason. New checks force the timeout through the `once` seam and a 1 ms real read.

## Pass rates (selftest alone, RAM-gated)

| tree | runs | green |
| --- | --- | --- |
| before (HEAD 04eb0dbe+, scratch copy) | 12 (`selftest-before-a/b.txt`) | 6 |
| after (fix commit, scratch copy) | 12 (`selftest-after-a/b.txt`) | 12 |

`negative-controls.txt`: retry set to 1 attempt fails "a read that times out twice and then succeeds returns its command line"; killing on an unverified identity fails "but is not killed on an unread command line". Both restored and verified identical.

## Not covered / named gaps

- `selftest-after-under-load.txt` (deliberate, 24 burners, started at 2540740 KB free): the fixed selftest failed an unrelated timing control, "(control) the engines with no followable daemon are running when first looked at". Not compared against the baseline under the same load; the selftest is not load-proof beyond the two mechanisms fixed here.
- Time cost: the retries raise the worst case per live pid from ~10 s to ~20 s (3 x 5 s read + a 5 s inspect), serial in both reap loops and in each `engineGone` poll. Costs time, not a red.
- Open, carded as a follow-up: a creation-time second proof that re-allows the kill (`inspect(pid)` `created <= bootAt`, strict); making `realEngine`/`nodeChildOf` load-tolerant (the under-load control red above is pre-existing there).
- Round 2: `classifyCommandLineRead` is the one classifier; on win32 a non-zero exit is "query failed" (retried), Linux `ps` non-zero + empty stays "gone or empty".
- `inspectPid` (the creation-time fallback) still has a single 5 s PowerShell read with no retry; with the no-kill rule above a failure there is now safe, only noisier.
- Linux: the read is `ps` (fast, no PowerShell) but the 60 s lifetime time bomb applied there too. One WSL run of the fixed tip printed `reap-engines-selftest OK` in 46 s; its log was not saved (a second run was refused by the RAM gate), so it is a single unlogged observation. No Linux before-run was done.
- No full judge, no `run_gate`.

## Round 2 (win32 non-zero exit, docstrings)

- Windows selftest 5/5 green, 69-70 s each, RAM-gated (`selftest-after-r2.txt`); negative control (win32 mapping reverted) fails "win32: a PowerShell run that exits non-zero is a failed query" (`negative-controls-r2.txt`); static checks in `static-checks-r2.txt`.
- WSL Ubuntu-22.04 (node 22.22.1), new LF tree from `git archive` at d9388eca, one run: `reap-engines-selftest OK`, 46 s, log at `~/d5d5511a-r2/wsl-selftest.txt` inside WSL (not copied into the repo), started at 2975260 KB free.

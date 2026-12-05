# feed059c r1: strict creation-time kill proof and a load-tolerant reap selftest

Windows 11, node 22.16, 16 CPUs. Logs are written by `load-run.mjs` (never hand-edited; the EOL guard `--fix` only normalised line endings). Normal runs are RAM-gated (raw KB FreePhysicalMemory >= 2621440, recorded in each log); `*-load-*` runs are DELIBERATE under-load runs with 24 `for(;;){}` node burners started and killed by captured pid (every log ends `burners left alive=0`).

## Item 1: second kill proof (`killProof`, `judge/lib/teardown.mjs`)
A stuck pid whose own command-line read failed is killed only if the one `inspect(pid)` result already taken for `describePid` proves it: a readable `cmd` naming this run's engine, or, with no `cmd` and on win32 ONLY, `created <= bootAt` (strict, no margin). POSIX has no time proof (round 2, reviewer MAJOR): `procStartMs` reads up to ~1 s early (whole-second btime, floored ticks), so a pid recycled within that second would pass; an unproven POSIX pid stays stuck and un-killed. Unknown `created` or `bootAt` is not killed. A readable `cmd` that is NOT this run's engine is never killed, even if `created <= bootAt` (a deviation from the card text, which did not say: a readable foreign command line is direct evidence against the pid).
New selftest cases: named inspected cmd killed; foreign cmd not; created = boot - 1 and = boot killed; boot + 1, +1999, +2000, +2001 not killed; unknown created not; no boot record not; the detail line says `NOT KILLED` exactly when no proof held.
Negative controls (each restored and byte-compared): `negative-control-margin-mutant.txt` (kill up to bootMs + margin) fails "an unread pid created 1 ms after the boot is never killed"; `negative-control-unknown-mutant.txt` (`!(created > bootMs)`, kills on unknown) fails the pre-existing unverified case ("is not killed when neither the command line nor the creation time could be read"), which fires before the new unknown-created case would.
Changed existing case: the old "unverified" case passed a real `inspect`, which now (correctly) proves the pid ours; it now passes an `inspect` that cannot read, and its message says so.

## Item 2: load tolerance
Reproduced first on the tip a34ccf79's parent (a6b63eb3): `before-load-1..5.txt`, 5/5 red, 3x "the cmd shim started a node engine" and 2x "(control) the engines with no followable daemon are running when first looked at".
Cause: `nodeChildOf` was an un-timed PowerShell process-table poll (50 x 200 ms plus each query's own cost) racing the fake engine's 3 s follow grace; the control also checked the first engine only after the second engine's start had finished.
Fix: `realEngine` reads the engine pid from the `boot` record the fake engine writes to its own log (file read every 50 ms, bounded 90 s, ends early if the cmd wrapper exits); `nodeChildOf` and its PowerShell call are gone, so no PowerShell remains in the selftest. The control checks each engine at its own boot record.
After (final tip): `after-load-1..5.txt` 5/5 green under the same load (235-267 s each); `after-normal-1..5.txt` 5/5 green, 82-84 s each (free 2624104-3152684 KB).
`after-v1-load-1..3.txt`: an intermediate tree with only the boot-record lookup: 2 green, 1 red on the control above, which is why the control was moved.

## Not covered
- Linux/WSL not run: the boot-record path is win32 only (POSIX takes `k.pid`). The POSIX kill path is cmd-only, pinned by the selftest through a `platform` seam on `reapEngines`/`killProof`, not by a Linux run. Named gap.
- OPEN, POSIX follow-up: a time proof that is safe on Linux needs the fake engine to log its own `/proc/self/stat` starttime ticks in its boot record, compared tick to tick with the stuck pid's (same clock, no btime). Not built.
- Residual (win32, theoretical): a backward wall-clock step (NTP) between an engine's boot record and a recycled pid's creation could satisfy `created <= bootAt`.
- The under-load number is n=5 on one host; the control can still race if the selftest process itself is starved for more than 3 s between an engine's boot record and its `alive` check.
- The pid inside a boot record is trusted: it is the fake engine's own `process.pid`.
- No full judge, no `run_gate`.

## Round 2 (reviewer a4c8f31e: one MAJOR, one MINOR)
- MAJOR: `killProof` takes a `platform` (default `process.platform`; `reapEngines` passes it through): the creation-time proof is win32 only. New selftest cases: linux + `created <= boot` + no cmd NOT killed (detail says NOT KILLED); linux + a cmd naming the engine killed. Negative control `negative-control-posix-time-proof-mutant.txt`: with `platform === "win32" &&` removed from `killProof`, the selftest fails at the POSIX case (`actual [true,true]`, `expected [true,false]`); restored and byte-compared. (One earlier attempt was REFUSED by the RAM gate and its log deleted.) `procStartMs`'s docstring no longer claims the recycled margin absorbs its error.
- MINOR: `bootedEngine` claims boot records by position in the shared log, not by pid, so a recycled pid cannot hide a later engine's record.
- Normal RAM-gated runs: `r2-normal-1..5.txt`, 5/5 green, 86-87 s each (free 2783440-3878532 KB).
- No under-load burst this round: free RAM sat within ~0.5 GB of the floor in the earlier polling and CPU was not sampled, so the burst precondition was not shown. Skipped.

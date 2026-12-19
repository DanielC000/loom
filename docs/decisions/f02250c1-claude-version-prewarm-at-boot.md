# f02250c1: the claude version prewarm at boot, and its stop (P8-5 chain)

Wires `SpawnSources` prewarm (built by `310e1572`) into the Rust boot and closes the carry-overs of that card's fix-range review. Reference (this tree's copy): `index.ts:1183` (`prewarmClaudeVersionAsync()`), `orchestration/usage-status.ts:93-129`. Files: `crates/loom/src/{main,boot}.rs`, `spawn/{claude_version,sources}.rs`, `docs/boot-order.md`.

## What it does

- `main` calls `SpawnSources::start_prewarm` right after `start::build`. It spawns the probe on a task of its own and returns a `PrewarmTask`; boot never awaits it. Once per boot, no cadence of its own (TS: `index.ts:1183` once; see the second TS writer below).
- The task holds the version cache and the environment, never the store, so a probe still running cannot keep the store open.
- (a) `taskkill_path` returns a path only when `SystemRoot` is present and absolute, written out as `is_windows_absolute` to equal `Path::is_absolute` on Windows: a drive and a separator, or a UNC prefix with a non-empty server AND share. `C:`, `C:Windows`, `\Windows`, `Windows`, `\\server`, `\\`, `//`, `\/srv` and an empty value give `None` plus a warning that never prints the value. With `SystemRoot` rejected a timeout or cancel kills only `cmd.exe` and orphans the node a `claude.cmd` started (the TS shim spawned node itself, so killing it killed node).
- (b) The stop runs `PrewarmTask::stop(STOP_BOUND)` (8 s: room over the 5 s tree kill) beside the session ends and the store close (`tokio::join!`; the task holds no store): it sends a cancel the probe selects on, and the probe then takes its normal `stop` path (tree kill bounded by `TREE_KILL_TIMEOUT`, then kill and reap). The wait is bounded; only after the bound is the task aborted.

## Verdicts on the TS records

- KEEP: the cache holds only a version the probe read (TS: `if (v) cachedClaudeVersion = v`), and a failure warns and leaves it empty so `-n` is off for that spawn.
- KEEP: not on the spawn hot path (`getCachedClaudeVersion` reads only).
- OBSOLETE: the TS `winCmdShimSpawnTarget` / decision `8ddd12c6` workaround (spawn node plus the shim's entry script because `execFile` refuses a `.cmd`, CVE-2024-27980). Rust runs the `.cmd` through `tokio::process`, which applies the std mitigation; the tree kill is what covers the `cmd.exe` wrapper, and a test pins it.
- UPDATE: TS `resolveExecutable` ran synchronously at boot; Rust resolves on the blocking pool (`resolve_claude_bin` wraps the `PATH` scan in `spawn_blocking`, verified for this card).

## Deviations from TS

- The prewarm starts after the listener is bound (TS before, `index.ts:1183` vs `:1302`). Rust builds the start context in `main`. Invisible: the probe is off the spawn path.
- **TS has a second writer of the same cache:** `usage-status.ts:67-78` `claudeVersion()`, called by `UsageStatusPoller.pollOnce` (`:292`) only when OAuth credentials exist. While the cache is empty it re-probes with `execSync` on each poll, and on a failure it caches `PINNED_VERSION_FALLBACK` (2.1.162), which is below `MIN_SESSION_NAME_VERSION` (2.1.196, `session-name.ts:23`), so it has no `-n` effect. Rust has no usage poller yet: the P8-9 port must write the SAME `ClaudeVersion` cache (never a second one), so "no cadence" holds for the boot prewarm only.
- TS has no stop handling for an in-flight probe (`execFile` with an 8 s timeout, killed by the OS when the process exits). Rust cancels it at stop.

## Residuals (named, not fixed)

- A panic, the runtime cut at `EXIT_BOUND` before the cancel completes, and a second stop request during the wait take the drop path, which kills only the probe's direct child: a `claude.cmd`'s node can then outlive the daemon. A hard kill (`TerminateProcess`, SIGKILL) runs no destructors, so `kill_on_drop` never fires and even the direct child survives, as in TS. The window is the 8 s probe at boot.
- After `STOP_BOUND` the task is aborted, which is the same drop path.
- `resolve_claude_bin`'s `spawn_blocking` scan is not cancelled by the stop; it is a few stats, and the runtime exit bound covers it.

## Do not

- Do not await the prewarm on the boot path, and do not start it from `start::build`: every test and tool that builds a start context would then probe the real claude.
- Do not stop a probe by aborting its task alone: that kills only the direct child.
- Do not hold the store (or a `SpawnSources`) in the prewarm task.
- Do not accept a relative or drive-relative `SystemRoot` for the tree kill, and do not log its value.
- Do not add a cadence without a recorded reason (TS has none).

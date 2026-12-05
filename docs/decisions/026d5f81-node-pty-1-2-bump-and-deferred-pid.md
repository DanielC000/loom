# 026d5f81 — node-pty 1.2.0-beta.18, and a pid that is only known after spawn()

## Narrative

The TS daemon exited with 0xC0000005 (STATUS_ACCESS_VIOLATION) on Windows in node-pty's ConPTY kill path. The stack in the judge logs (`conpty_console_list_agent.js:13`) is a red herring: the forked console-list agent throwing `AttachConsole failed` inherits the daemon's stderr, and it printed ~280 times per run in this card's own churn repro, including in runs that exited 0. The daemon's exit code is a separate fault inside the daemon process: node-pty 1.1.0's `conpty.cc` keeps one unlocked global `ptyHandles` vector that a per-session exit-watcher thread erases from while the main thread reads it in `PtyKill`/connect (upstream node-pty#921, fixed by #922, first in 1.2.0-beta.13). No JS-side mitigation exists, because the racing thread is native and invisible to JS.

Fix: pin node-pty at `1.2.0-beta.18` (exact) and re-author the pnpm patch as `patches/node-pty@1.2.0-beta.18.patch` (the DLL-kill conout-worker dispose-on-`end`/`close` fix; still absent upstream). No deterministic RED exists (about 9000 clean churn cycles on 1.1.0 on this host), so the regression guards are the version floor and the deferred-pid tests, plus a GREEN churn smoke.

The bump brings a behaviour change Loom had to absorb. node-pty >= 1.2 defers the win32 ConPTY connect until the conout worker is ready, so `pty.pid` is `0` right after `spawn()`:

- `readPtyPid` is the only reader of `pty.pid` and returns `null` for a non-positive pid; `Live.pid`/`CodexLive.pid` are `number | null`; `PtyHost.pidOf` backfills it once (first output, any later accessor call, or the exit handler) and arms the root-identity capture at that moment, against a baseline of "when the pid became known" (the root is created AFTER `spawn()`, so `startedAt + slack` would reject every real root).
- A kill before the pid is known is deferred by node-pty itself until the shell is live, so the delayed root-verify resolves the pid when its timer fires and skips when none ever arrived.
- A launch failure (`CreateProcess` error) is now an async `exit` with no pid ever reported instead of a synchronous `createPty` throw. `PtyHostEvents.onExit` carries `spawnFailed: true` for it and `index.ts` records the same "session spawn failed before it could start" last-error the synchronous reconcile writes. Pre-spawn failures (missing binary, settings write) still throw synchronously, so the sync-throw reconcile tests keep their meaning.
- beta.18's console-list agent now catches the `AttachConsole` failure and answers `[]`, so node-pty's own kill no longer falls back to the dead spawn-time pid after 5 s. `killPtyIdentitySafe`'s `_getConsoleProcessList` neutralisation is kept anyway (card 2f7474ed); the hard-stop test's control now emulates the 1.1.0 fallback itself.
- node-pty >= 1.2.0-beta.7 removed winpty, so there is no node-pty ConPTY threshold left; `windows-build-floor-parity.mjs` pins `install.ps1`'s 18309 to the owner-declared floor instead.

## Do not

- Do not read `pty.pid` anywhere but `readPtyPid`, and never hand a null/0 pid to `process.kill`, the reaper, `verifyRootDeadOrForceKill`, a start-ticks/creation-time capture or a pid-keyed map (POSIX `kill(0)` signals the daemon's own process group). `pty-deferred-pid-backfill.mjs` section B scans for it.
- Do not lower the node-pty floor below 1.2.0-beta.13, loosen the exact pin, or drop the patch without re-checking the DLL-kill worker leak.
- Do not treat "no 0xC0000005 in a churn run" as a regression proof: the window is narrow and the churn smoke is a GREEN smoke only.

## Source

`packages/daemon/src/pty/host.ts` (`readPtyPid`, `PtyHost.pidOf`, `armPidIdentity`, `scheduleRootVerify`), `packages/daemon/src/index.ts` (`spawnFailed` last-error). Tests: `pty-deferred-pid-backfill.mjs`, `pty-deferred-pid-real-pty.mjs`, `pty-conpty-churn-smoke.mjs`.

# 2f7474ed — neutralize node-pty's delayed console-list kill on win32 non-DLL ConPTY

## Narrative

Found by the rust-port judge's stall hunt: a hard-stopped session's pty root pid was reassigned to a new session's engine seconds later, and that engine died ~6 s after the hard stop. Investigated on the TS daemon side.

**Mechanism (node-pty@1.1.0 `lib/windowsPtyAgent.js` `kill()`, non-DLL branch — the default; `LOOM_PTY_USE_CONPTY_DLL` is off):**

1. `kill()` calls `_getConsoleProcessList()` — an ASYNC `fork` of `conpty_console_list_agent` — and in its `.then` calls `process.kill(pid)` for every listed pid.
2. `kill()` then SYNCHRONOUSLY calls `_ptyNative.kill()`, closing the pseudoconsole, which terminates the whole tree at once.
3. The forked agent therefore runs `AttachConsole(innerPid)` against a console that is already gone: it throws `AttachConsole failed` (`conpty_console_list_agent.js:13`), never sends a message, and after node-pty's 5 s timeout `_getConsoleProcessList` resolves `[innerPid]` — the spawn-time pid.
4. `process.kill(innerPid)` then runs on a pid that has been dead ~5 s. Nothing on this path re-verifies identity or creation time. Windows reuses pids within seconds, so an unrelated process (another session's engine, any user process) can be killed.

**Measured (hermetic, log-only repro, own cmd/ping child, `process.kill` replaced by a recorder that never executes):** `onExit` at +93 ms, pid dead from the first probe (+529 ms), agent crash `AttachConsole failed`, `process.kill(<root pid>)` attempted at **+5015 ms**. `test/pty-hard-stop-win32-no-stale-pid-kill.mjs` re-measures it every run as its in-test positive control (stale kill at +5010 ms, root exit at +83 ms). Actual victim death by pid reuse was NOT forced (a mis-aimed kill on a shared host is too risky): the exposure is shown by the window and timestamps. Card a35e2bd8's open `AttachConsole failed` teardown crash is the TRIGGER of this hazard, not merely a test flake.

The daemon's own `verifyRootDeadOrForceKill` (decision 2897acc4) IS identity-checked; it does not cover node-pty's internal kill, which is unconditional and outside it.

## Decision

`killPtyIdentitySafe(pty, sessionId)` (`pty/host.ts`) is the single chokepoint for every session-pty kill (claude `stop()` hard branch, `escalateGracefulStop` stage 3, codex `stopCodex` hard branch and its stage-3 backstop). On win32 non-DLL it replaces that pty's `_agent._getConsoleProcessList` with a function resolving `[]`, so node-pty's delayed loop kills nothing, then calls `pty.kill()` (handle release + `ClosePseudoConsole`, which kills the tree). Descendant cleanup stays with the identity-gated `reapOrphanedDescendants` / `verifyRootDeadOrForceKill`. A side benefit: the agent fork (and its crash) no longer happens on the fixed path.

Fail-closed and visible: if the private hook is missing or not a function (a node-pty bump) it warns loudly once and falls back to node-pty's own behaviour; it never throws on the stop path. The `useConptyDll` path never calls `_getConsoleProcessList` (it destroys the in-socket and closes the pseudoconsole), so it is left untouched; non-win32 is untouched.

**Why C over A and B:**

- A (snapshot pid + creation time and verify before each `process.kill`): needs a re-implementation of node-pty's `kill()` for the same effect — a bigger private-surface fork than a one-function override.
- B (Job Object for session ptys): CLAUDE.md records a deliberate no-Job-Object stance for session ptys (the win-job-launcher is scoped to canonical git calls); out of scope here.

**What is lost, named:** node-pty's own sweep of leftover console processes. In the measured scenario the whole tree (cmd + ping) was dead after `kill()` without it (pid + creation time tracked). That sweep could only ever have helped if its `AttachConsole` won the race against the synchronous `ClosePseudoConsole` that `kill()` issues first, which it essentially never does. A process that detached from the pty tree entirely was never in the console list either, so it was never covered by the sweep. That gap is only partially covered by the existing backstop (see [43b232ff](43b232ff-tolerate-node-pty-conpty-kill-race.md) and [2897acc4](2897acc4-command-line-identity-before-force-kill.md)).

## Do not

- Do not let node-pty's async `_getConsoleProcessList` kill run on win32 non-DLL: it kills a stale, spawn-time pid ~5 s after the tree died.
- Do not call a session pty's `.kill()` directly — route through `killPtyIdentitySafe`; the new test's source scan fails a bare `.pty.kill()` under `src/`.
- Do not throw from, or skip `pty.kill()` in, `killPtyIdentitySafe` when the node-pty hook is missing: warn once and fall back.
- Do not extend the neutralization to the `useConptyDll` path without first showing it has the hazard (its `kill()` does not use the console-list agent).
- Do not read a green `test/pty-hard-stop-win32-no-stale-pid-kill.mjs` off a platform that skipped sections C+D (non-win32 prints WARN SKIP).

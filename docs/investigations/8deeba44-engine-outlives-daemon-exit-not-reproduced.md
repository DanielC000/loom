# 8deeba44 — does a claude engine outlive a daemon exit on Windows? NOT REPRODUCED

Investigation card `8deeba44` (primary repo), run 2026-12-14 on the owner's Windows 11 host against `main` at the worktree's base (`7f054396f`). Trigger: a Rust-judge teardown load test (card `e971b060`) found fake-claude engines still running 50+ minutes after their daemon had exited, under 8-10-way parallel load. The question was whether the same happens with the TS daemon's real spawn path, which would contradict the orphan-free invariant for real `claude` after a user stops or restarts Loom.

**Verdict: not reproduced.** In every case below, every process in the daemon's engine chain (headless `conhost.exe`, `cmd.exe`, `node`) was gone within about 25-170 ms of the daemon exiting, and an engine that ignores every catchable signal was gone in about 5 s. No survivor in any run.

## Setup

The harness is `docs/investigations/8deeba44-engine-orphan-repro.mjs` (it must be copied under `packages/daemon` to run; see its header).

The daemon under test is a throwaway `node dist/index.js` with its own `LOOM_HOME` under `os.tmpdir()`, a free `LOOM_PORT`, a sandboxed HOME/USERPROFILE via `hermeticSpawnEnv`, and `LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1`. The engine is a stand-in set through `LOOM_CLAUDE_BIN`: a `claude.cmd` that is a byte-for-byte copy of the npm cmd-shim template, which runs `node engine.mjs`. The engine idles with raw-mode stdin and a keepalive timer and installs no signal handlers (the "stubborn" variant installs no-op handlers for SIGHUP/SIGINT/SIGBREAK/SIGTERM). No real claude was launched. Sessions are started with `POST /api/agents/:id/sessions` `{role:"plain"}` against a project bound to a tiny temp git repo. Graceful stop is `POST /internal/shutdown` (bearer token from `gateway-loopback.key`, body `{}`); hard kill is `process.kill(daemonPid)` (TerminateProcess) on the captured daemon pid.

The chain is identical in every run, and every member is a direct child of the daemon pid: `conhost.exe --headless` (one per session), `cmd.exe /c <shim>\claude.cmd ...`, then `node engine.mjs`. With 6 sessions that is 18 descendants. It is the headless system `conhost.exe`, not `OpenConsole.exe`. The chain is captured from a CIM process-table snapshot about 5 s after the engines appear, before the stop (ParentProcessId survives parent death, so the snapshot is the chain). Each captured pid is then polled with `process.kill(pid, 0)` every 100 ms after the daemon's `exit` event.

Load, where used, is one busy node loop per logical core (16), started from captured pids and given 8 s to settle before the stop. Every run was gated on raw-KB `FreePhysicalMemory >= 2621440` in the same command.

## Results

"Dead after" is the time from the daemon's exit to the last captured pid being gone (poll resolution 100 ms, so about 25-60 ms means the first tick).

| Case | Sessions | RAM at start (KB) | RAM before stop (KB) | Daemon exit | Dead after | Survivors |
|---|---|---|---|---|---|---|
| graceful, quiet | 6 | 3355300 | 2969968 | 103 ms, code 0 | 25 ms | 0 |
| hard kill, quiet | 6 | 3222668 | 2961576 | 29 ms, code 1 | 34 ms | 0 |
| graceful, CPU load | 6 | 3133652 | 2833024 | 269 ms, code 0 | 44 ms (one conhost 155 ms) | 0 |
| hard kill, CPU load | 6 | 3268700 | 2776876 | 71 ms, code 1 | 58 ms (two conhost 171 ms) | 0 |
| graceful, quiet, stubborn engine | 6 | 3031124 | 2736408 | 103 ms, code 0 | 5072 ms | 0 |
| hard kill, CPU load, stubborn engine | 6 | 3142408 | 2640256 | 67 ms, code 1 | 5126 ms | 0 |
| graceful, CPU load | 10 | 3057504 | 2394432 | 184 ms, code 0 | 152 ms | 0 |

A 3-session graceful quiet smoke run (3453744 KB at start) was also clean: all 9 captured pids dead about 40 ms after the daemon exit.

The mechanism consistent with these numbers: when the daemon exits, the ConPTY owner is gone, the headless conhost closes, and Windows delivers the console-close event to every attached process. A process with no handler dies immediately; one that handles every signal is terminated by Windows after its grace period of about 5 s.

## Void first run

The first smoke run is void. `/internal/shutdown` answered 400 because the harness sent an empty body with a JSON content-type, so the daemon never stopped and the reported "survivors" were just a live daemon's children. The harness now sends `{}`; every run after that got a 202. None of the table's runs are affected.

## Cleanup

Every kill was scoped to a pid the harness captured, and each was verified by pid plus creation time against the pre-stop snapshot before it was signalled. In the valid runs nothing outlived the daemon, so cleanup only had the CPU burners and the daemon itself to end. A final sweep for leftover processes matching the harness's command-line markers found 0, but its positive control was weak (it only showed the shell can see itself).

## What this does NOT cover

- A real `claude`. It was never launched, per the brief. A real claude's Bash-tool grandchildren share the same console, so I would expect the same result, but that is untested.
- Real judge-scale load. The load here was at most 16 busy processes and 10 sessions.
- Anything the Rust daemon does differently on its spawn path.
- A stand-in engine that holds child processes which inherit the pty or console handles.

## Hypotheses for the Rust-judge survivors (UNTESTED)

None of these has any evidence behind it; they are candidates only.

- The survivor was not in a ConPTY owned by the exiting daemon (for example a fake engine spawned detached or with a different console, or parented differently on the Rust path).
- Some other process inherited the pty or console handles, so the headless conhost never closed. An engine that spawns a long-lived grandchild which inherited those handles is the likeliest form.
- The "daemon exited" signal was wrong, for example a wrapper process exiting while the real daemon stayed alive.

## Next step if it recurs

Capture a survivor's chain with the same snapshot this harness takes: pid, parent pid, name, creation time and command line for the engine and every `cmd.exe` / `conhost.exe` / `OpenConsole.exe` around it, plus whether each parent is alive and older than the child. That shows which handle keeps the console alive. Only then card a fix against the spawn path that leaks. No fix is proposed for the TS daemon: a boot-time reap or a Job Object would be speculative against a problem that did not reproduce.

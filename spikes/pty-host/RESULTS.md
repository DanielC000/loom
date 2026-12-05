# PTY host spike: results (card 0490090a)

Real `claude` 2.1.323, `portable-pty` 0.9.0, release build, Windows 11 (ConPTY) and Ubuntu 22.04 under WSL2 (POSIX PTY). Raw data: `results/`. Commands: `pty-spike campaign`, `pty-spike soak`, `pty-spike boot`, `pty-spike argv-check`.

## Success criteria status

| # | Criterion | Windows | Linux |
|---|---|---|---|
| 1 | 50/50 boots to ready, post-ready kickoff, footer mode correct | **met**, 50/50 | **met**, 50/50 |
| 2 | Prompt-echo byte-identical to node-pty on a recorded corpus | met under the two-part interpretation below | same |
| 3a | Graceful and hard kill leave zero descendants (OS process table) | **met**, 40 kill checks, 0 survivors | **met**, 40 kill checks, 0 survivors |
| 3b | 24 h soak, 8 concurrent sessions, no handle or thread leak | **NOT RUN as specified: deviation.** 4 h accelerated churn, 4 sessions. | **NOT RUN: deviation.** Killed within seconds by the host memory-pressure reaper (see below). |
| 4 | 32,766-char argv ceiling | met: 32766 spawns, 32767 rejected (phase 1) | n/a (limit is Windows-only) |

Criteria 5 and 6 (daemon slice, Rust MCP) are outside this spike.

## A. Boot campaign (50 sequential boots per OS)

Modes rotate acceptEdits, plan, auto. Boots 0,5,10... (10 per OS) include the kickoff turn; the other 40 stop at ready plus footer.

| | Windows | Linux |
|---|---|---|
| Ready | 50/50 | 50/50 |
| Footer equals requested mode | 50/50 | 50/50 |
| Ready ms p50 / p95 / max | 2751 / 3066 / 4720 | 1983 / 2414 / 2856 |
| Kickoff confirmed (UserPromptSubmit hook) | 10/10 | 10/10 |
| Prompt echo byte-identical | 10/10 | 10/10 |

Final-binary Windows re-boot (decision 6): one boot after the last code change, free memory 2.36 GB at the time. Ready in 3966 ms, footer acceptEdits, kickoff confirmed, echo byte-identical, 0 survivors.

## B. Kill checks (piggybacked on A: 40 per OS on non-kickoff boots)

Idle graceful (Ctrl-C, 600 ms gap, Ctrl-C, hard after 6 s): 30 per OS. Hard (descendants leaf-first, then root): 10 per OS. Every check had descendants present beforehand (Windows 181 graceful and 63 hard descendants observed, Linux 91 and 30). Every session exited and **0 descendants survived in 80 checks**. Survival was verified from the OS process table by pid plus start time, not from the host's own bookkeeping.

## Soak

**Windows: 4 sessions, 4 h, kill and respawn every 30 min, sampled every 5 min.** This is NOT the spec's 24 h / 8-session soak. It is a deviation, never "met". Free physical memory was 4088 MB at start (floor 4096 MB was checked before launch); the minimum observed was 3438 MB and the 2 GB pause guard never fired.
- 32 boots, 32 stops, 0 boot failures, 0 survivors, 0 stops that failed to exit.
- Host process handles 129 to 169 (169 with 4 live sessions, 129 idle; start 169, end 129). Threads 1 to 12, back to 1 at the end. Working set 9.5 to 10.9 MB, flat. Child-process count returned to 0.
- Not covered: 4 h is 1/6 of 24 h; half the concurrency; slow leaks (sub-handle per hour) would be invisible; only the host process was sampled, not the `claude` children.

**Linux: NOT RUN (deviation).** The 8-session 4 h soak was started and killed within seconds by Claude Code's host memory-pressure reaper (host free memory about 1.4 GB). No PTY processes were left behind (checked). The lead decided not to re-run it. The Linux evidence is the campaign (50/50) and the 40 kill checks only; there is no Linux leak evidence. The host sampler's Linux branch (`/proc/self/fd`, `/proc/self/status`) produced a first sample (28 fds, 17 threads, 3.6 MB) and is otherwise untested over time.

## Findings

1. **ConPTY DSR (phase 1):** claude sends `ESC[6n` on Windows and the host must answer (the spike replies `ESC[1;1R` from the reader thread) or boot stalls. The real port needs this in the PTY layer.
2. **Stale TS trust-dialog signature (phase 1):** filed by the lead as TS card 85ecb523. The spike's own detector is in `screen.rs`. The default answer in the workspace-trust dialog is "No, exit", so the host must move the selection before Enter.
3. **Snapshot-to-kill race (known gap, not closed):** tree kill takes a `sysinfo` process snapshot, then kills leaf-first. A descendant spawned between the snapshot and the kill, or a pid reused, escapes; start-time matching prevents killing a reused pid but not missing a new child. No Job Object (decision 4, parity with the TS session host, which has none either; only the git path does). Not seen in the 80 checks, but the check is not adversarial. The Job Object decision is left for the real port.
4. **OPEN QUESTION, not investigated: idle graceful stops escalate only on boots that directly follow a hard-kill boot.** The campaign order makes every boot with i%5 == 4 follow a hard-kill boot (i%5 == 3). Every escalation among the 30 idle graceful stops per OS (8 on Linux, 2 on Windows) falls on i%5 == 4 boots: Linux 8 of those 10 boots (4, 14, 19, 24, 29, 34, 39, 44; not 9 and 49), Windows 2 of 10 (39, 44). The 20 idle graceful stops on boots not following a hard kill (i%5 == 1 or 2) all exited on their own, on both OSes. The escalation is clean (0 survivors), so it does not affect the criteria, but the cause is unknown and I have not tested any hypothesis; it could be a leftover effect of the hard kill or a campaign-ordering artifact. Next step if it matters: graceful-after-graceful vs graceful-after-hard in isolation with a longer kill window.
5. **Kickoff-boot graceful stops always escalate** (Ctrl-C during an in-flight turn interrupts the turn rather than exiting). Expected, not a defect; these are excluded from the idle counts above.
6. `sysinfo` thread entries on Linux appear in the process table and are filtered with `thread_kind()`.

## Prompt-echo interpretation (decision 5)

No node-pty side-by-side capture was made. Criterion 2 is accepted as two parts: (a) the Rust screen and echo functions match the compiled TS functions on the recorded corpus (`corpus/expected.json`, generated by `scripts/gen-expected.mjs`); (b) the bytes written to the PTY by the Rust host round-trip byte-identically through claude's own UserPromptSubmit hook (10/10 per OS). It does not prove the raw PTY output stream is identical to node-pty's.

## Crate check against App B

- `portable-pty` 0.9.0: matches App B's pick (the plan's R2 risk caveats apply; no Windows launch problem seen on this host).
- `sysinfo` 0.37.2: **deviation**, App B lists 0.40.1. Used only for process-table snapshots and kill; not bumped to avoid changing the tested binary. The real port should take 0.40.x and re-run the kill checks.
- `serde_json` 1.0.154: **deviation**, not named in App B (only `serde` is, via schemars). Plain standard JSON crate; justified for hook-event JSONL parsing and report output.
- No `unsafe`; no `windows-sys`, so the plan's "own thin ConPTY layer on `windows-sys`" was not needed to pass these criteria on this host.

## Platforms run and gaps

Run: Windows 11 native, Ubuntu 22.04 under WSL2 (shares the physical host). Not run: native Linux, macOS, any second Windows machine, the 24 h soak on either OS, the Linux soak at all, long-run behaviour of `claude` children (only the host process was sampled).

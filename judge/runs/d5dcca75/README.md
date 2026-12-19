# d5dcca75: slow stop of resumed fake engines in the judge

Evidence for rust-port gated landing ae150f8e: two scenarios passed only after a teardown retry. This folder records what the reference daemon (`packages/daemon/src`, rust-port's own copy) does; the probe is `judge/tools/resume-stop-probe.mjs`.

## Known reference behaviour the Rust daemon must not copy

1. **A stop on a dead Live returns without reconciling a `live` row** (`packages/daemon/src/pty/host.ts:16333-16341`). `stop()` returns when the Live is not alive, without touching the row, so a row left `live` is never cleared by a stop. Only the pty exit handler (`host.ts:7460` to `7553`, then `sessions/service.ts:10182-10183`) writes `exited`. The Rust daemon's stop must reconcile a `live` row whose process is gone.
2. **A resume that arrives while the old pty is still alive is accepted with 200 and spawns nothing.** The daemon log then shows the old pty's exit and no second `[pty] spawn`. A stop followed at once by a resume can therefore end with no engine at all. The probe's `rapid` arm therefore resumes only once the row has left `live`. The Rust resume does the same already-alive no-op by the card `5e4b0230` ruling (`docs/decisions/5e4b0230-resume-service.md`), so a judge scenario that stops a session and resumes it at once can end with no engine.

## Reference reading: does a row end `live` after its pty exited?

- Every `setProcessState(.., "live")` in `sessions/service.ts` precedes its `pty.spawn` (for example 5306 before 5329 in resume, 5881 before 5885), so a fast exit wins. Not shown to lose an exit.
- The only write of `live` after an exit is `Db.restoreLiveAfterConfirmedAlive` (`db.ts:8276`), recycle only, guarded by a pty-alive check.
- Boot resets every `live`/`starting` row to `exited` (`db.ts:8422-8425`).

## Measurements (Windows, this host, one lane, RAM-gated through gated-run)

- `probe1.txt`: hard stop, fresh / resumed / restart-then-resumed, 3 rounds x 3 sessions: row leaves `live` within 156 ms in every arm; engine pid gone within 21 ms.
- `probe2.txt`: the same arms, 4 sessions per round, ABORTED at the 1500 s cap (`EXIT=124`) after 9 of 20 rounds (36 sessions per arm, 0 unsettled): row leaves `live` within 163 ms, pid gone within 35 ms.
- `probe5.txt`: `rapid` (resume at the first not-live read after a hard stop), 12 of 12 resumed engines live and alive at the end, no row/engine mismatch; `selfexit` (resumed engine told `FAKE:EXIT 0`), the row read `live` with the engine gone for up to 987 ms.
- `probe6.txt`: `selfexit-fresh` (never resumed) up to 1006 ms, `selfexit` up to 1011 ms, every row ended exited and no engine alive. The lag is the same with and without a resume.
- Two earlier `rapid` runs were diagnostic of a flaw in the arm itself (it resumed while the old pty was still alive: finding 2 above) and are not committed or cited as results.
- Not covered: Linux; the gate's concurrent-shard load; accumulated state late in a long run. The probe logs ran under the probe as committed at the time (`resume-stop-probe.mjs` grew arms between them).

## Status

NOT REPRODUCED. Instrumented. Reference hole recorded.

| Hypothesis | Verdict | Evidence |
| --- | --- | --- |
| (a) hard-stop escalation or tree-kill slow for a resumed pty | Not supported | `probe1.txt`, `probe2.txt`: pid gone within 35 ms resumed or not; the hard kill is synchronous (`host.ts:16355-16363`, `killPtyIdentitySafe` 6917-6935) |
| (b) `processState` flips only on a late pty exit event | Not supported for a hard stop (row leaves `live` within 163 ms); a SELF-exit lags about 1 s, resumed or not | `probe2.txt`, `probe6.txt`; exit handler `host.ts:7460-7553` |
| (c) load or accumulated per-shard state | Untested. Rulings: the two scenarios are #194 and #261 of 631 in shard 0 (not late), both ran about 1.4x slower than in isolation beside a gate-heavy shard 1; a GitHub replay cannot recreate cross-shard contention and was skipped | the gate log of ae150f8e (read-only, not committed) |
| (i) a row written `live` after a fast exit | Refuted | every `setProcessState(.., "live")` precedes its `pty.spawn` (see above) |
| (ii) `stop()` silent return on a dead Live | Real hole, no lost exit shown | `host.ts:16333-16341`; recorded above |
| (iii) boot marks rows live before engines are confirmed | Not shown | `db.ts:8422-8425` |

Scenario 2 (`idle-notice-for-a-tasked-child-of-a-manager-that-a-boot-demoted-from-the-retired-operator-role-...`: 4 `--resume` engines alive 30 s after teardown, no stop error) is UNEXPLAINED. `stopNewSessions` stops only rows that read `live`, so the likeliest account is that those rows did not read `live` while the engines ran; nothing reproduced it.

The new teardown log (`judge/lib/teardown.mjs`, card d5dcca75) prints, on stderr, one line `[teardown] slow hard stop: <ms>ms for <n> session(s): <id8>=<ms>ms ...` when a `stopNewSessions` stop takes over 2000 ms or reaches its bound (a session that never left `live` reads `<id8>=still live`). Read a future gate log containing it for: (1) a session `still live` at the bound, with its engine gone at the end of the scenario, meaning a lost or very late exit event (the stuck `live` row of (ii)); (2) all sessions settling at similar large values at once, meaning host contention rather than a per-session fault; (3) one session far later than its siblings, meaning that engine's own exit. It adds no assertion and changes no bound.

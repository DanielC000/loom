# The interrupt-floor scenario: cause, reproduction, fix (card 41cb00cc)

Scenario `pty-worker-context-over-the-interrupt-floor-interrupts-a-busy-worker-once-…` (`judge/scenarios/b1-pty-r5-context.mjs`). Red on GitHub Linux in r1, r2 and r8 (chunk 5), always with the same three checks about the second worker (the one idle at 88%, then given a 40 s sleep).

## Cause (class b, a judge scenario defect)

The frozen watcher fires a worker interrupt only if the worker is busy and `ctxUpdatedAt` is strictly later than `lastActivity` (`packages/daemon/src/orchestration/context-watcher.ts` `checkWorkerContextInterrupt`, `@decision dacc6d9e`). The scenario appended the usage line the instant the daemon showed the worker busy. The failing trace (`before-chunk5-ec73f93cc-5/…`, `laterTrace…`, sampled every ~0.4 s) shows:

| time (mm:ss.ms) | `ctxUpdatedAt` | `lastActivity` |
| --- | --- | --- |
| first sample | 24:01.534 (the idle Stop reading) | 24:59.667 (busy rising edge) |
| 413 ms later | 24:59.867 (the sampler's fresh mid-turn reading) | 24:59.879 |

`lastActivity` moved 12 ms AFTER the reading, so the reading is stale for the rest of the turn; the trace then stays frozen for the whole 60 s wait. The scenario's reading raced a second `lastActivity` write at the turn's start.

**Who writes `lastActivity`:** the reference's DB `setBusy(id, true)` (`packages/daemon/src/db.ts:8261`, `UPDATE sessions SET busy = ?, last_activity = ?`), which a turn's start calls from two places: `submit()`'s optimistic rising edge (`packages/daemon/src/pty/host.ts:13603`) and the `UserPromptSubmit` hook handler (`host.ts:11097`, `"user-prompt-submit-hook"`). The reference's own comment says the persisted `lastActivity` moves only at turn boundaries and hook events, NOT on pty output (`host.ts:16248`), so the late write is not engine output. The two stamps in the trace (24:59.667 and 24:59.879) fit those two writers; no daemon log names which call wrote which, so that pairing stays an inference.

**Why `sleepBusy` orders after the hook write (shown from the code):** the fake engine awaits `fireHook("UserPromptSubmit")` (`judge/fixtures/fake-claude.mjs:235`), which resolves only when every relay child has exited (`:84-100`); the relay awaits its POST (`packages/daemon/assets/hook-relay.mjs:17`); the gateway calls `deps.pty.deliverHook(...)` synchronously before it replies (`gateway/server.ts:3543-3545`); and `deliverHook` (`host.ts:9838`) has no `await` on the path to the `setBusy(..., true, "user-prompt-submit-hook")` at `host.ts:11097` (its `setTimeout` bodies are deferred callbacks that do not gate it). Only after that does the fake log `sleep-start` (`:247`), which is what `sleepBusy` waits on. So the hook's `lastActivity` write is complete before `sleepBusy` returns.

**Why it is not a product race:** a real engine keeps appending transcript lines during a turn, and the mid-turn sampler restamps `ctxUpdatedAt` whenever new bytes arrive (`sessions/mid-turn-context-sampler.ts`: it writes only `if (sample)`, i.e. new appended bytes). So after the hook's `lastActivity` write the next transcript line restamps the reading past it. The fake engine writes the judge's one usage line and then nothing for 40 s, so nothing restamps. I did not run a real engine to show the restamp; it follows from the sampler code. If a real turn could end its transcript writes inside that 12 ms window, it would be a TS finding; none was seen.

## Reproduction (judgebox, Linux; each leg one `ssh-run` through `gated-run --remote judgebox`)

| leg set | commit | result |
| --- | --- | --- |
| scenario alone (`--scenarios`), 10 legs `before-isolated-…` | 23364d0ad | 10 of 10 PASS: not reproducible alone |
| chunk 5 of 40, 6 legs `before-chunk5-23364d0ad-…` | 23364d0ad (failure-only state dump added) | legs 2, 3, 6 FAIL; 1, 4, 5 PASS |
| chunk 5 of 40, 6 legs `before-chunk5-ec73f93cc-…` | ec73f93cc (adds the idle-worker trace) | legs 4, 5 FAIL; 1, 2, 3, 6 PASS |
| chunk 5 of 40, 12 legs `after-chunk5-a888cc19f-a1..a6, b1..b6` | a888cc19f (the fix) | 12 of 12 PASS (each leg 28/28 scenarios) |

Before the fix: 5 of 12 chunk-5 legs red; after: 0 of 12. At the observed rate of 5/12, 12 greens by luck is about 0.15% (0.58^12 = 0.0015); this is evidence, not proof, and 12 legs on judgebox say nothing about GitHub's runners. The three failing checks in every red leg are identical to r1, r2 and r8. Legs ran six at a time on the box.

## Fix (a888cc19f)

The three long-turn setups of this scenario use the existing `sleepBusy` (`judge/lib/busy-turn.mjs`): it waits for the engine's own `sleep-start` event and for the daemon's busy flag before the usage line is appended. No assertion changed; only the `(setup)` status labels differ. `judge/lib/usage.mjs` is unchanged, so no other `setContext` importer is affected. A `setContext` anchor on `ctxUpdatedAt` advancing was rejected: in the stale ordering above it would never be satisfied. A failure-only `(dump)` check names both workers' state and the idle worker's row trace (adds no assertion when the counts are right).

The ordering that makes the fix work is shown above; the 12 greens are the empirical check on it.

# 9951c833: keep a chunk running when a scenario leaves an unhandled rejection

Chunk 0 of the two ffe7c998 target-rust full runs (tip 49097586077, baseline 49102634355) ended after 51 of 164 verdicts with an uncaught `Error: worker_spawn failed: null`.

## What was wrong and what changed

- The rejection came from `two-worker-spawns-into-one-repository-cut-their-worktrees-one-after-the-other` (`judge/scenarios/b1-fsgit-r28-worktree-lock.mjs`): it started `Promise.all` of two `c.worker(...)` calls and did not await it while it waited for a hook log. Both spawns failed, the aggregate rejected with no handler, and Node ended `run.mjs`.
- Scenario: the two spawns are raced on their FIRST rejection (`Promise.race` of each spawn's failure), both while it waits for the hook log and during the 2 s window, then `Promise.all` after the release. It fails as soon as either spawn rejects. It was green on judgebox against the TS reference (`r28-box-leg/`, collected by `collect-r28-box-leg.txt`).
- Runner: `judge/lib/rejection-guard.mjs` handles `unhandledRejection` only, around the whole run including the teardown-retry pass (`runScenarios` wraps `runPasses`).
  - The running scenario fails with `unhandled rejection (may originate in an earlier scenario): <stack>` and the chunk continues; one `UNHANDLED-REJECTION during <id> (previous: <id>)` line per leak.
  - A rejection handled later (`rejectionHandled`) before it is charged is dropped.
  - A leak nobody took when its scenario ended is charged to the next scenario.
  - A leak outside every scenario is counted through `orphanLeakCount()` into `runExitCode` (`judge/lib/run-exit.mjs`), which `run.mjs` calls at its one explicit exit (`judge/run.mjs:98`), so such a leak turns an otherwise green run red.
  - The depth-0 `finally` awaits one `setImmediate` before it counts, so a rejection raised in the run's last turn is counted.
  - An `uncaughtException` is never resumed: `UNCAUGHT during <id>: <stack>`; the guard exits (after the write) only when it is the sole listener, otherwise it leaves the exit to the output scrubber's listener.
- Selftest: `judge/tools/runner-rejection-selftest.mjs` (boots one real shared TS daemon from `packages/daemon/dist`, like the runner teardown selftest), in the full-run list of `judge/lib/pre-run.mjs`.

## Red proofs

Each seeded bug is in `red-<n>.diff.txt` and was applied to the committed code tip, tree `43a003059ad4290fc9e905af3fb852827ee4a6d1` (commit `254bedc2`). The log's first selftest line (`selftest label:`) names the mutant, its diff file and that tree. All run through `gated-run`.

| log | seeded bug | tier it reddens | red on the OLD runner (8686601fe's parent, no guard)? |
|---|---|---|---|
| `red-r1-final.txt` | the depth-0 `finally` does not await `setImmediate` | tier 4 "a rejection raised in the run's last turn is counted" | no such tier existed there; the old runner has no guard, so a last-turn rejection kills the process |
| `red-m1-final.txt` | `run.mjs` passes `orphanLeaks: 0` | tier 4 "run.mjs exits through that composition" | n/a: the old `run.mjs` had no composition at all |
| `red-m2-final.txt` | `endScenario` drops untaken leaks | tier 4 "an untaken leak moves to the next scenario" | n/a: guard-level (child process) |
| `red-m3-final.txt` | no `rejectionHandled` listener | tier 3b "a rejection the scenario caught itself is no leak" | yes, but only because the old runner has no guard: the process dies on the first unhandled rejection |
| `red-m4-final.txt` | the guard exits at once on an uncaught exception | tier 4 "the scrubber's exit waits for that write" | n/a: guard-level (child process under the scrubber) |
| `red-m5-final.txt` | the leak charge does not clear `teardownFailure` | tier 3b "a stuck engine beside a leak stays red" (`t3d`) | yes, same reason as m3 |

- Tiers 1, 2 and 3 (leaker, late leak, leak in the retry pass) and the plain teardown-leak tier (`t3c`) are red on the old runner only by the absence of the guard: the process dies (`runner-rejection-selftest-red-current-runner.txt`).
- `t3c` is a regression pin, not a red proof: a scenario that is green until its reap is not retry-eligible, so dropping `teardownFailure: null` leaves it green (shown in round 1). `t3d` (a stuck engine beside a leak) is the tier that discriminates it.
- `red-m1` limit: the `run.mjs` wiring is proven by a regex over its source (`runner-rejection-selftest.mjs:118`) plus the pure `runExitCode` and a child-process composition. The regex cannot see an exit path added before `run.mjs:98`, and there is no seam to run `run.mjs` on a planted leaker.

### Superseded logs

These ran against earlier versions of the selftest and guard (three different selftest versions, one of them never committed on its own) and are kept only because they were cited: `red-m1-run-exit-ignores-orphans.txt`, `red-m2-untaken-leak-dropped.txt`, `red-m3-late-handled-rejection-charged.txt`, `red-m4-guard-exits-before-scrubber-flush.txt`, `red-m5-teardown-leak-is-retried.txt`, `runner-rejection-selftest-red-current-runner.txt`, `runner-rejection-selftest-green.txt`, `runner-rejection-selftest-green-r2.txt`, and every un-suffixed or `-final` landing-check log. The current set is `red-*-final.txt`, `red-*.diff.txt` and `*-final2.txt`.

## Landing checks

At the final code tip, through `gated-run`: `runner-rejection-selftest-final2`, `runner-teardown-selftest-final2`, `map-b1-check-final2`, `build-matrix-check-final2`, `check-row-notes-final2`, `scenario-step-check-final2`, `check-port-steps-final2`, `modes-selftest-final2`, `check-label-length-final2`, `scrub-selftest-final2`, `plan-request-final2`. The request is `run-request.json` (mode full, target rust, shards 8, chunks [0]).

After the second forward-merge of rust-port (merge commit `de9ee1c8`; `judge/lib/pre-run.mjs` keeps both the mutant-find checks and `runner-rejection-selftest.mjs`) the same set was re-run into `*-final3.txt`, plus `check-mutant-finds-selftest-final3.txt`. The code is unchanged by the merge apart from that list; the `*-final2.txt` logs stay as the evidence for the tree before it.

## Other unawaited-promise shapes (listed, not fixed)

Each starts an `orch.call` / `api.get` and awaits it later; none is a `Promise.all` of `c.worker`.

- `judge/scenarios/b1-db-r14-merge.mjs:16`
- `judge/scenarios/b1-db-r19-task-claim.mjs:104`
- `judge/scenarios/b1-fsgit-r31-orphan-sweep.mjs:112` (already turned into a value with `.then(ok, err)`; safe)
- `judge/scenarios/b1-gateway-spawn-orch-survivors.mjs:40` (its `onDone` catches every pending call)
- `judge/scenarios/b1-idle-r7-park.mjs:65`
- `judge/scenarios/b1-idle-r7-purge.mjs:39`
- `judge/scenarios/b1-mcp-r14-title-entity.mjs:68`
- `judge/scenarios/b1-park-r1-refusals.mjs:77`
- `judge/scenarios/b1-park-r2-refusals.mjs:60`
- `judge/scenarios/b1-park-r3-reach.mjs:194`
- `judge/scenarios/b1-reach.mjs:335` and `:338`

The grep covered `judge/scenarios` and `judge/lib` for an assignment from `Promise.*(`, `c.worker(`, `doneWorker(` or an `.call/.post/.get/...(` that is not `await`ed; a hit in a `.get(` of a `Map` was dropped by hand. It misses a promise built through a helper.

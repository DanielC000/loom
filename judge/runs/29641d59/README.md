# Card 29641d59: judge sessions leaking across scenarios in a shard

Windows host, TS target. Every log was written by its own run through `judge/tools/gated-run.mjs`.

Cause: a shard shares one daemon (one LOOM_HOME and DB) across its non-`own` scenarios, and the daemon revives every enabled companion session on EVERY boot.
A companion provisioned by an earlier shared scenario is revived (a fresh engine boot) by each later scenario that restarts the shared daemon.
That engine lands in the restarting scenario's new live set, is stopped and revived again, and fails the teardown (`daemon still reports N stopped session(s)`, `left N fake engine process(es) alive`).
The kept failure log of the boot-reconcile scenario shows the same five `[boot] revived companion session ...` lines at every restart.
The same shared daemon also keeps earlier scenarios' retained worktrees, which the boot-reconcile scenario's exact `GET /api/worktrees/retained` assertion read.

Fix: the boot-reconcile scenario is `own`; a shared scenario's teardown deletes the companion configs it created; the shared daemon is retired after a scenario whose teardown failed (the failure is still reported and counted).

| Log | What it shows |
|---|---|
| `repro-before-shard0-395-443.txt` | Pre-fix, shard-0 scenarios 395-443: 24/25 green, boot-reconcile red with the polluted retained list. |
| `window-before-fix-shard0.txt` | Pre-fix `judge/lib` and boot-reconcile scenario, 27 shard-0 scenarios (positions 45, 173 and 395-443, in shard order): 3 red, 2 teardown retries. |
| `window-fixed-shard0.txt` | Same 27 scenarios on the fixed tree: 27/27 green, 0 teardown retries. |
| `selftest-runner-teardown-fixed.txt` | `runner-teardown-selftest.mjs` with the new tiers 4 and 5, green. |
| `selftest-runner-teardown-red-no-companion-drop.txt` | Tier 4 red with the companion drop disabled. |
| `selftest-runner-teardown-red-no-retire.txt` | Tier 5 red with the retirement disabled. |
| `selftests-and-landing-checks-fixed.txt` | Every pre-run judge selftest, `modes-selftest`, `build-matrix --check`: 24 tools, 0 failed. |
| `daemon-boot-cost.txt` | One daemon start is about 1.5 s, stop plus cleanup about 0.14 s. |

Not covered: Linux was not run, and the windows are filtered, not the whole shard. The first failed hard stop of the gate run (`24be3ea0` still live) is explained by the companion revive, not reproduced from the full 395-scenario prefix.

## Rust target (review round)

The Rust daemon has no `/api/companion/config` route, so `companionIds` now reads no ids unless the answer is a 2xx list, and a companion delete that does not succeed fails the teardown (and retires the shared daemon).

| Log | What it shows |
|---|---|
| `selftest-runner-teardown-red-tier0-no-guard.txt` | New tier 0 red on the previous commit's `teardown.mjs`: `TypeError: ... .map is not a function`. |
| `selftest-runner-teardown-fixed-2.txt` | The selftest with tier 0 green. |
| `selftests-and-landing-checks-fixed-2.txt` | All pre-run tools, `modes-selftest` and `build-matrix --check` again: 24 tools, 0 failed. |
| `rust-build.txt` | `cargo build --locked -p loom -j 2` (the binary the Rust-target runs drive). |
| `rust-target-red-e77fd45f3.txt` | `JUDGE_TARGET=rust`, three shared scenarios, previous commit: 0/3, every one red with that `TypeError` in setup. |
| `rust-target-fixed-3.txt` | The same three on this commit: 3/3 green, 0 teardown retries. |
| `rust-target-fixed.txt`, `rust-target-fixed-2.txt` | Wider Rust-target runs (5 and 15 scenarios, including the companion provisioning ones at shard-0 positions 45 and 173): red only on scenario-own errors of the unfinished Rust daemon (`provision failed 404`, engine boot timeouts); none from the runner's setup or teardown. |

Not covered: the Rust daemon passes no companion-provisioning scenario yet, so companion deletion on the Rust target is exercised only through the 404 path.

## Round 3: daemon-wide platform config on the shared daemon

Gated run d3fb69b6 was 1280/1281 with 0 teardown retries; the one red, `rest-platform-config` (golden `override-empty` got `{"maxConcurrentGates": 1}`), ran in shard 0 after the shared `merge-batch-retry-keeps-its-gate-slot-...`, which PATCHes `maxConcurrentGates` and never undoes it. A shard rebalance exposed the latent order dependence.

Fix: both scenarios and `rest-orchestration-status` (exact `/api/orchestration/status` golden and an empty `/api/gates/active`, both daemon-wide) are `own`. A new pre-run tool, `judge/tools/check-shared-platform-config.mjs`, fails a shared scenario that writes the platform config. No restore is recognised: nothing proves a restore reaches the prior value, so the fix for a hit is `own(`.

| Log | What it shows |
|---|---|
| `check-shared-platform-config-red.txt` | The new check on the previous tree: names `merge-batch-retry-keeps-its-gate-slot-...` and `rest-platform-config`. |
| `check-shared-platform-config-green.txt` | After the fix: 612 shared scenarios, none writes the platform config. |
| `order-before-fix-batch-retry-then-platform-config.txt` | The two scenarios in real list order, previous scenario files: batch-retry green, `rest-platform-config` red on `override-empty`. |
| `order-fixed-batch-retry-then-platform-config.txt` | Same two ids after the fix: 2/2 green. |
| `own-orchestration-status-fixed.txt` | `rest-orchestration-status` as `own`: green. |
| `selftests-and-landing-checks-fixed-3.txt` | All pre-run tools (now including the new check), `modes-selftest`, `build-matrix --check`, `map-b1 --check`, `scenario-step --check`: 25 tools, 0 failed. |

Not covered by the check: a platform-config path held in a variable, a helper reached only through another helper, and any other daemon-wide state. Daemon-wide reads found in shared scenarios and not changed: `/api/companion/config` (six scenarios; their configs are now dropped at teardown), `rest-schedules-crud` and the other global-list reads (they find their own rows by id), 25 `/api/sessions` readers (by id). Retained-worktree readers: `b1-rest-r6-worktrees` and boot-reconcile are `own`.

# Card 30ee7839: the teardown retry, evidence

Code under test: commit `ede8456eb` (the final code; every later commit on this branch adds logs or this README only). The Linux leg ran on `22b45d262f8c50487fd3c2dc05b06028650c7e5f`, whose judge code is the same tree as `ede8456eb`.
Design and rules: `judge/README.md`, section "Teardown retry". All logs were run through `judge/tools/gated-run.mjs` (RAM gate 2621440 KB; a remote leg through `--remote judgebox`), scrubbed.

## Current evidence: `final2/` (code `2237ca4c5`; Linux leg on `8c9dc9fbc09514ed7a39600cd0a0bfd56c17bd8d`, which has the same judge code)

What changed since `final/`: a dead daemon is never a slow stop (`settleTeardown` sets `teardownFailure` only for the `daemon still reports N stopped session(s)` message and/or stuck engines, never with a crashed daemon or any other stop error; the mutant-side `TEARDOWN_ERROR` is narrowed the same way), and `tools/runner-teardown-selftest.mjs` drives the REAL `runScenarios` (planted scenarios on a real shared daemon; a `reap` seam injects one stuck engine, or one on every attempt).

Red proofs (`final2/m66NN.diff.txt` = the seeded edit; `final2/red-m66NN-*.txt` = the selftest log with it applied, EXIT=1; every seed was reverted by hand and `git status` is clean afterwards):

| id | seeded edit | red on |
|---|---|---|
| m6690 | eligibility re-widened (`intended = true`) in the verdict AND in the mutant-side `TEARDOWN_ERROR` | `red-m6690-teardown-retry-selftest.txt`: (f) a dead shared daemon's `fetch failed` is a crash; `red-m6690-mutant-verdict-selftest.txt`: a teardown-time daemon crash is crash-or-error-only |
| m6691 | `ok: true` at the runner's call site of `settleTeardown` | `red-m6691-runner-teardown-selftest.txt`: tier 1, a failed check stays red |
| m6692 | the runner's retry call deleted | `red-m6692-runner-teardown-selftest.txt`: tier 2, exactly one TEARDOWN-RETRY line |
| m6693 | `retryTeardown: false` dropped on the rerun | `red-m6693-runner-teardown-selftest.txt`: tier 3, a leak that repeats stays red (the injected reap bounds the recursion, so this is an assertion, not a hang) |

m6681-m6687 stay proved by `final/` (their code is unchanged apart from the added `intended` guard); they were not re-run on this tip.
Green controls (all EXIT=0): `final2/green-teardown-retry-selftest.txt`, `final2/green-mutant-verdict-selftest.txt`, `final2/green-start-retries-selftest.txt`, `final2/green-independent-runner-selftest.txt`, `final2/green-runner-teardown-selftest.txt`.
Windows, the four ids alone: `final2/windows-4-teardown-ids-isolated.txt` (4/4 green, 0 teardown retries). Linux judgebox: `final2/linux/linux-scenarios.txt` (4/4 green, 0 teardown retries; its pre-run printed the teardown-retry, independent-runner, mutant-verdict and start-retries selftests green), `final2/linux/linux-scenarios-provenance.txt`, `final2/linux/SUMMARY.txt`.

Not proven here: `runner-teardown-selftest` is in the FULL-run pre-run slot only (it needs the build, like the reap selftest), so the filtered Linux leg did NOT run it; it ran on Windows only (green control above). The slow-under-load cause stays an unproven hypothesis and no daemon change was made. The runner's wiring of an own-daemon scenario (the `daemon.stop()` path) and a really crashed daemon through `runScenarios` is not exercised by the selftest (the crash shapes are pinned on `settleTeardown`). Privacy grep (NUL-stripped, `c7565b8ac..HEAD` plus every committed blob here, categories): configured user name 0, box address 0, e-mail 0; IPv4 literals and non-placeholder home-path shapes appear only as the scrub selftest's own synthetic fixtures (documentation-range 192.0.2.x addresses, a fake WSL home, invented users) in the Linux pre-run output; `check-public --tree` clean. EOL guard: `node packages/daemon/test/working-tree-eol-guard.mjs` ALL PASS after its `--fix`.

## SUPERSEDED: `final/` (code `ede8456eb`)

Selftest red proofs. Each `mNNNN.diff.txt` is the seeded one-line edit to `judge/lib/teardown-retry.mjs`; each `red-mNNNN-teardown-retry-selftest.txt` is `node judge/tools/teardown-retry-selftest.mjs` run with that seed applied (EXIT=1, the failing assertion on the `AssertionError` line); the seed was then reverted by hand (`git status` clean afterwards, no tracked change).

| id | seeded edit | selftest fails at |
|---|---|---|
| m6681 | `teardownOnlyFailure` ignores `okBeforeTeardown` (a failed-check scenario would be retried) | (c) not green before the teardown |
| m6682 | the rerun's result is forced `ok: true` (a red-again retry counted green) | (b) a leak is red again after its retry |
| m6683 | `MAX_TEARDOWN_RETRIES = Infinity` | (e) retries summed past the bound |
| m6684 | the `if (!allowed) return results` refusal removed | (d) a refused retry re-runs nothing |
| m6685 | `settleTeardown` passes the literal `true` as "green until the teardown" (the runner's verdict; a thrown, failed-check or no-check scenario would be retried) | (f) thrown in the body: never a teardown failure |
| m6686 | the retry step no longer refuses under `--bail` | (g) under --bail nothing is retried |
| m6687 | the retry step passes `allowed: true`, dropping the default `retriesAllowed()` allowance | (g) the default allowance refuses a daemon under judgement |

Files: `final/m66NN.diff.txt`, `final/red-m66NN-teardown-retry-selftest.txt` for NN in 81..87.

Green controls at the final code (all EXIT=0): `final/green-teardown-retry-selftest.txt`, `final/green-mutant-verdict-selftest.txt`, `final/green-start-retries-selftest.txt`, `final/green-independent-runner-selftest.txt`.

Windows (this host), the four teardown-red scenarios of ops 4292bf8d and 591ffc96 run alone with `node judge/run.mjs --scenario-id <4 ids> --skip-notes-check`: `final/windows-4-teardown-ids-isolated.txt` — 4/4 green, 0 teardown retries, no `TEARDOWN-RETRY` line.

Linux (judgebox, `ssh-run.mjs --scenarios <the same 4 ids>`; its pre-run list ran the teardown-retry, independent-runner, mutant-verdict and start-retries selftests before the scenarios): `final/linux/linux-scenarios.txt` (selftest lines `teardown retry selftest green`, `independent runner selftest green`, `mutant verdict selftest green`, `start-retries selftest: ok`; `4/4 scenarios green ... 0 teardown retries (3 shards)`), `final/linux/linux-scenarios-provenance.txt`, `final/linux/SUMMARY.txt` (`completeness=UNCHECKED`: a `--tree` collect has no request to plan from).

## What this proves

- The retry's decision logic (`settleTeardown`, `retryTeardownIfEligible`, `retryTeardownFailures`, the cap and the summary parse) is pinned: each of seven seeded defects turns the selftest red, and the clean tree is green on both OSes.
- The four scenarios that went red only on teardown in the full gates pass alone on this host and on Linux, with no retry needed.
- A planted engine that outlives the first reap bound and dies within a longer one comes back green after one isolated retry; one that never exits is red both times (`tools/teardown-retry-selftest.mjs`, real child processes through the real `reapEngines`).
- The wiring of the retry through a real `runScenarios` was shown live earlier in the work with a temporary seed that was reverted and never committed (a 1 ms stop bound on the first teardown; `event-triggers-crud` printed FAIL, `TEARDOWN-RETRY ... -> green in isolation`, PASS, and the summary counted one retry, also under `--jobs 2`). That run is not committed as a log and was done before the verdict extraction; after the extraction the runner calls the tested pure functions, but that exact live run was NOT repeated.

## What this does NOT prove

- Why a resumed fake engine's stop is slow under load stays an UNPROVEN hypothesis (Windows node-pty's hard kill goes through its console-list helper with a 5 s timeout, and `processState` flips on the pty's async exit event, so a host ~10x slower can exceed the 20 s bound). Nothing here reproduces the slowness, and no daemon change was made.
- The retry does not make any stop faster and cannot tell a slow-under-load stop from an always-slow one; the cap of 8 per run is the only guard.
- A cross-scenario leak on a shared daemon is not caught by the retry (see `judge/README.md`).
- No full two-shard judge was run on this tip; the merge gate is the full run. The Linux leg ran 3 shards of the 4 scenarios, not the full corpus.
- (d)'s refusal is mutation-proved (m6684) and the runner-level default allowance is mutation-proved (m6687), but the runner's own call into `retryTeardownIfEligible` and `settleTeardown` is covered only by those functions' tests, not by a scenario-level test.
- The box's ssh calls used the tool's own shape (`LogLevel=ERROR`, `BatchMode=yes`) and the default known_hosts of this host: `judge/lib/ssh.mjs` has no seam for another file, and no hand-run ssh was made.

## SUPERSEDED (kept, never to be cited)

The five-file set committed at `686c42486` in this directory's top level (`m6681..m6684.diff.txt`, `red-m668[1-4]-teardown-retry-selftest.txt`, `green-*-selftest.txt`) ran against the OLD selftest and the old inline runner verdict, before the review's fixes (the extracted verdict, the `--bail` and default-allowance cases, the independent-runner selftest fix). They stay for history; `final/` replaces them.

## Privacy and line endings

Privacy grep (NUL-stripped, over the diff `c7565b8ac..HEAD` and every committed blob of this directory, categories only): the configured user name, the box's address, e-mail addresses and IPv4 literals: 0 hits each; `check-public --tree` on this directory: clean. Two categories matched only the selftest's own synthetic fixture names (a Windows-style and a POSIX-style home path with invented users) inside the scrub selftest's PASS lines; no real home path.
EOL guard: `node packages/daemon/test/working-tree-eol-guard.mjs` — see the report.

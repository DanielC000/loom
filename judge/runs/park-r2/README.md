# park round 2 evidence (card 49cfcb31)

Scenarios `judge/scenarios/b1-park-r2-*.mjs` (12), mutants `judge/mutants/park-r2-mutants.mjs` (m4900-m4916, control m4919) and m4893 of round 1. Provenance by log kind: the scenario legs name their judge source sha in their own text or provenance file; `controls.txt`, `mutants-all.txt`, `mutants-boot*.txt` and `windows-coverage*.txt` do NOT name it, so the tip is given in the tables below (taken from the commit each leg ran at, not from the log). Only logs written from round 3 on echo `git rev-parse HEAD` in their second line.

**Superseded by round 3:** the mutant legs below ran before round 3's scenario changes and, for `mutants-all.txt`, were ABORTED. Their kills are re-run at a43e8ea89 in `judge/runs/park-r3/` (read its README); cite those logs, not these, for any kill count. The directories `m/`, `m2/`, `m3/`, `m4/` hold the per-mutant logs of the legs named in the table rows: `m/` of `mutants-all.txt` (aborted), `m2/` of the m4915/m4916 first leg (`mutants-boot.txt`), `m3/` of `mutants-boot2.txt`, `m4/` of `controls.txt`.

## Scenario legs

| log | what | judge tip |
|---|---|---|
| `windows-b-f-trigger-first.txt` | Windows: trigger and cap scenarios green, the timed wake scenario red on the ORDER of two events (fixed afterwards) | f31ca62e1 |
| `windows-nine-new-scenarios.txt` | Windows: 7 of 9 green; park_me gate turn too short and the adoption's second manager named like the first (both fixed) | 994bf15a4 |
| `windows-park-me-and-adopt-fixed.txt` | Windows: those two green | c83b4217f |
| `linux-first-leg-label-length-red.txt` | judgebox: refused before any scenario ran, one check label 153 chars (fixed) | 994bf15a4 |
| `linux/` | judgebox: all 12 scenarios green | c83b4217f (box commit 64d880913) |

The Linux legs ran through `ssh-run` with a stand-in ssh wrapper (`LOOM_SSH_RUN_STUB`) that adds `-o LogLevel=ERROR`, an own `UserKnownHostsFile` and `GlobalKnownHostsFile=/dev/null`; no known-hosts warning is in any log here.

## Mutant legs (Windows)

| log | what | judge tip |
|---|---|---|
| `mutants-all.txt`, `m/` | m4900-m4914: 12 killed (rule-3 confirmed), m4908, m4909, m4910 survived. **ABORTED at the 5400 s cap, so its control never ran and it is never cited as a control** (`EXIT=124`); no report json was written | c83b4217f |
| `mutants-boot.txt`, `mutants-boot-first.txt` (a copy), `report-boot.json` | m4915 and m4916 with control m4919: the control green, both mutants NOT killed by a check (they ended in a wait timeout), so the waits were made soft | 14d406957 |
| `mutants-boot2.txt`, `m3/`, `report-boot2.json` | m4915, m4916 and m4893 killed (rule-3 confirmed) | e3920e989 |
| `controls.txt`, `m4/`, `report-controls.json` | controls m4919 (round 2) and m4899 (round 1), both green | cad28579b |

**Disclosure:** every kill above ran before commit 41194f156, which lengthened the shared-daemon scenarios' park wakes from 5-20 minutes to 1000-1200 minutes (a wake that came due 10 minutes into a long run resumed a stray engine under a later scenario) and changed no assertion. The scenarios were re-run green after it on both platforms (below); the mutants and the two controls were not re-run after it.

## Final green legs at 41194f156 (21 scenarios: the 9 of round 1 and the 12 of round 2)

| log | what |
|---|---|
| `windows-coverage.txt` | Windows, 21 of 21 green, also the run that wrote `judge/traceability/coverage.json` |
| `windows-coverage-first-3-red-stray-engines.txt` | the same run at c83b4217f-plus-controls (commit bb8d34839): 18 of 21, the three failures being engines left alive by stray 10-minute wakes (the cause above) |
| `linux21/` | judgebox, 21 of 21 green (source tip 41194f156) |

One survivor, m4910, is recorded after a try in `judge/traceability/gaps-round4.tsv` (every exit after a stop() is classified intended, so its parked check is never reached). m4908 and m4909, survivors at this round, are killed in round 3 by the crash scenario (`judge/runs/park-r3/mutants-a1.txt`).

## TS checks of worker-park-and-resume not mapped, and where each is recorded

Each unmapped check is named in the "NOT covered (B2)" lines of the header of the scenario file of its section, and the Rust half is deferred onto card 60b192b7 (spawn-path-only items onto card fcd0fa07):

- B: all mapped by round 3 in `b1-park-r3-reach.mjs`: a retired worker's due wake (a wake_me filed through the worker's own MCP session during an IGNORE_INT stop window), the pause-latched (K10) and merge-in-flight (K11) deferrals and the dropped-wake notice (K5, PLANTED).
- E: other-project and elevated-role guards of worker_resume: `b1-park-r2-adopt.mjs`; the automatic resume of a stopped worker is `b1-park-r2-trigger.mjs`.
- G: the excludeSessionId check: `b1-park-r1-mutex.mjs`.
- H: the crash-orphan derivation and boot backstop skips are mapped (`b1-park-r3-crash.mjs`, a crash inside the park's stop window); killAllWorkers is mapped (`b1-park-r3-reach.mjs`, via the kill route); the manager-recycle re-parent of a parked worker is NOT mapped, its reachability was not examined (`b1-park-r2-boot.mjs` header).
- I: the exited-without-report skip is unreachable (m4910: every exit after a stop is classified intended, so the notice returns before the parked check); the idle watcher's silence is a unit-level listLiveWorkers membership check; the report-resolution set is unit-level (`b1-park-r2-watch.mjs`).
- J: the park_me too-many-wakes refusal is mapped in `b1-park-r3-reach.mjs`.
- K: K1, K3b, K4, K5, K7, K9-K13 are mapped in `b1-park-r3-reach.mjs`; K2 (recycle of a parked worker refused) is in `b1-park-r1-mutex.mjs`, K3 (adoption) in `b1-park-r2-adopt.mjs`; K8 (re-parent) is not mapped (see H).

# Card cccf796c, DB B1 round 17: run records

Round file `judge/traceability/b1-db-round17.tsv` (5 rows), scenarios `b1-db-r17-halted.mjs`, `b1-db-r17-resolved.mjs`, `b1-db-r17-scheduler.mjs` (7 scenarios), mutants `judge/mutants/db-r17-mutants.mjs` (m3801-m3805, m3811, m3812, m3814, m3815, m3816, m3821, m3822, m3831-m3835; the fix round `cccf796c-r17f/` adds m3813 and m3838 and one scenario). The Windows logs of this directory start with the RAM gate reading (`gated-run.sh`, raw KB FreePhysicalMemory >= 2621440); the files under `linux/` do not (see Final tree) and are superseded by the fix round's WSL logs, which all start with the RAM line and end with `EXIT=`.

## Scenario development runs (Windows)
- `a2-first.txt`, `a2-second.txt`: RED (the first waited on a nudge that was coalesced into the earlier transfer-failed prompt and let the product's ready fallback fire; the second the same nudge read). `a2-third.txt`: green after raising the ready-fallback knobs and matching the nudge by inclusion.
- `resolved-first.txt`: RED (reattempt before the successor's ready stamp; hook token read before the second successor's engine booted). `resolved-second.txt`: 4/4 green. `k1-first.txt`: the crash-resume scenario, green first run.
- `sched-first.txt`: RED (the claim stamps last-fired on a failed fire, which the first draft expected null). `sched-second.txt`: green.

## First mutant passes (Windows, before the final-tree re-run)
`mut-a2.txt` (m3801-m3805), `mut-resolved.txt` (m3811-m3816, `mut/`), `mut-crash.txt` (m3821-m3824, `mut2/`), `mut-sched.txt` (m3831-m3835, `mut3/`). Survivors: m3813 (first recorded as an equivalent, which was false: superseded by the fix round, which registers it and kills it with a planted stranded-across-restart event), m3823 and m3824 (redundant arming); their logs are in `survivors-m3813/` and `survivors-m3823-m3824/` and the exact texts are in `gaps-round4.tsv`. m3823 and m3824 are not registered mutants. (Each `mutant-report.json` holds only the last invocation's mutants; the per-mutant `.txt` files are the full record.)

## Final tree (the one the round was reported on)
- `win-scenarios.txt`: 7/7 scenarios green on Windows.
- `final/mutants-a.txt` (9) and `final/mutants-b.txt` (8): 17/17 killed, rule-3 confirmed, `--log-dir` on every pass.
- `linux/`: WSL2 Ubuntu 22.04 (git 2.34.1, node 22.22.1, pnpm 10.6.4), a new tree `~/cccf796c-r17/t-1` from `git -c core.autocrlf=false -c core.eol=lf archive` of the tip. `linux/setup-info.txt` has the versions and the whole-tree text-file CR count (7: six spikes .bin + install.ps1). `linux/out/scenarios.txt` 7/7 green, `linux/out/mutants.txt` 17/17 killed (`linux/out/mut/` the per-mutant logs), `linux/memory.txt` the RAM reading. `linux/tree-compare.txt` is the tree check (all 11818 indexable entries equal the tip's blobs; 6 *.log files are skipped by git add because of .gitignore; the sha in `out/tree-sha.txt` was taken after install and build and is not comparable).
- Not run on Linux: nothing in this round needs git >= 2.38 (none of the mutants carries a git requirement).

## Open follow-up (round 18 candidate, not mapped)
`scheduler-fire-failed` L95 (the auditor path of a refused scheduled fire) was recorded as unreachable by the judge. The review of this round holds that it is reachable through human REST: an agent whose profile has a non-auditor role and a human-set forbidden key, scheduled as kind auditor, makes the Scheduler's startAuditor throw explicitRoleGrantCarryoverError (profiles/validate.ts, around :320 onward). Not verified or built here.

# Card cccf796c, DB B1 round 17 fix round: run records

Fix of the review's findings on `cccf796c-r17/`. Code commit `4f0c4daf` (scenario `db-recycle-resolved-a-stranded-across-restart-record-naming-the-real-successor-is-not-an-open-alert`, mutants m3813 and m3838); the later commits change records only.

## What changed
- m3813 (the open-alert read ignoring the event kind) was recorded as an equivalent. That was false: `latestRecycleFleetEvent` also selects `recycle_fleet_stranded_across_restart`, whose writer (`stampStranded`) files the same `detail.deadSuccessorId` key the id test reads. The new scenario plants ONE such event naming the real successor, readies the successor and reads the resolved count after the predecessor exits (0). m3813 is registered and killed by it. The equivalence row is removed from `gaps-round4.tsv` and `TRACEABILITY.md`.
- m3838 is m3816's text filtered to R-3 (the reclaimed-episode scenario), registered and killed by its no-resolved-event check.
- Cites corrected: the ready/stand-down branch of the halted watch is `service.ts:17810-17821` (rounds 14, 15 and 17), and the grant-carryover refusal is thrown in `resolveAgentSpawn` at `:3825-3835`, called from `startAuditor` at `:4753`.

## Windows
- `win-new-scenario.txt`: the new scenario green. `win-planted-scenarios.txt`: the three scenarios that use the planting helper (decoy, real, stranded plus the clean recycle) 4/4 green after the helper gained a kind argument.
- `win-mutants-a.txt` (+ `win-mut/`): m3813 and m3838 killed, rule-3 confirmed, `--log-dir`.

## Linux (WSL2 Ubuntu 22.04, git 2.34.1, node 22.22.1, pnpm 10.6.4)
- A fresh tree `~/cccf796c-r17f/t-1` from `git -c core.autocrlf=false -c core.eol=lf archive 4f0c4daf`, installed (`--frozen-lockfile`) and built. `linux/setup-info.txt`: tree sha 846934d0, 7 text files with CR (six spikes .bin + install.ps1). `linux/tree-compare.txt`: 11925 of 11926 indexed blobs equal the tip's; install.ps1 differs because it is pinned `eol=crlf`. The directory was removed afterwards.
- Every log in `linux/` starts with the `RAM-GATE MemAvailable=` line and ends with `EXIT=`: `sc-1.txt`, `sc-2.txt` (all 8 scenarios of the round green, 3 + 5), `mut-1.txt` to `mut-6.txt` (all 19 round mutants killed, rule-3 confirmed: 2, 3, 4, 3, 2, 5), `linux/mut/` the per-mutant logs (`mutant-report.json` holds only the last chunk's report).
- Not run on Linux: nothing in this round needs git >= 2.38.

## Not covered
The stranded event is planted: no live-manager route files it (see the row note). A boot reconcile that really strands a predecessor was not built.

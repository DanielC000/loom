# MCP B1 round 8 (card 58719103): run records

Tip under test: `95659145` (the round's commit; the tip this README is committed on top of changes only files under `judge/runs/58719103-r8/`).

| File | What it is |
|------|------------|
| `windows-scenarios.txt` | filtered run of the 4 new scenarios and 5 consumers of the changed fake engine (`pty-idle-report-snoozes`, `db-a-wake-that-fires`, two `mcp-companion-new-conversation` scenarios): 9 of 9 green, 93 checks |
| `linux-scenarios.txt` | the same filtered run on WSL Ubuntu-22.04: 9 of 9 green, 93 checks |
| `windows-mutants-m2840-m2849.txt` | m2840-m2849 on Windows against the committed tip: 10 of 10 killed by an assertion (rule 3 confirmed) |
| `windows-mutants-m2850-m2854.txt`, `windows-mutants-m2855-m2858.txt` | m2850-m2858 on Windows: 9 of 9 killed. These ran before the commit on the same scenario, mutant and fixture bytes as the tip (none of those files was edited between the run and the commit) |
| `linux-mutants-m2840-m2858.txt` | m2840-m2858 on WSL against the tip: 19 of 19 killed |
| `rig-pid-filter-removed-red.txt` | negative control for the companion rig's per-boot pid filter: with `judge/lib/companion.mjs` edited by hand to drop `e.pid === pid` from `results()`, `mcp-companion-rig-reads-each-companions-own-tool-result-while-another-companion-answers-the-same-tool-first` goes red on check (2) and (3), the first companion being handed the second one's `my_context`. The edit was reverted (`git diff` of `judge/lib` is empty) and the scenario is green on the restored library (`windows-scenarios.txt`). This is a hand mutation of a judge library, not a `run-mutants.mjs` mutant |

## WSL clone

Built from `git -c core.autocrlf=false -c core.eol=lf archive` of tip `95659145`, extracted into `~/loom-r8`, committed there with `git add -f .`, then `pnpm install --frozen-lockfile && pnpm build` (7 of 7 tasks successful). Tree equivalence: the blob ids of `git ls-files -s` in the clone against `git ls-tree -r` of the tip, 8447 paths each, 0 differ (compared with `Compare-Object -CaseSensitive` on the sorted `<blob id> <path>` lines).

## Mutants

Used m2840-m2858. Free: m2859-m2869. The m2675 survivor of round 7 stays recorded as unkilled in `gaps-round4.tsv`: no driven path reaches the fallback it removes, and this round did not find one.

## Not kept

A scenario that shortened the daemon's submit budget by environment variables and held the confirmation of a message for 25 s, to drive the give-up path of the TS test `worker-unconfirmed-delivery-signal` (L205-L213), never saw the daemon give up: composerDirtyLen stayed 0 and unconfirmedDeliveryMs read null in worker_list and in the worker's my_context. The cause was not established, the scenario was removed and the lines are listed as not asserted.

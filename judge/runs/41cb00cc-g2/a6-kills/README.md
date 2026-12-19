# A.6 mutant kills m4171 to m4192 with control m4199 (card 41cb00cc)

Run on judgebox (Linux, GitHub-independent) at commit `b5c0df642fff1e5cf594d05a4d9807ce95037f59`, tree `f2b09a0a903501f61cafd63ad9ac606889f1027c`. `judge/scenarios/**` and `judge/lib/**` at that commit are identical to c16d54d8's (the judged tree), and `packages/daemon` source is too. `git archive` of the commit, `pnpm install --frozen-lockfile && pnpm build` on the box through `ssh-run --keep` (it also ran the five a6 scenarios unmutated: `unmutated-timing/`, 5/5 green, 11.8 s to 66.5 s each), then `node judge/mutants/run-mutants.mjs --only <ids> --log-dir --report` directly in that kept tree, one family at a time, each with control `m4199` (which runs the five a6 scenarios unmutated) and rule-3 confirmation on (the killing scenario alone fails by assertion on the same check label 2 of 2 against the mutant and passes 2 of 2 unmutated). Run through `gated-run --remote judgebox` (scrubbed); the run dir was deleted afterwards.

| family | ids | result | log |
| --- | --- | --- | --- |
| ROLES | m4171 to m4177, m4199 | 7 of 7 killed, rule-3 confirmed, control green | `mutants-roles.txt`, `report-roles.json` |
| GRID | m4178, m4179, m4199 | 2 of 2 | `mutants-grid.txt`, `report-grid.json` |
| STOP | m4180 to m4184, m4199 | 5 of 5 | `mutants-stop.txt`, `report-stop.json` |
| LEAP | m4185 to m4188, m4199 | 4 of 4 | `mutants-leap.txt`, `report-leap.json` |
| FOLLOW | m4189 to m4192, m4199 | 4 of 4 | `mutants-follow.txt`, `report-follow.json` |

22 of 22 killed by assertion. `m4190` (the re-point records the previous branch's tip, rebuilt in this round) is killed by the scenario's re-point-record check ("the switch filed a second re-point record, from feat-b to the first branch at its tip, besides the create's"), not by a crash or the "switches back" check; `m4191` and `m4192` (create-path re-point dropped, and recorded on the old branch) are both killed by "the create filed one low re-point record, from the first branch to feat-b at its tip".

## Not evidence

Two earlier attempts through `ssh-run --mutants` (3 legs of 9 mutants, then 5 legs of 2 mutants; commit b5c0df642) are ABORTED, each ended `EXIT=124` at the 5400 s cap with no verdict, and are not part of any claim. Cause (a finding for the harness): at b5c0df642 `request.mjs` `planMatrix` added the full-judge identity control `m00-control-identity` to every mutants request, and `ssh-run` ran jobs in one lane, so every mutants leg spent hours on that control first. This holds only for trees before 397170ab0 (card c1ee074b), which is not an ancestor of b5c0df642: from there on the control runs only the union of the requested non-control mutants' filters, and for this a6 request that is the five a6 scenarios (pinned by `judge/ci/selftest.mjs`, card cd10f4f8; its red and green logs are in `judge/runs/cd10f4f8/`). A re-run of a6 on a tree with 397170ab0 has not been done.

## What this does not cover

Linux only (the a6 scenarios and mutants were not run on Windows in this round; the earlier Windows claim had no log and is withdrawn). The run is at b5c0df642, whose judge and daemon source equal the judged tree; later commits changed only records.

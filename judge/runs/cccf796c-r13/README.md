# DB B1 round 13 runs

Round 13 (card cccf796c) carries the round 12 first items and adds the killed-predecessor, ownership-transfer and merge_batch scenarios. Rows are in `traceability/b1-db-round13.tsv`; mutants m2907-m2925 are in `mutants/db-r13-mutants.mjs` (m2926-m2929 are unused and free).

Scenarios: `b1-db-r11-halted.mjs` (changed: whole-string forward-settle refusal, the transfer-failed positive control), `b1-db-r13-halted.mjs` (killed-and-archived predecessor, live-then-dead channel dedupe), `b1-db-r13-transfer.mjs` (transient and permanent wake failure of a recycle), `b1-db-r13-batch.mjs` (merge_batch drop events, merge_batch dedupe), shared helper `lib/halted-recycle.mjs`.

## Windows

- `windows-scenarios.txt`: the nine halted-recycle, ownership-transfer and merge_batch scenarios, 9/9 green, 103 checks. Run at commit 0016c1e3; the scenario, lib and fixture files are identical at the final tip (8d37af16 only adds `requires: { git: ">=2.38" }` to m2919-m2922 and regenerates the traceability files).
- The first mutant pass (`windows-a-reaped.txt`, m2907-m2925 in one run) was reaped by the harness at m2919 for low host memory (m2907-m2919 had reported, each killed and rule-3 confirmed; m2920 onward never ran; no JSON report was written for it). It was resumed from there: `windows-b` m2920-m2922 and `windows-c` m2923-m2925, all killed and rule-3 confirmed, each started after free physical memory read at least 2621440 KB.
- Every one of m2907-m2925 is therefore killed on Windows. m2912 and m2913 had an earlier UNCONFIRMED and a no-scenario-result run while a scenario file under edit had a syntax error; those runs are discarded, the kills above are from the final scenario state.

## WSL (Ubuntu 22.04, git 2.34)

A `git archive` of the final tip 8d37af16 (tree 52a04f4a, equal to `git rev-parse 8d37af16^{tree}`) was extracted into a fresh directory, committed there with `git add -f .` under `core.eol=lf` (the printed tree hash of that commit is 52a04f4a), installed with `--frozen-lockfile` and built.

- `linux-scenarios.txt`: 9/9 green, 90 checks, 2 skipped. The two merge_batch scenarios skip (`PARTIAL`) because git 2.34 lacks `merge-tree --write-tree` (needs 2.38), so the merge_batch drop-event and dedupe checks are run on Windows only.
- `linux-a` m2907-m2910, `linux-b` m2911-m2915, `linux-c` m2916-m2925: every mutant that ran is killed and rule-3 confirmed. m2919-m2922 are `SKIPPED (requirement)` on this git (declared `requires: git >=2.38`), never counted as killed.

## What is not covered

- The merge_batch rows (`merge-batch-drop-reasons`, `merge-batch-dedupe`) are verified on Windows only; the Linux leg skips them for the git version. A Linux host with git 2.38 or newer is an unrun platform.
- The three reasoned rows (`recycle-reattempt-watch-standdown`, `wake-survives-failed-delivery`, `reconcile-pass-a-task-map-live-update`) have no scenarios.
- No full judge pass was run (per the round process). Consumers of the changed files: `b1-db-r11-halted.mjs` now imports `lib/halted-recycle.mjs`, which only that file and the round 13 scenarios use.

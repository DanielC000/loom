# DB B1 round 14 runs

Round 14 (card cccf796c) carries the round 13 review items and maps five more DB rows. Rows are in `traceability/b1-db-round14.tsv`; mutants m2926, m2928, m3170-m3179 are in `mutants/db-r14-mutants.mjs` (m2927 is a discarded draft, see below; m2929 and m3180-m3195 are unused).

## Round 13 first items

1. The merge-batch-drop-reasons and merge-batch-dedupe row notes in `b1-db-round13.tsv` now say they skip on git <2.38, so are verified on Windows only.
2. `b1-db-r13-batch.mjs` (dedupe): while the gate is held a raw `merge_batch` call (not the settled-polling helper) answers `pending` under an op id equal to the one merge op row in the judge-owned DB, still unsettled, with the gate run once; after the release both settled callers carry that op id. m2922 is killed at that held-state check on Windows (`windows-mut-b`), m2928 (counter-keyed, deterministic) likewise. Both are skipped on WSL (git 2.34).
3. wake-survives-failed-delivery: the reason is restated (boot order is fixed in code, a queued result cancels the wake like a delivered one) and the dead-owner half is now built, row in `b1-db-round14.tsv`.
4. `b1-db-r13-transfer.mjs`: the absence check "no transfer-failed event under the successor" has an in-scenario positive control (a second manager's recycle under the permanent plant files one). m2926 files the event under another kind and is killed at that control.
5. The plantOnce autocommit note is in the ownership-transfer row of `b1-db-round13.tsv`.

## Rows (b1-db-round14.tsv)

merge-confirm-solo-owner-recycle (2 scenarios, m3170, m3171), wake-auto-cancel-on-settle (m3172, m3173), recycle-manager-halted-successor-dies (A only; m3174-m3176), wake-survives-failed-delivery (m3177, m3178), recycle-reattempt-watch-standdown (S-D only; m3179). Every TS line is accounted by `check-row-notes.mjs`.

## Windows

- `windows-scenarios.txt`: the 36 scenarios of the changed files and their consumers, 36/36 green, 369 checks.
- Mutants: `windows-mut-a` (m2926, m3170-m3173; its summary file was overwritten by an overlapping first run, the per-mutant logs and `windows-mut-a-report.json` are the record), `windows-mut-b` (m2922, m2928, m3174-m3179; m3172 was first "killed" only by a setup wait timing out (`windows-mut-a-report.json[4]`, firstPass crash-or-error-only, rerun in `windows-mut-c`); m3176 and m3179 were NOT KILLED there, killed only by a setup wait timing out), `windows-mut-c` (m2926, m3170-m3175 repeated after the setup waits were made soft; m3176 and m3179 then died on a `TypeError` reading a missing event), `windows-mut-d` (m3176 and m3179 after reading the event with optional chaining: both killed by assertion and rule-3 confirmed). Every one of m2922, m2926, m2928, m3170-m3179 ended killed by assertion and rule-3 confirmed.

Every Windows mutant report records `judgeDirty:true`. `mutants/confirm.mjs` computes it as `git status --porcelain -- judge`, which counts untracked files, so it is flagged by uncommitted files under `judge/` (presumably the run-log directories of the run itself; not separately confirmed per run). `packagesDirty` is false in every report; the Linux reports record `judgeDirty:false`.

## WSL (Ubuntu 22.04, git 2.34)

A `git archive` of tip e9784eb8, extracted into `~/cccf796c-r14`, committed there with `git add -f .`, installed and built. The WSL tree hash differs from the repo's (`0a59bb2` against `3817126e`) because the directory still held `node_modules` and build output from a first setup run that the harness reaped for low memory; all 9144 paths of the repo tree are present with the same blob ids (checked with `ls-tree`), the difference is extra files only.

- `linux-scenarios.txt`: 36/36 green, 182 checks, 20 skipped (the merge_batch scenarios skip on git 2.34).
- `linux-mut.txt`: 11/11 run mutants killed and rule-3 confirmed (m2926, m3170-m3179); m2922 and m2928 `SKIPPED (requirement)`.

## Findings

- m2927 was a mis-built draft: its key suffix was `Date.now() % 2`, so two calls got the same key about half the time and the mutation then did nothing. Its first pass killed it and rule-3 ended UNCONFIRMED (`windows-mut-a`). It is recorded in `traceability/gaps-round4.tsv` and redone as m2928.
- A hard stop (sessions route) of a halted successor that reached ready and finished a turn was not reclaimed within 30 s (60 s in the first run) on the real daemon (consistent with watchHaltedRecycleSuccessor, service.ts:17782, stand-down branch :17810-17821: the watch stands down once it observes the successor alive and ready, so a later stop is outside it by design; TS A4/A5 depend on death inside one poll gap, which the judge cannot time black-box). The two scenarios that assumed it were dropped; the lines are Not asserted with that reason. A timeout, not proof.
- WITHDRAWN finding: an earlier note said a second manager on a project resets the first manager's in-flight call. It is false. The reset was the scenario failing on `c.manager(project)` (HTTP 400, "another agent in this project is already named mgr", the judge helper reuses the agent name), after which the harness tore the daemon down and reset the open request. Probes (scenario removed afterwards, Windows; the numbers below are unrecorded observations, not in any committed probe file, all seven probe runs ended with 0 checks): a held `worker_merge_confirm` answered `pending` after 12.1 s with no other call, with a GET, with an agent create on the same project, and with an agent create on another project; with the helper's duplicate-name 400 it was reset (ECONNRESET, about 100 ms after the failure, 2 of 2 runs); with a real second manager on the same project (a distinct agent name) both managers stayed live and the first call still answered `pending` after 12.1 s. Not a product bug.

## What is not covered

- merge_batch rows (round 13 and the dedupe change) run on Windows only; a Linux host with git 2.38 or newer is an unrun platform.
- The halted-successor-dies row covers sections A only; A2-A6 and B-H are Not asserted. The S-A, S-B and S-C sections of the reattempt row are Not asserted.
- No full judge pass was run.

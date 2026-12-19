# Card b69002d1: the task-claim refusal of a worker resume (record 936dd348)

Reference behaviour: primary commit 5c9b9182b, TS test `packages/daemon/test/resume-refuses-occupied-task.mjs` (reference copy, sha 12c61c67). The frozen v0.32.0 tag has no claim check on resume (no `TASK_CLAIM_RESUME_REFUSAL_PREFIX` in `packages/daemon/src`), so this is tracked in `judge/traceability/reference-sync.tsv` (four rows keyed `5c9b9182b`, next to the two family D rows), not in the B1 inventory, which is the frozen corpus by design.

## What was added

- Five scenarios in `judge/scenarios/b1-db-r19-task-claim.mjs` (the filename keeps its round-19 name; it is not a B1 round): restore and REST resume with `allowSuperseded`; merge in flight; spawn in flight; boot fleet-resume skip; crash-recovery skip.
- Mutants m4990 (control) to m4999 and m5001 in `judge/mutants/task-claim-mutants.mjs`.
- A `release` mode of the git stand-in (`judge/fixtures/git-shim.mjs`): the matching git call is held until the file named by `releaseFile` exists, then runs the real git. It logs a `released` record in calls.log saying by `file` or by `expiry`. Selftest `judge/tools/git-shim-release-selftest.mjs` (run before every judge run) asserts `file`.

## Routes, PLANTED state

- Restore, resume, merge in flight, spawn in flight: product routes (`worker_stop`, `worker_spawn`, `worker_merge_confirm` with a held real gate command, `POST /api/sessions/:id/restore|resume`). The spawn is held inside the daemon's own `git reset --hard`: a spawn onto a stopped worker's task re-attaches its kept worktree, so there is no `worktree add` to hold.
- Boot scenario: the two rows of the task are the product's own, with no `task_id` rewrite. The first worker exits through `FAKE:EXIT` with crash recovery off (an exited, UNRETIRED row), then `worker_spawn` gives its task to a second. A worker stopped by `worker_stop` cannot be used: it is retired, and the boot refuses it as "administratively retired" before it reaches the claim (observed: it was filed as an unexpected failure). **PLANTED**: the `restart-intent.json` is hand-written (a real `daemon_restart` captures live sessions only; precedent `b1-pty-r2-restart.mjs`), and a third worker's `engine_session_id` is rewritten to an id with no transcript so one resume fails for a different cause.
- Crash scenario: **PLANTED**, one worker row's `task_id` is rewritten to its sibling's in the stopped daemon's DB after a real SIGKILL (`Daemon.killEditStart`), plus the same bogus engine id. The exited-sibling route was NOT tried for this scenario; the crash recovery's candidates come from rows live at the kill and the product never lets two live rows share a task, so the plant is kept.
- No "no route" claim is made.

## TS-line accounting of resume-refuses-occupied-task.mjs (sections A-L)

Asserted by the scenarios: L98 (the holder is live), L103-L106 (A: REST resume refused, reason names the holder, nothing spawned, holder stays; the worker is archived and the reason is compared whole), L113-L114 (B: restore refused, the row stays archived and exited), L129 (D: no live holder, the resume succeeds; read through the restore door in scenario one and a settled merge in scenario two), L146 (F: the second row of one task is refused, read through the boot and crash scenarios), L151 (G: resuming the live holder answers 200 with the row live; the "no spawn" half is read by one check that only the Windows run of m5001 can fail), L157-L158 and L161 (I: merge in flight refuses, row stays exited, resumable after it settles), L167 (J: spawn in flight refuses), L191 (L: the held worker is not in the failed list and has no entry failure; a control failure is present, so the event itself is not absent as in the TS test), L198 and L200 (H: 409 on resume and restore, compared whole).

Not asserted, unit-only by design or unobservable:
- L92: the constant is only read through whole error strings.
- L119, L122 and the DB-live half of L145 (C and F): a row that is only live in the DB, with no engine, never exists at a resume in the judged flows (the boot and the crash recovery mark rows exited before they resume any). Mutant m5000 (the claim judges a holder by its DB flag) SURVIVED, so these are not asserted; L145's "the first resumes" half is only incidental.
- L134 and L137 (E): the different-task and non-worker controls were not built.
- L170 (J): after a spawn settles the judge's resume is refused for the NEW live worker, a different state, asserted on its own in scenario three but not the TS line.
- L174-L175 (K): `findTaskClaimRefusal` is in process; the crash scenario reads its only caller.
- L190 (L): `taskClaimSkipped` and its reason are not observable; the only trace is a console line.

The crash-recovery skip at reference `service.ts` :9903-:9904 has no TS test line; scenario five and m4999 are its only pin.

## Runs (the final ones are the r2- and gh-win rows)

| What | Where | Result |
|---|---|---|
| Linux scenarios, judgebox, judge commit 1cd0d6de680540bf6600a0cbf6cb9a753d9af536 | `r2-linux-scen/`, `r2-linux-scenarios-gated.txt` | 5/5 green, 41 checks |
| Linux mutants, same commit | `r2-linux-mut/`, `r2-linux-mutants-gated.txt` | m4990 and the whole-judge m00 control green; m4991-m4999 each killed, rule-3 confirmed. m4993 is killed by `seq-finding-resume-ignores-the-task-holder` (the older scenario that pins the REST resume 409). m5001 is `platforms: ["win32"]` and was not run on Linux |
| Windows local, same commit, all five scenarios | `r2-win-scenarios.txt` (first line names the judge commit and that no tracked file was dirty) | 5/5 green, 41 checks, RAM gate at the real floor |
| Windows GitHub run 47516863544, judge commit d74a6d0e3d2daba0c10e34c80ff1efd916b2042c (source tree 93ef3f26) | `gh-win/m<num>/` (verdict.txt, provenance.txt, report.json, mutant-log.txt per mutant, SUMMARY.txt); mapping below | m00 and m4990 controls green; m4991-m4999 each killed, rule-3 confirmed. This ran the ROUND-1 scenario text; the round-2 run in the next row superseded it |
| Windows GitHub run 47522528144, judge commit 46633661e47b21246afb5c2b218ad0478824ca3f (source tree dbdfb52f83145be144d8b81d111c0d185f444edb), the ROUND-2 scenario text | `r2-gh-win/m<num>/` (same file scheme as `gh-win/`; SUMMARY.txt from the collector) | 12 jobs, all EXIT=0: m00 and m4990 controls green; m4991-m4999 and m5001 each killed, rule-3 confirmed, by assertion. m5001 is killed by the no-op check (`expected 1 got 2`), so its Windows kill is now committed evidence |
| Selftest of the stand-in at commit 1cd0d6de6 | `r2-selftest-green.txt`, `r2-selftest-red-shim-ignores-the-release-file.txt` | green; red with one mutated line (the release-file test replaced by `true`): `the held call was released by the file, not by its expiry` FAILs |
| Round 1, kept as history | `linux-scen-r1/`, `linux-scen/`, `linux-mut/`, `linux-*-gated.txt`, `r1-*`, `r1-survivors/` | Linux at 68b41a029 and b1d27e751 (older scenario text; the survivors m5000 and m5001 are in `r1-survivors/` and `linux-mut/`) |
| Early development logs, NOT evidence | `dev-win-s1..s5.txt`, `win-scenario-1.txt` | run on an uncommitted working tree before the scenarios last changed (s4 and s5 before b1d27e751); no judge commit was recorded; superseded by `r2-win-scenarios.txt` |
| Early selftest logs, run WITHOUT a working RAM gate (`--min-kb 1`) | `selftest-green.txt`, `selftest-red-shim-releases-at-first-poll.txt`, `selftest-green-r2.txt` | kept, superseded by the `r2-selftest-*` pair above (which waited on the real floor of 2621440 KB) |

`gh-win` and `r2-gh-win` short paths map to the collected files as `judge-windows-<id>/windows-<id>{.txt,-provenance.txt,-report.json,-logs/mutant-<id>.txt}` for `<id>` = the mutant id, in this order: `verdict.txt`, `provenance.txt`, `report.json`, `mutant-log.txt`. Ids: m00 `m00-control-identity`; m4990 `m4990-control-identity-task-claim-scenarios`; m4991 `m4991-restore-route-maps-no-claim-refusal-to-409`; m4992 `m4992-allow-superseded-lifts-the-task-claim`; m4993 `m4993-allow-superseded-lifts-the-claim-seen-by-seq`; m4994 `m4994-live-holder-reason-says-re-spawning`; m4995 `m4995-merge-in-flight-does-not-refuse-the-resume`; m4996 `m4996-merge-in-flight-reason-says-re-spawn`; m4997 `m4997-spawn-in-flight-does-not-refuse-the-resume`; m4998 `m4998-boot-fleet-resume-files-a-claim-refusal-as-a-failure`; m4999 `m4999-crash-recovery-counts-a-claim-refusal-as-a-failure`. The files are byte-identical to the collected ones (their line endings in the working tree follow the repo policy; the committed blobs are unchanged).

## Survivors and unknowns

- **m5000** (the claim judges a holder by its DB flag instead of a live process): survived on Linux in round 1 (`r1-survivors/`) and is not registered. Not observable in the judged flows (see L119/L122 above). A "recorded after a try" row is OWED in `gaps-round4.tsv` (another card owns that file).
- **m5001** (resume of an already-live worker no longer returns at once, so a second engine is started): killed by the no-op check on Windows (a local run: `expected 1 got 2`, a second engine booted for the holder) and SURVIVES on Linux (round-1 and round-2-prior logs in `r1-survivors/` and `linux-mut/`). The cause of the platform difference is UNKNOWN; it was not found within the bounded effort. It is registered `platforms: ["win32"]`; its Windows kill is rule-3 confirmed in the round-2 GitHub run (`r2-gh-win/m5001/`). A `gaps-round4.tsv` note for the Linux survival is OWED.

## Not done / gaps

- `gaps-round4.tsv` rows for m5000 and m5001 (OWED, see above).
- The sweep scenarios were not re-run: no routes.tsv or tools.tsv was regenerated.
- No full judge pass, per the round process.

Later note (card 49cfcb31, round 5): the `gaps-round4.tsv` rows for m5000 and m5001 that this README calls OWED were added on card 49cfcb31 (rows "task-claim round 2 (card b69002d1)"), so they are no longer owed; the text above is left as written at the time.

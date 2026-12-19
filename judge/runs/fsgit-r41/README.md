# fs-git B1 mapping round 41 (card 0676103d)

Rows: the five P8-6 git-foundation tests the plan checkpoint named (46 TS check rows), taken smallest-first from `b1-by-step.mjs` (earliest port step with unmapped fs-git tests). Round file: `judge/traceability/b1-fsgit-round41.tsv`. Reference copy pin 313af381; every line cited is from this worktree's `packages/daemon`.

## Row verdicts

| TS test | Rows | Built | Not asserted |
|---|---|---|---|
| pass-a-own-row-cleanup-deletes-branch | L67 L68 L72-L77 | L67, L68 (setup reachability), L72, L73, L74, L75 | L76, L77 (counts, no route) |
| identity-fallback-probe-residue | L74-L77 L80 L89 | none | all six: the probe's pin refusal needs a flip at probe time that only the in-process seams give (see the row note) |
| git-writer-pause-admission-timing | L64-L69 L79-L84 L94-L100 | L68, L69, L83, L84, L98, L99, L100 | L64, L79, L94 (the lease is NOT yet taken while queued: no anchor, `no-route-greps.txt` grep 3) |
| reconcile-pass-b-stale-project-map | L82-L84 L105 L108 L116 L117 | all but L117 | L117 (the pruned count) |
| worktree-remove-locked-residue | L60 L62 L67-L72 L80 L99 L103-L106 L124 L125 | L60, L62, L69, L70, L72, L80, L99, L105, L106, L125 (as its effect) | L67, L68, L103, L104 (return values), L124 (a throw) |

Scenarios (all in `judge/scenarios/b1-fsgit-r41-*.mjs`): the boot cleanup-only scenario, the git-writer lease scenario, the Pass B project-map scenario, the locked-residue scenario.

The in-hold lease read of the git-writer scenario (exactly one holder while the route's own locked git call is held) is an ADDITIONAL check, not a TS row: the TS test holds the lock from outside and so cannot make it. It is what kills m7613-m7615.

## Premise findings (TS decisions re-examined, KEEP / UPDATE / OBSOLETE)

- 79b8d8a9 / 1a858805 (`removeWorktree` uses `-f -f` against a locked admin record): **UPDATE**. The reference no longer runs `git worktree remove`: it removes the directory and then runs `worktree unlock` and `worktree prune` under the canonical lock (worktrees.ts:2203-2210, decision 83e0573a). The outcome the TS test names (no directory, no admin record, the path can be added again) still binds and is what the scenario reads; m7616 pins the `unlock`.
- e34d475c (the own-row cleanup-only path deletes the branch at its landed tip when nothing retains it): **KEEP**, pinned by m7610 and m7611.
- 6e6b342d (the vault-pause lease is taken inside the canonical lock, at admission): **KEEP**; the in-hold read pins "inside the lock" (m7613-m7615), the "not before the lock" half is not assertable black-box (grep 3).
- c1161989 (Pass B rebuilds the project map fresh): **KEEP**, pinned by m7617.
- f4da727f (the identity-fallback probe runs before the squash): **KEEP**, not mapped (reasoned row).
- Corrections to my own checkpoint: the lease scenario's held call is the route's own locked git call, not a held foreign lock; the dirty-worktree refusal at gate spawn (mcp/orchestration.ts:5154) means the locked-residue scenario needs a project with no gate command, which I had not predicted.

## Mutants (m7610-m7617; predictions are in `judge/mutants/fsgit-r41-mutants.mjs`, written before any run)

Linux (judgebox): all eight killed, each rule-3 confirmed, control `m00` green. Observed kill lines match the predicted ones.

Windows (GitHub runner, run 49910590627, snapshot 830abe340086b10b4f675d640efc631ecb275ccd, logs in `gh-win/`): seven of eight verified on that run, m7616 not (its scenario was red on Windows); m7616 is verified by the re-run below.

| id | Windows |
|---|---|
| m7610, m7611, m7612, m7613, m7614, m7615, m7617 | killed at the same line as on Linux, confirmed (two mutated runs red at that check, two unmutated runs survived) |
| m7616 | first run (49910590627): not verified, it died at "(locked) the admin record is gone" but its status was `unmutated-red`. RE-RUN after the scenario fix (run 49918772923, snapshot b617ff42cc76bade7ecdf1f564c27400fd91e9ca, logs in `gh-win2/`): VERIFIED on Windows, `firstPass: killed` at "(locked) the admin record is gone, no ghost residue", confirmation `confirmed` (rule 3) |
| m00 control | first run: EXIT=1 (the forced-confirm scenario failed on Windows, voiding only m7616). Re-run (49918772923): EXIT=0, `report.json` is `[]` |

## Windows scenario result (snapshot 2378ad0a6481b73fc83d21ac5fd78fdd94ff8cf7, run 49910590967)

First run: Linux 4/4, Windows 3/4. The forced-confirm scenario (the locked, plain and unregistered cases) was red on Windows and NOT verified there; the boot cleanup-only, git-writer lease and Pass B scenarios were green.

RE-RUN after the scenario fix (run 49918772867, snapshot 717ac9225fd2f8329e2f8aa18c9225f749c583fe, source merge 242b85786 = rust-port f3d448a52 + 3c67a8b0d, logs in `win-scn2/`): Windows 4/4 and Linux 4/4, EXIT=0 on both, 43 checks. The forced-confirm scenario is now VERIFIED on Windows. The first-run history below is kept as the reason for the fix.

The red one fails inside the scenario's own PLANT step (scenario line 49, `git worktree remove --force` of the stray worker's worktree, before any product call for that worker): "failed to delete ...: Permission denied". That worker's fake engine is still live with its cwd in that directory (the daemon log shows its spawn with that cwd and no stop before the failure); the locked and plain workers pass their removals because the daemon hard-stops their engines inside the confirm first. No assertion about the product ran for the unregistered case. The fix (stop the stray worker, wait for its exit, then plant) is in commit 0a5bc470a.

| id | Killed at |
|---|---|
| m7610 | "the branch is deleted" (the directory check before it stays green) |
| m7611 | "the worktree directory is removed" |
| m7612 | "[checkout] after it answers no lease file is left (TS L69)" |
| m7613 | "[checkout] while its locked git checkout is held ... exactly one lease holder" |
| m7614 | the same read for createBranch |
| m7615 | the same read for commit |
| m7616 | "(locked) the admin record is gone, no ghost residue" |
| m7617 | "(victim) the worktree of the deleted project is left on disk" |

Not shown by these mutants: the control worktree's removal in the Pass B scenario (L108) is asserted but has no mutant of its own; it is also the anchor of the victim read (a boot that removed no control worktree would fail the anchor wait and then both checks).

## Evidence

- `leg-s1.txt` .. `leg-s4.txt`: the first four scenario legs, all RED (a merge_request count that does not exist, a cumulative stand-in count, the project read route, the dirty-gate refusal, a 151-character label, a by-value compare). Kept as the history of the fixes, not cited as passes. `leg-s2-ABORTED.txt`: a leg I stopped because I had passed `--only r41`, which matches no id.
- `leg-s5.txt` and `scn/`: the final scenario leg, 4 of 4 green, Linux, commit d178d55e5 (no scenario or mutant file differs from it at the landing tip).
- `leg-m1.txt` and `../r41m/`: the mutant leg (collected under `judge/runs/r41m` because the failure-record names are 209 characters long and `judge/runs/fsgit-r41/mut` would exceed the 200-character path cap).
- `no-route-greps.txt`: the "no route" greps with their positive controls.
- `remote-request-scenarios.json`, `remote-request-mutants.json`: the Windows requests the Lead pushed (tags `r41-scn`, `r41-mut`).
- Fix round (scenario edit, commit 0a5bc470a: the stray worker is stopped through `worker_stop`, and the scenario waits for it to be archived and exited, before the plant remove; no assertion reads that engine as alive, so none changed). `leg-s6.txt`: a usage error of mine (`--run-s` passed to `ssh-run` instead of `gated-run`), nothing ran. `leg-s7.txt` and `scn2/`: the forced-confirm scenario alone on judgebox (Linux) at 0a5bc470a, EXIT=0 (the log lists no per-check lines, only the EXIT and the planned id in the provenance). Linux could not show the bug (Linux deletes a live cwd), so this leg proves the edit breaks nothing there, not that Windows is fixed.
- `remote-request-scenarios-2.json`, `remote-request-mutants-2.json`: the Windows re-run requests (tags `r41b-scn`: all four scenarios, Windows + Linux; `r41b-mut`: m7616 only, Windows). The snapshot must be made from a tip at or after 0a5bc470a.
- `win-scn/`: the Windows scenarios run, collected (`--snapshot 2378ad0a...`), including the failing forced-confirm log as evidence.
- `win-scn2/`: the Windows re-run of the scenarios (`--snapshot 717ac922...`), collected directly. `gh-win2/`: the Windows m7616 re-run (run 49918772923, snapshot b617ff42...). `collect.mjs` into the repository refused it (4 paths over 200 characters), so it was collected into the scratch folder and re-homed the same way as `gh-win/` below (12 files, `gh-win2/map-sha.tsv`, all rows equal at copy time; layout `m00/`, `m7616/`).
- `gh-win/`: the Windows mutants run (run 49910590627), re-homed under short names (Lead ruling). `collect.mjs` into the repository refused it (36 paths over 200 characters, up to 301); the same collect into the session scratch folder (outside the repository) ended with 63 files, and each file was copied byte for byte with `cp` to `gh-win/m<num>/` (`m00` is the control): `log.txt`, `provenance.txt`, `report.json`, `failure-<n>.txt` (in order of the timestamp suffix), `mutant-log.txt`, plus `SUMMARY.txt`. `gh-win/map-sha.tsv`: one row per file (64), columns original collect-relative path, new path, sha256 of the original, sha256 of the copy; all 64 rows equal at copy time. The repository EOL guard may rewrite line endings of the copies later, so the table records the byte-for-byte copy. Longest path under `gh-win/` is 48 characters. The Windows verdicts above are read from the copied `report.json` files.

## Not covered

- Windows: nothing named is left unverified. The stop-first edit means the unregistered case's confirm runs on an exited worker (no assertion distinguishes it).
- The queued-lease-absent rows (L64, L79, L94) and the identity-probe rows: dispositioned with reasons above.
- The locked-residue scenario's "(unregistered)" case reads the effect (the directory is removed) after a plain `git worktree remove --force` plant; whether a second route (a boot sweep) would remove the same directory is not read.

## Breaches and disclosures (my own)

- One `sed -i` on a tracked scenario file of mine (removing an unused import).
- Two Bash commands piped git's stderr through `grep -v`/`tail` (the CRLF warnings).
- A first box leg was started with its stdout redirected to /dev/null; its log is the gated-run log (it failed on the unescaped `JUDGE_SCRUB_EXTRA_HOMES` before running anything, and no log was written).
- I stopped one background gated-run (`--only r41`) by its task id; a `gated-run-*` temp dir under the OS temp folder may remain from it (not identified among other sessions' dirs, so not deleted).
- `known_hosts` in this folder is the ssh known-hosts file of my box calls; it is untracked and is not committed.

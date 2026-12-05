Worker-idle B1 round 5 fix round 2 (card c570c086): re-run records after merging rust-port (pty round 7) and the review fixes to the round 5 records and to the recycle scenario.

What changed: `b1-idle-r5-purge.mjs` gained an in-scenario positive control for the successor's absence check (the successor's own kickoff "successor: carry on" is in `promptsOf(next.id)`); the `b1-pty-round8.tsv` notes were corrected (L133 is a setup check, L141 not asserted, L142 asserted in part); `judge/README.md` lists m3040 among the git >=2.38 mutants.

Windows (commit 2342772b for the scenario, `core.autocrlf=true`, each run after the 2621440 KB free-memory gate):
- `win-scenario.txt`: `--scenario-id` of the recycle scenario, green (230 s).
- `win-negative-control.txt`: the same run with the control's string temporarily changed to "successor: carry off" (not committed): the scenario is red on `(b) the successor was handed its own kickoff ... expected true got false`, so the check can fail.
- `win-mutants-<id>.json`, `win-<id>.txt`, `win-logs-<id>/`: m3030-m3040, one per run, rule 3 on, each `killed (rule-3 confirmed)` (11/11). `win-drive.log` has the exit codes and durations. The mutant records carry the judge sha and `judgeDirty:true` for the same cause as in `c570c086-r5fix/README.md` (untracked run output under `judge/runs`).

WSL (Ubuntu 22.04, git 2.34), `wsl/`: a clone of `git archive` of tip 6da5ce51 (core.eol=lf, `git init`, snapshot commit whose tree hash fe8d4e0acb3b4b5ea186d686e7c0f6e1b7cab276 equals the tip's, `pnpm install --frozen-lockfile`, `pnpm build`).
- `wsl/wsl-scenario.txt`: the recycle scenario, green (215 s).
- `wsl/wsl-mutants-<id>.json`: m3030-m3039 each `killed (rule-3 confirmed)` (10/10); m3040 exit 3, `SKIPPED (requirement)` (git older than 2.38), so m3040 is killed on Windows only.
- The first WSL driver start died with the VM going idle before running anything (no records); the second ran under a persistent `wsl.exe` process. The memory gate was never bypassed.

Not run: the mutants killed by other files (m3041-m3043, m2710-m2713, m2379, m1893-m1897), whose scenarios this round did not change; no full judge.

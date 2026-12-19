# Card 4b3ec01e: compute-host surface owned in `docs/port-order.md` section 7

Each log is one `judge/tools/gated-run.mjs` run (RAM gate on the first line, `EXIT=` on the last) on a fresh `git archive` extract with `git init -q && git add -A`, on the Windows host. No Linux leg was run.

## Round 1 (tree 166b774b9, hosts owned by P8-7; superseded by round 2)

| Log | Command | Result |
|---|---|---|
| `green-1-scenario-step-check.txt` | `scenario-step.mjs --check` | exit 0 |
| `green-2-scenario-step-regen.txt` | `scenario-step.mjs` | exit 0; the log shows only the counts line, not the working-tree state, so it does not itself prove the regenerated file equals the committed one (round 2 does) |
| `green-3-build-matrix-check.txt` | `build-matrix.mjs --check` | exit 0 |
| `green-4-scenario-step-selftest.txt` | `tools/scenario-step-selftest.mjs` | exit 0 |
| `red-scenario-step-at-f24adb209.txt` | `scenario-step.mjs` at the parent | exit 1, "section 7 does not own 6 inventory entries" |

The first `build-matrix.mjs --check` attempt of round 1 failed with "git tag v0.32.0 is missing" and its log was overwritten by the rerun recorded as `green-3`. `git archive` carries no tags, so the tag was copied into the extract with a local `git fetch` from the worktree's own repository (no remote contacted); the same copy was done in round 2.

## Round 2 (tree 2e75821d5, hosts owned by P8-9, mainline-trust by P8-8, recycle by P8-7)

| Log | Command | Result |
|---|---|---|
| `round2-green-1-scenario-step-check.txt` | `scenario-step.mjs --check` | exit 0 |
| `round2-green-2-scenario-step-regen-and-git-status.txt` | `scenario-step.mjs`, then `git status --porcelain` | exit 0; 0 lines other than the staged adds, so regenerating changes no file |
| `round2-green-2-attempt1-enobufs.txt` | the same, first attempt | exit 1: my helper script overflowed the default child-process buffer on the full porcelain listing; kept as evidence, replaced by the log above |
| `round2-green-3-build-matrix-check.txt` | `build-matrix.mjs --check` | exit 0 |
| `round2-green-4-scenario-step-selftest.txt` | `tools/scenario-step-selftest.mjs` | exit 0 |
| `round2-red-scenario-step-at-f24adb209.txt` | `scenario-step.mjs` at the parent f24adb209 | exit 1, the same 6 `/api/hosts*` paths unowned |

Not covered: Linux. Of the readers of `docs/port-order.md`, `judge/lib/sweeps.mjs` calls `parseOwnership` on every section 7 table but uses only its `.prunes` (the Sweep prune rows, unchanged here); `scenario-step.mjs` and `build-matrix.mjs` are the checks above.

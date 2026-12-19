# REST/hook B1 mapping, round 8 (card df9ab64d): run record

Tip the code was run at: commit 2bfdf504 (clean tree: `git status --short` printed nothing before the Windows run). Later commits of this round add only this record and the removal of scratch logs.

## Windows

- Scenarios (`windows-scenarios.txt`): `node judge/run.mjs --filter rest-skill-permission-widening,rest-released-skills,rest-repos-registry-refuses,hook-engine-session-rotation,rest-retained-worktrees-leave-out,rest-bundled-profile-state`: 6/6 scenarios green, 258 checks, 0 skipped, 0 engines outlived a stop.
- Mutants (`win-mut-a.txt` to `win-mut-d.txt`, per-mutant logs and `mutant-report.json` in the matching folders): every mutant through `run-mutants.mjs --only`, rule-3 confirmation on. Control m3000 green (108 s); m3001-m3029 all killed by an assertion and confirmed (9/9, 4/4, 4/4 and 12/12 in the four chunks, 0 unconfirmed, 0 order-dependent).
- The free RAM was read in a loop before every run until the free physical memory was at least 2621440 KB.

## WSL (Ubuntu 22.04)

- A fresh clone of the tip made with `git archive` into a private directory (never `~/loom-rust`), `git init`, `core.eol=lf`, `git add -f .`, then `pnpm install --frozen-lockfile` (exit 0) and `pnpm build` (exit 0). The install and build logs are not kept: they carry the WSL home path.
- Tree equivalence: the sorted `blob-sha path` listing of `git ls-tree -r <tip>` in the Windows repository and of `git ls-files -s` in the clone are identical, 8576 files, sha256 of the listing `88fd7d433eea5a8ab7b68d6f26562895c31f659c796f31902f7444b038af787c` (`wsl-run-console.txt`).
- Scenarios (`wsl-scenarios.txt`): the same filter, 6/6 green, 258 checks, 1 skipped. The skip is the (C2) case-flipped spelling of the repos scenario, which is skipped off Windows on purpose (another case is another directory on POSIX), so that scenario prints PARTIAL.
- The mutants were run on Windows only.

## Mutant ids and unkilled mutants

- Range m3000-m3029: all 30 are used (m3000 control, m3001 the round 7 profile guard, m3002-m3009 skill widening, m3010-m3017 released skills, m3018-m3023 repos registry, m3024-m3027 engine rotation, m3028-m3029 retained worktrees). None is free.
- The ids were renumbered once, before the final runs, after the first allocation had overspent the range. `pre-renumber-logs/mut-r-c.txt` and `mut-r-d.txt` are the two runs of the first numbering whose mutants SURVIVED (there called m3023 and m3026), and `trial-ret.txt` is the run where the liveness-only protection mutant survived (there called m3029). `trial-ret2.txt` is the first run of the final m3029, which drops both arms and is killed. The three survivors are not in the mutant list; each is recorded with its exact find and replace text in `judge/traceability/gaps-round4.tsv`.
- m3023-before and m3026-before drop the readopt's placement record; the scenario cannot tell a placed copy from an unplaced one. A possible reason is that the next session's injection places the identical store copy either way, which was not checked. Not proven equivalent.
- The liveness-only variant of the protection mutant survives, probably because the boot's own protected set already covers a worker it resumed (read in the code, not separated by a run). Not proven equivalent.

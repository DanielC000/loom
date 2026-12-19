# Card 25252186: decrypt never creates the secret key

Port of primary 6d4f68b0e (decision 4893d7f5). Notes: `docs/cutover-notes.md`, section "loom-keys, loom: decrypt never creates the secret key".

Evidence (all through `judge/tools/gated-run.mjs --remote judgebox`, `--locked`, via `leg.sh`):

- `fmt-1.txt`, `clippy-1.txt`, `test-1.txt`, `xtask-1.txt`, `mutants-1.txt`: commit 0296204dc (before the merge with rust-port).
- `fmt-2.txt`, `clippy-2.txt`, `test-2.txt`, `xtask-2.txt`: the merged tree with the workspace request (parent of 41f67be6b).
- `mutants-2.txt`: m6648, m6649 and m6650 on the merged tip 41f67be6b, each KILLED by assertion after an unmutated control that ran and failed nothing. Every find still matched exactly once.
- `mutants.json` is the mutant spec, `leg.sh` the leg runner, `privacy-grep.txt` the privacy record (categories only).
- Windows requests, run by the Lead: `request-cargo-1.json` and `request-workspace-2.json`.
- Merged-tip evidence on GitHub runners, collected with `--tree 54f242df9ca94e9f63b1747222431cdaba4e8355` (the tested source is the merge object of tip 41f67be6b with rust-port 2908e50db, not a commit of this branch); every collected file is byte-identical to its download (`cmp`, 8 files):
  - `win-w2-1/` (request-cargo-1, run 48439255517): Windows EXIT=0, 45 passed, 0 failed; Linux EXIT=0, 48 passed, 0 failed; 13/13 expectTests on both.
  - `win-w2-ws/` (request-workspace-2, run 48439345251): Windows 3639 passed, 0 failed; Linux 3668 passed, 0 failed; 4/4 expectTests on both.

# Card 5f1a38e8: negative control for the scenario id cap

Both logs are `node judge/ci/modes-selftest.mjs` run through `judge/tools/gated-run.mjs` (RAM gate 1048576 KB) from a scratch `git worktree` of commit `de0dd000a2c6c0a5280c209bffaea71b73196164` (the scenario id cap commit plus its comment fix).

- `green.txt`: the tree unchanged, `MAX_SCENARIO_ID_CHARS = 200`. Result: `modes-selftest: all passed`, 182 PASS, `EXIT=0`.
- `red.txt`: the same tree with one line changed in `judge/ci/request.mjs`, `MAX_SCENARIO_ID_CHARS = 120` (the old cap). Result: `modes-selftest: 4 FAILED`, 178 PASS, `EXIT=1`. The four are the `corpus:` checks for every id accepted, the margin, the 48 longest ids, and ssh-run `--scenarios`.

Not covered: the checks read the checkout's own scenarios, so a later, longer id is caught only when the selftest runs on that tree. Run on Windows only.

# ABORTED: WSL Linux judge run for card 41cb00cc (not G2 evidence)

The owner moved the Linux full judge off WSL, so this run was stopped by the PIDs of its own run (never `wsl --shutdown`). **Nothing here is cited as G2 Linux evidence.** One platform, one run: the Linux leg is the GitHub-runner run on tree `b87237e24f44f8400da86d6332d50709db691878`.

Tree: a `git -c core.autocrlf=false -c core.eol=lf archive` of tip `e76e747780f2c493f7f3f7666ec96c7bb730e0fa` (tree `516f24542209dfe92df5efeeaeb489bc90add813`) extracted into a new dir; 7 files with CR (431 CR bytes: six `spikes/pty-host/corpus/*.bin` and `install.ps1`); node v22.22.1, git 2.34.1, pnpm 10.6.4. Chunks of `run-chunk.mjs <i>/12` through `gated-run.mjs`. Chunks 0, 1 and 2 ended `EXIT=0` (90, 88 and 92 PASS lines, no FAIL); chunk 3 was killed mid-run and has no `EXIT=` line; chunks 4 to 11 never started.

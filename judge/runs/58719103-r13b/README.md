# 58719103-r13b logs

`wsl-gate-setup.txt` line 2 (a German wsl.exe `.wslconfig` warning) was written by `gated-run.sh`'s raw `>>` redirect, which does not pass through `judge/lib/scrub.mjs`, so it first landed in 425f089b carrying the host's Windows profile path.
It was scrubbed afterwards with `node judge/tools/scrub-log.mjs judge/runs/58719103-r13b/wsl-gate-setup.txt`: the profile path became `<home>`, nothing else changed. This is the one disclosed hand-scrub of a committed log; the original blob stays in git history.
Scrub any log a shell redirect wrote with that command before committing it.

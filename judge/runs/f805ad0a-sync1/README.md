# f805ad0a sync 1: first judge of the synced reference (source tip 77c1cd3f7)

Source tip `77c1cd3f7aeafff4601ecfa1c168e8e54c18ef6b` (tree `257896a9a1eb1a56211ce0dc820e6c143d67e043`): the TS reference synced to primary main 12c61c677
(`096abcac8`: packages/** and docs/decisions/**; `77c1cd3f7`: bin/**). GitHub run 47358443888 on snapshot 50e417ce1 (request: full, linux + windows, 10 shards).

- `linux/`: the ten Linux chunk logs (`collect.mjs --tree`, so completeness is UNCHECKED: the snapshot's request also planned the Windows jobs, which have no logs).
  Every chunk exits 1. See `linux-red-list.txt` for the 33 red scenarios and their first failing checks (extracted from the logs; not hand-edited).
  The preflight of chunk 0 additionally reports STRICT row-note anchors stale, as the README procedure expects after a sync.
- Windows: all 10 jobs failed in `actions/checkout` ("unable to create file", Windows path length) on `judge/runs/fsgit-r14/gh-mutants*/...` evidence paths before any judge ran. No Windows result exists for this tip.
- Not cited: an interrupted judgebox leg (killed by host memory pressure before chunk 0 ended) left no log.
- The two reds seen on that interrupted judgebox leg, which has no log (`vault-write-never-initialises-a-repo-inside-a-repo-it-does-not-own`, `mcp-lead-project-update-rebinds-the-repo-path-only-for-an-ordinary-project-without-live-worktrees`) PASS on the GitHub Linux runner at the same tip (git 2.56.1).

ssh wrapper used for the judgebox legs (`LOOM_SSH_RUN_STUB`, a node script that execs ssh): `ssh -F /dev/null -o UserKnownHostsFile=<scratch>/known_hosts -o GlobalKnownHostsFile=/dev/null -o BatchMode=yes -o IdentitiesOnly=yes -i <judgebox key> -l <user> <box address> -- <command>`;
`gated-run` ran without `--remote` (`--min-kb 524288 --wait-s 570 --run-s 5400`, `JUDGE_WSL_EXE=none`, `JUDGE_SCRUB_EXTRA_HOMES` set by hand).

- `src-path-build.txt`: `pnpm install --frozen-lockfile && pnpm build` of the synced tree (commit d67a80243) from a judgebox extract whose path contains a `/src/` segment (`~/loom-judge/r-f805ad0a-src/src`): exit 0, 82 web test files pass including `loopback-token-link.mjs` and `query-abort-signal.mjs`, which primary 3e28c064a fixed. The previous reference copy had `split("/src/")` in both files (counts 1 and 1 at `096abcac8~1`, 0 and 0 now). The build was not run on the previous tree, so "red before" rests on that source difference, not on a run.
- Windows: not run, checkout blocked by card 30858f4f.

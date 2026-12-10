# 1143e6c3 — the daemon's read-only git calls never rewrite the index (no stat-cache refresh, no `index.lock`)

A stale 0-byte `.git/worktrees/<id>/index.lock` kept appearing in live worker worktrees and blocked every
later `git add`/`git commit` until someone removed it by hand. `git status` and porcelain `git diff` each
rewrite the index to refresh the stat cache, taking `index.lock` for the write; a call killed while
holding it leaves the lock behind (on Windows a killed git cannot clean up: `child.kill()` is
`TerminateProcess`; a kill at the instant the lock appears leaves it at 0 bytes, 25/25 measured).

What is covered, measured on git 2.47.0.windows.2 against a stat-stale index (index-hash equality):
- `status`: `GIT_OPTIONAL_LOCKS=0`, pinned by `prepareCanonicalEnv` (`git/bounded.ts`) for every canonical
  call (simple-git and the raw tree-kill spawn path both build their env there), and by `readOnlyGitEnv`
  for the read-only callers outside `canonicalGit` (`skills/assets-git-status.ts`, the vault versioner).
- porcelain `diff` (`diff`, `diff HEAD`, `diffSummary`, `diff([base])`): `GIT_OPTIONAL_LOCKS=0` does NOT
  cover it (git's docs name `status` only). `diff.autoRefreshIndex=false` in `CANONICAL_GIT_CONFIG` does,
  for every `canonicalGit` call. Patch, `--stat` and `--numstat` output is identical with and without it.
- `ls-files` was measured not to rewrite the index; nothing was added for it.

What is NOT covered: a lock taken by anything that is not a daemon-spawned git (a worker's own git, an
editor integration, codescape's own `git status --porcelain` on worktrees, antivirus).

## Do not

- Do not add automatic removal of a stale `index.lock`; that is a different, already-rejected design (see
  `62c4953a`). This fix only stops the daemon creating the lock on a read.
- Do not set `GIT_OPTIONAL_LOCKS=0` or `diff.autoRefreshIndex` ad hoc at a call site. `GIT_OPTIONAL_LOCKS`
  goes through `prepareCanonicalEnv` / `readOnlyGitEnv` (env); `diff.autoRefreshIndex` is a `-c` config
  and only `CANONICAL_GIT_CONFIG` carries it (`readOnlyGitEnv` is env-only and cannot).
- Do not assume `GIT_OPTIONAL_LOCKS=0` covers `diff`; it does not (the first version of this fix assumed
  it did). Do not drop `diff.autoRefreshIndex=false` from `CANONICAL_GIT_CONFIG`.
- Do not run `diff --name-only`, `--name-status` or `--raw` against the WORKING TREE through `canonicalGit`:
  with `autoRefreshIndex=false` they list every stat-stale unchanged file as modified (measured: 300 of
  300 listed with one real edit). Every current caller uses a commit range or `--cached`, which never
  read working-tree stat data; keep it that way.
- Do not use `readOnlyGitEnv` where a caller depends on the stat cache being refreshed on disk; mandatory
  locks (add, commit, merge, checkout) are unaffected either way.

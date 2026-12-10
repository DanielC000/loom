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
  300 listed with one real edit). **Now enforced (card `b7878266`)**: `assertNoWorkingTreeNameListingDiff`
  (`git/bounded.ts`) throws a `CanonicalGitRefusal` before any git process runs, from `canonicalRaw` (so
  `canonicalGit().raw` and `killableCanonicalRaw`) and from `canonicalGit()`'s own `diff`/`diffSummary`.
  Test: `test/canonical-git-working-tree-name-listing-refusal.mjs`. Do not weaken it to "no operand":
  measured on git 2.47.0.windows.2, `diff --name-only HEAD` (ONE commit operand) is just as phantom,
  because it still compares the working tree. Safe shapes: `--cached`/`--staged`, `--no-index`, a
  tree pair (two operands) or an `A..B`/`A...B` range. `diff-files`/`diff-index` (no `--cached`) have the
  same hazard and are refused too — and that plumbing hazard is INDEPENDENT of `CANONICAL_GIT_CONFIG`:
  plumbing never auto-refreshes the index whatever `diff.autoRefreshIndex` says, and its DEFAULT output is
  raw (a listing), so a FLAGLESS `diff-files`/`diff-index HEAD` lists every stat-stale file (measured, real-git
  test R1c/R1d) and is classified as a listing unless a content format (`-p`, `--stat`, `--numstat`, …) is
  given. The refusal is a DISTINCT subclass, `CanonicalGitWorkingTreeListingRefusal` (still a
  `CanonicalGitRefusal`): it is a caller bug, so every handler that swallows or relabels a
  `CanonicalGitRefusal` rethrows it first, and `describeGitFailure` reports it `refusal:false` so no
  `.refusal`-gated site labels it a trust refusal. Do not add a handler that turns it into a verdict
  (`[]`, `"no-match"`, `canonicalTrustRefusal`). The content-based `--stat`/`--numstat`/`--shortstat`/`--dirstat`/
  `--summary` were measured correct on a stat-stale tree (only the one real change reported) and stay
  allowed. Named residuals, not closed: a commit plus a PATH without `--` counts as two operands;
  porcelain `diff --quiet`/`--exit-code` (an exit-code signal with no listing) is not covered, whereas
  PLUMBING `diff-files --quiet`/`--exit-code` IS refused (no content-format flag, so it is classified as the
  default raw listing; over-refusal, accepted — its exit status reads the same stale stat data); a caller
  outside `canonicalGit` (`deploy-staleness.ts` uses its own `execFile`, always with two commits) is out of
  the chokepoint. Plumbing content formats recognised (so not refused): `-p`/`-u`/`-s`/`-c`/`-W`/`-U<n>`
  including bundled short flags (`-pz`; scanning stops at a value-taking letter such as `-S`/`-G`), `--patch`,
  `--stat`, `--numstat`, `--shortstat`, `--dirstat`, `--summary`, `--unified`, `--word-diff[-regex]`,
  `--check`, `--function-context`, `--binary`, `--cc` and their long-option prefixes; a content format
  spelled any other way is over-refused (residual).
  One-sided ranges (`..B`, `A..`, `A^!`) are REFUSED (over-refusal, accepted): no real caller builds one,
  and the one place a range could degenerate — an unrelated-histories EMPTY merge-base string, which makes
  `changedPathsBetween` build `..branchRef` in the dirty/untracked-overlap preflights
  (`worktrees.ts` ~3898/~3980) — is now refused there and caught by those probes' own generic fail-safe
  catch (~3929/~4000: `{ overlap:false, probeFailed:true }`, deliberately NOT a rethrow site), so nothing
  relies on such a range reaching git. simple-git's `diff`/`diffSummary` are checked on the argv simple-git
  3.36 ACTUALLY builds (`getTrailingOptions`; the renderer mirrors it and test R7 compares it with the real
  spawned argv): only the LAST argument (before one trailing callback) is read, as a plain object
  (`{k:"v"}` → `k=v`; `{k:true|false|null}` → bare `k`; `{k:[a,b]}` → `k=a`,`k=b`) or an array, so
  `diff(["--","p"], {"--name-only":null})` runs `diff --name-only` (refused) while
  `diff({"--name-only":null}, ["HEAD"])` runs plain `diff HEAD` (allowed). `diffSummary`'s first
  string/number argument is ONE unsplit token; `diff("…")` with a string runs nothing (simple-git returns a
  configuration error). Only the argv is classified, so what simple-git would not spawn is not refused.
- Do not use `readOnlyGitEnv` where a caller depends on the stat cache being refreshed on disk; mandatory
  locks (add, commit, merge, checkout) are unaffected either way.

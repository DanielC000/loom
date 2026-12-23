# 2bc8a1e5 — a canonical git call that can touch a work tree first checks which folder git would act on

Extends `356538ef-canonical-git-isolation.md` and `3a5c5d4a-canonical-git-commondir-trust.md` (read them first: same trust boundary, same "not a sandbox" model).

## Do not

- Do not skip the `rev-parse --show-toplevel` check beyond the closed list below (see "Which calls skip it"), and never for `advisory-read` calls (the worktree dirty probe uses that opt-out) or `diff`/`diffSummary`.
- Do not add a command to that list without the real-git test it asks for.
- Do not decide the answer by parsing git config. Ask git: it ignores `include`/`includeIf` for these two keys, so a config listing names settings that do not apply.
- Do not "fix" the check-to-use gap with `GIT_WORK_TREE`/`--work-tree`: git exports it to hooks.
- Do not accept a failed probe (timeout, non-zero, empty output), and do not word one as a redirect.
- Do not derive the expected folder from the disk, except under all three conditions below. No fallback to `repoPath` or to git's own answer when that walk refuses.
- Do not turn a work-tree refusal into an empty answer in a dirty, status or has-work check.
- Do not put a raw resolved path or git error into a message: quote it inert.

## The problem

The shared `.git` is worker-writable. `core.worktree` in the shared config moves the MAIN checkout's calls (no extension needed); with `extensions.worktreeConfig`, a worktree's own `config.worktree` moves that worktree. Every existing trust check verified the git DIR and passed. Measured through the real daemon functions: a respawn's `reset --hard` wiped an uncommitted edit in the main checkout; the dirty check read a dirty worktree as clean; the forward merge, squash, batch land, codex auto-commit and `GitWriter` commit/checkout all acted on another folder. `core.bare=true` makes work-tree commands fail (loud, not a redirect).

## The check

In `canonicalRaw` (so `canonicalGit().raw` and `killableCanonicalRaw`), after `checkCommondirTrust` and before the merge-driver reads, and in front of `canonicalGit().diff`/`diffSummary`: run `rev-parse --show-toplevel` with the call's own git instance, env and global options, and compare native realpaths (case-folded on win32) with the expected folder. Unequal: `CanonicalGitWorkTreeRefusal`. Unanswerable: `CanonicalGitWorkTreeUncheckedRefusal`. A killed process tree or spawn exhaustion passes through unchanged, so quarantine and retry classification keep working.

Expected folder: the recorded commondir-trust pin's toplevel, else `repoPath`, then moved by the call's own `-C`/`--work-tree`. Pins are written from `resolveTrustedToplevel`, a filesystem walk that reads no git config, so a planted setting cannot poison one.

### The one exception that reads the disk

All three together: `repoPath` has no `.git` of its own, has no pin, and is not under Loom's worktrees folder (literal or real path). Then expected = `resolveTrustedToplevel(repoPath)`, and a refusal there refuses the call.

Why: a subfolder-bound project that has no pin yet (backfill failed, or a row written without binding) still reads through `advisory-read` calls, and must keep doing so. Its trusted-root calls (merge, worktree cut) were already refused.

What a worker could do with it at most: `git init` in an unpinned subfolder, so those reads answer from that new repo. That predates this check. Removing a Loom worktree's `.git` cannot use the exception.

## Why verify, not pin

Setting the work tree on every call would close the check-to-use gap and ignore the tamper. Measured: git then exports `GIT_WORK_TREE=.` to hooks, and a hook doing `cd sub && git rev-parse --show-toplevel` gets `sub` instead of the root. A worker racing the check runs as the same user and can already write to those folders directly, so pinning closes little.

## Which calls skip it

Closed list: `for-each-ref`, `rev-list`, `merge-base`, `update-ref`, `symbolic-ref`. They answer from refs and objects alone. A call skips only if ALL hold (`needsWorkTreeCheck`, `git/bounded.ts`), otherwise it is checked: the PARSED subcommand (the shared global-option walker) is on the list; every global option is a `-c` pair that is not `core.worktree`/`core.bare`; no argument names the index, a worktree path or a mailmapped name; `rev-list` has no `--` path list; and the folder has its own `.git` (without one, git answers from a repository above it).

A command is eligible only if a real-git test (`test/git-worktree-ref-only.mjs`) shows the same answer and the same effect with `core.worktree` in the shared config (another folder, and a parent folder), `core.worktree` in `config.worktree`, and `core.bare=true`. `log` is NOT eligible: a redirected work tree changes its `.mailmap` names and `--numstat`. `worktree`, `branch` and `rev-parse` are not on the list.

Order of effects, traced against a redirected main checkout: solo landing, batch land and squash are refused at `rev-parse HEAD`, recut at its first call, boot removal and GC at `log`; no ref moved and the trust record did not move. `deleteBranch` with an expected tip is itself ref-only and does run there; every finalize lists checked-out branches first (`worktree list`, checked) and keeps the branch when that is refused. The taskless spawn rollback has no such listing: it can delete a branch that has no commits of its own.

`detectStrandedWork` asks about commits, so in a redirected worktree with none it now answers "not stranded". Uncommitted work is protected by the dirty checks, which are all checked.

## Cost

One extra git process per checked call. No caching: a cached answer would be the gap. Measured on Windows (throwaway repo of ~200 files, without the job launcher), without the check -> with it:

| Operation | git processes | seconds |
|---|---|---|
| solo landing | 54 -> 88 | 3.2-3.8 -> 4.3-4.5 |
| boot, 40 kept worktrees | 243 -> 285 | 13.4-15.0 -> 15.9-16.9 |
| boot, 40 merged worktrees removed | 563 -> 885 | 34.5-41.1 -> 44.7-66.7 (median 38.5 -> 47.4) |

The boot reconcile runs after the port is open (`460d3178`). Checking every call cost 486 and 1126 processes for the two boot rows.

## Refusals are never an empty answer

Dirty, status and has-work catches rethrow them. So does `workerDiff`, which otherwise showed an EMPTY diff for a redirected worktree; `GET /api/sessions/:id/diff` answers 409 with the reason. `GitWriter` commit, checkout and create-branch carry the same remedy text.

The vault: `commitVault` was not redirected. A planted value can still move where a vault that is not its own repository is discovered; that is a separate card.

## Limits

- Check-to-use: a worker rewriting config between the probe and the command still wins (same accepted residual as merge drivers in `356538ef`). No pin was added: see "Why verify, not pin".
- **Submodules:** a planted `core.worktree` in a submodule's own git dir makes the superproject's `status` report a dirty submodule as clean. The check sees only the superproject. Card `a1e49c64`. A recursing `reset --hard` also followed it (from `config.worktree`, which git does not rewrite) and overwrote that folder; canonical calls now pass `submodule.recurse=false`, see `4f7dbb6f-canonical-git-never-recurses-into-submodules.md`.
- `status.showUntrackedFiles=no` hides untracked files from dirty checks: same effect, no folder involved. Card `a1e49c64`.
- `GitWriter`'s `status`/`branchLocal`/`revparse`/`push` and the other `boundedSimpleGit` reads do not pass through this check. Its mutations do.
- A repo deliberately using `core.worktree` to keep its work tree elsewhere is now refused.
- A worktree whose `.git` was DELETED is judged "clean" by `readWorktreeUncommittedState` before any git call, and boot GC removes it under the older dead-leftover rule; this check never sees it. Card `c93133d5`.

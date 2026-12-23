# 4f7dbb6f — canonical git never recurses into submodules

Extends `2bc8a1e5-git-work-tree-verified-before-every-canonical-call.md` (read it first: same trust boundary, same "not a sandbox" model).

## Do not

- Do not drop `submodule.recurse=false` from `CANONICAL_GIT_CONFIG`, and do not pass `--recurse-submodules` on a canonical call. Recursing, git follows a submodule's own `core.worktree`, which the work-tree check never asks about, and overwrites that folder.
- Do not strip `\r` from git's work-tree answer: strip exactly one `\n`.
- Do not accept a work-tree answer that holds U+FFFD, and do not offer the `core.worktree` remedy for it.
- Do not hide the remaining read-only entry with `diff.ignoreSubmodules`: it would hide real uncommitted submodule work before a worktree removal.
- Do not read the option as "git stays out of submodules": it stops writes, not reads.

## The problem

`submodule.recurse=true` in the shared config (a worker can set it) makes `reset --hard` start a child git in each submodule. The work-tree check of 2bc8a1e5 asks which folder the SUPERPROJECT uses; the child follows the submodule's own `config.worktree`, which git does not rewrite. Measured on Linux (git 2.43) through the real daemon functions: the recut, the canonical cleanup reset and the batch rollback each overwrote uncommitted files in another folder, including one inside the main checkout. The submodule pin does NOT have to differ between the two commits: `reset --hard` recurses anyway.

- When the pin differs but the worktree's submodule lacks the new objects, the recursing recut failed with "failed to unpack tree object" and nothing was lost.
- The canonical cleanup reset lost data only with `submodule.lib.ignore=all` also set. Without it the entry `status` reads the redirected folder, sees the submodule dirty and skips the cleanup.
- The batch rollback was run with the submodule initialised in the batch worktree.

## The option

`-c submodule.recurse=false` is last on the config stack, so a repository or user setting cannot override it, including `fetch.recurseSubmodules` and `push.recurseSubmodules`. It is part of `CANONICAL_GIT_CONFIG`, so it covers `canonicalGit`, `killableCanonicalRaw` and the raw spawns that use `CANONICAL_GIT_CONFIG_ARGS`. `GitWriter.push` is not canonical and is unaffected.

Nothing canonical relied on recursion: the daemon passes `--recurse-submodules` nowhere and runs no `git submodule` command.

## What changes for a project with submodules

With `submodule.recurse` unset: nothing. Six flows measured identical (recut over a pin change with and without the new objects, forward merge, landing a pin change, `GitWriter` checkout there and back).

With `submodule.recurse=true`: the same as unset. After a recut or a `GitWriter` checkout over a pin change the submodule stays at its old commit and shows as ` M lib` (before, it was updated). Forward merge and landing already left ` M lib`. A recut no longer fails on missing submodule objects.

What a stale submodule then leads to, run by the code review. Projects WITHOUT the setting have had all of this before:

- After a recut over a moved pin, `git add -A`, commit and landing silently put main's old pin back. The same after a checkout on the Git page followed by "commit all".
- The codex auto-commit after such a recut is skipped.
- A batch whose `post-checkout` hook initialises submodules, with a pin change and a later conflict, ends as rollback-unverified.

Warning the worker about it is separate work.

`git grep <tree>` (the inert-prefix scan) no longer searches submodules for these users. Recursion could only ADD matches there, so their answer is now exactly the answer every other user gets; the JS/TS applicability probe (`ls-tree -r`) never entered submodules.

Hooks run by canonical calls inherit the option through `GIT_CONFIG_PARAMETERS`. An explicit `git submodule update --init` in a hook still works; a hook that relied on the setting to recurse by itself would not.

## The answer git gives

POSIX folder names may end in a carriage return, so only the final `\n` is git's. With `core.worktree=<worktree>\r` the old `\r?\n` strip compared the worktree with itself and the recut reset the `<worktree>\r` folder. (Git for Windows prints a bare LF.)

The answer is decoded lossily, so a folder whose name is not valid UTF-8 reads the same as one holding U+FFFD: a squash landed in the other folder and reported success. Any answer holding U+FFFD is now refused (`CanonicalGitWorkTreeNameRefusal`), a repository with a literal U+FFFD in its real path included.

## Limit: read-only commands still enter a submodule

`status`, `add`, `commit -a`, `stash`, a working-tree `diff` and `merge` still start a git in each submodule, and it follows the submodule's `core.worktree`. They change nothing there, but the superproject's answer about that submodule can be about another folder (card `a1e49c64`).

One place this shows: with a submodule redirected, the batch rollback resets the conflict away but its clean-check reads the redirected submodule as dirty and reports `ROLLBACK FAILED`. That is accepted: it is loud and the other folder is untouched.

Raw-git matrix, git 2.43, submodule `core.worktree` planted, 11 settings (`none`, `submodule.recurse`, `submodule.<name>.update` x3, `.ignore`, `fetch.recurseSubmodules`, `status.submoduleSummary`, `diff.submodule` x2, `push.recurseSubmodules`):

| Command | Writes into the folder | Starts a git there, option off | With `submodule.recurse=false` |
|---|---|---|---|
| `reset --hard`, `reset --merge`, `checkout <tree> -- .` | yes, under `submodule.recurse` | under `submodule.recurse` | no |
| `checkout`, `merge --abort`, `cherry-pick --abort`, `revert --abort` | yes, under `submodule.recurse` (see below) | under `submodule.recurse` | no |
| `switch`, `checkout -b`, `read-tree -m -u` | not observed (dirty folder) | under `submodule.recurse` | no |
| `fetch`, `pull`, `push` | not observed | `submodule.recurse`, `fetch.`/`push.recurseSubmodules` | no |
| `status`, `diff` (working tree), `add -A`, `commit -a`, `stash pop` | not observed | always | still starts |
| `merge` (true, `--squash`), `stash push` | not observed | `diff.ignoreSubmodules=none` / `ignore=none` | still starts |
| `diff <a> <b>`, `log -p`, `show` | not observed | `diff.submodule=diff` | still starts |
| `merge --ff-only/--quit`, `cherry-pick`, `revert`, `rebase`, `read-tree <tree>`, `merge-tree`, `worktree add/list/prune`, `commit`, `write-tree`, `ls-files`, `diff --cached`, `rev-parse`, `branch`, `clean -fd`, `check-ignore` | not observed | no | no |

The second row is from the code review's run, with a nested redirect: the plants above did not show those writes (the forward merge's own `merge --abort` wrote too). `rebase --abort` was harmless either way. So every text that offers one of these commands to a person or an agent carries `-c submodule.recurse=false`. The bundled worker skill's `git checkout HEAD -- <file>` recipe is unchanged.

Tests: `test/git-worktree-submodule-recurse.mjs`.

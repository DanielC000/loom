# fba7a773 — never merge into, abort, reset over, commit over or delete a git operation Loom did not start

`mergeMainIntoWorktree` ran `git merge` without looking at the worktree's state, and its failure cleanup ran `git merge --abort`, assuming any `MERGE_HEAD` came from that merge. A worker stopped while resolving conflicts lost its resolutions on the next spawn (the stale-base auto-forward) and on `worker_merge_confirm` (the union-merge runs before any dirty-tree check). Reproduced on git 2.47: a paused rebase had its detached HEAD moved onto main, and a plain `git merge` deleted `REVERT_HEAD` even while refusing to run. A 0-ahead branch's re-cut (`reset --hard`) destroyed the same work. Worktree removal only asked whether the tree was dirty, so a paused rebase with a clean tree was deleted along with the commits only its detached HEAD reached. The codex auto-commit committed conflict markers.

## What happens now

- `readInProgressGitOp` checks this worktree's own git dir (from `rev-parse --absolute-git-dir` under the canonical trust checks, never the common dir) for `MERGE_HEAD`, `rebase-merge`, `rebase-apply`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `sequencer` and `BISECT_LOG`.
- It reads the markers with `lstat`, not git: `rev-parse -q --verify MERGE_HEAD` exits 1 for a corrupt file exactly as for a missing one. Only `ENOENT` means absent; anything else is `unreadable` and is treated like an open operation.
- Spawn: no merge and no re-cut. It still succeeds, and `WorktreeInfo.inProgress` carries the fact into the kickoff and the manager's result, whether or not the branch is behind main. One exception: a canonical-git TRUST refusal on a 0-ahead reuse fails the spawn, as it did before this check existed.
- Merge confirm: where it union-merges, it refuses through the never-cached worktree-dirty route (a trust refusal keeps its own route) and names the operation and how to finish it. It does not suggest committing or discarding.
- Removal: `gcWorktreeDir`, the one removal chokepoint, retains the worktree for every caller (merge finalize, `merge_batch`, boot and periodic GC, retire-time reclaim, wedge retry) and reports it like a retained dirty worktree. Only a human's `forceRemoveWorktree` skips the check.
- Respawn on a wedge-listed worktree: the operation is read BEFORE the rename-aside. Open or unreadable: the wedge entry is dropped, nothing is renamed or pruned, and the spawn takes the ordinary reuse path. A LANDED folder is the exception: its spawn is refused (card `5e7ad920`).
- A worktree that was NOT removed, for whatever reason (needs-human, refused path, wedged, left on disk, claimed, nested repo), keeps its branch ref while an operation is open or unreadable. `git worktree list` shows a rebasing worktree as detached, so the checked-out test alone does not protect the ref. The warning names the operation and never says to delete the directory.
- A wedge entry whose worktree is kept for an operation is cleared, with one log line and one manager notice; it is never marked `needsHuman`. The ordinary boot and periodic GC remove the worktree once the operation is finished (under their usual rules). A forced removal of a `needsHuman` entry stays parked, as before. The entry of a LANDED folder is not cleared but marked, and the wedge sweep makes no try while the operation is open (card `5e7ad920`).
- `--quit` is never offered as a way to finish an operation: the remedy names continue and `--abort` first, because `--quit` can leave new commits only on a detached HEAD or forget the remaining picks and patches.
- A `.git` naming a git dir that is PROVABLY gone is "no operation", because the state lived there: the file names `<common>/worktrees/<id>`, `<common>` and `<common>/worktrees` both list, that entry is `ENOENT`, and no entry under `worktrees/` has a `gitdir` file pointing back at this worktree (an entry that cannot be read could be that one). So a wedged half-removal can finish. Anything less certain (a missing common dir such as an unplugged drive, a missing `worktrees` folder, another pointer, another error) stays `unreadable`. Git removes `worktrees` with its last entry, so a repo's only worktree stays retained in this state. The separate uncommitted-files check is unaffected and still retains on an unreadable status.
- Codex auto-commit: skipped, and the reason is reported.
- After a failed merge, `--abort` runs only when `MERGE_HEAD` holds this call's main sha and git's (C-locale) error is not "You have not concluded ..." / "you have unmerged files". A failed `MERGE_HEAD` read is retried once. It also does not run when files are staged that the previewed merge does not hold, or that cannot be read (card `6e50f704`). A conflict is found by a preview and starts no merge at all.

## Remaining window

The checks and the git writes after them are not atomic, and a live worker shares the worktree.

- If this call's `git merge` fails for another reason (for example it cannot write the index) and the worker then starts a merge of the SAME main commit before the cleanup reads `MERGE_HEAD`, the abort takes the worker's merge. A held `index.lock` does not produce this once a merge is already open: git 2.47 then still says "You have not concluded your merge".
- An operation started between the check and `git merge` loses `REVERT_HEAD` as above.

Closing this needs the worker stopped for the duration; Loom does not do that.

## Accepted: a daemon death during Loom's own conflicted merge

If the daemon dies after its `git merge` conflicted and before the `--abort`, the leftover merge is indistinguishable from the worker's, and every path above treats it as the worker's. It fails safe: nothing is aborted, merged over or deleted, but the confirm is refused and the worktree is kept until someone acts. Remedy: run `git status` in the worktree; if nobody has resolved anything there, `git merge --abort`, then re-run the confirm. Loom keeps no record that would tell the two apart.

## Do not

- Do not rename a wedge-listed worktree aside, or delete its branch ref, without reading its operation first.
- Do not treat a `.git` file naming a missing id as "gone" while another admin entry points back at the worktree.
- Do not replace the marker `lstat` with `rev-parse --verify`, and do not read "unreadable" as "none".
- Do not move the check after `git merge`, or after the already-caught-up return: a confirm would gate or land past an open operation.
- Do not abort on `MERGE_HEAD` presence alone.
- Do not fold the worktree-dirty kind into `reunionFailed` at the guard-wait re-union: with the gate off that path still lands.
- Do not let an unreadable state fail a spawn.
- Do not move the removal check behind `retainIfUncommitted`: the automatic GC callers never set it.
- Do not widen "provably gone" to any failed read of the git dir.

## Not covered

- A confirm with no gate command never union-merges: it lands the branch ref while an operation is open, and only the worktree's removal is held back. The same applies to `merge_batch` and an already-landed branch.
- A worker recycle reuses the worktree without this check and without telling the successor. Nothing is merged or reset on that path.
- A worktree with no `.git` link (or no directory at all) is not read, even if an admin entry for it still holds an operation: the removal, the respawn set-aside and `git worktree prune` can then drop that entry. Loom's own removals only start after the check, so this takes a forced removal or a hand-deleted directory.
- `git cherry-pick --quit` and `git revert --quit` leave a CORRUPT `CHERRY_PICK_HEAD` / `REVERT_HEAD` in place (git 2.47; both clear a valid one). The file has to be inspected and removed by hand.

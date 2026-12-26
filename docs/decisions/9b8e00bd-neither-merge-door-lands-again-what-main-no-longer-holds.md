# 9b8e00bd — neither merge door lands again what main no longer holds

## What happened

A batch looked for an earlier landing only when a branch had nothing to add, so content a person had reverted on main was picked again. A confirm of one branch had the same fault once the branch had any commit after its landing: the landing lookup compares the branch's current files with the landing commit, so the new commit reads as "not landed".

## The check

`git/landing-kept.ts` asks the harm itself: would merging what this branch landed before change main?

- The landed tip is the branch tip when the landing lookup says `landed`; otherwise every tip Loom recorded for the branch (solo and batch landings, trailers on or off) that is still on the branch, is not part of main, and whose landing commit is on this line of main.
- The newest of them is asked. Several that are not one line are each asked.
- A conflict or a different tree means main no longer holds it. A failed read is `unread`, never "kept".

The batch asks at its door, so a candidate held back reaches no solo confirm on any path, the gate-off, no-gate and too-few-candidates paths included. A confirm of one branch asks before the union-merge writes to the branch, and only when the branch has commits after the landed tip.

## Why not compare file contents

A later card that changes the same lines must not look like a revert. A merge preview keeps unrelated and non-overlapping later changes as "kept".

## What it costs

Content cannot tell a later card's conflicting change, move or deletion from a revert. Such a branch is held back:

- In a batch with nothing newer on it: with a gate command `worker_merge_confirm` finishes it and adds nothing. Without one a confirm refuses (a conflict, or "reverted by a human"), so the card is closed by hand.
- With new commits: they are cherry-picked on a new card, by the one command the text prints (it leaves out every landed tip asked about). Also when main was merged into the branch since, even if its tip would merge cleanly.
- A merge since that `mergeCommitBlocksLinearization` (card bc2240d7) blocks is named in the text to be looked at, with how many more (those past its limit count too); it is never called "no new work". "May have own changes": the rule also blocks a merge of something not on main and one it could not read.
- The command excludes with `--not`, never `^`, which cmd.exe swallows (run: the `^` form pasted there picked the reverted commit).
- `git rebase --onto <main> <landed tip>` in the kept worktree also passes the check (run, without a merge of main; with one it replays main's own commits and conflicts). The text does not name it: once card 5b0ffa29 lands, spawn and recycle are refused on a landed card with a kept folder, so "in its worktree" leads into a closed door.
- Run by the review: landed, new commit, Loom's own merge of main, red gate, a later card adds a line beside the landed one, confirm. Held although the tip merges cleanly. Asking against `merge-base(main, tip)` at the confirm door would free it and was not built: it needs a rare chain, frees neither the hand-merged case nor the batch, and costs one cherry-pick.

## Not covered

- A merge that drops one of the branch's own newer changes by taking main's side is not named, and the cherry-pick brings that change back.

- A late commit that only undoes a file the branch had added reads as "landed" in the lookup, so the text says there is nothing newer.

- A record for the branch's current tip whose landing commit is gone from the repository (main reset, then pruned) reads `unread` at every call: the landing lookup reads it (card 208caeb3), and the batch door now asks that lookup.
- A git older than 2.38 has no `merge-tree --write-tree`, so a branch that landed before reads `unread` there and is refused every time.
- A branch cut from another branch (a review spawn on a card), whose landing is recorded under the other name, and a landing with no ledger row once the branch has a new commit.

- A landing undone with `git reset` rather than a revert: the landing commit is no longer on main's line, so nothing is held.
- A worker that rewrites its landed commits (`git rebase --reapply-cherry-picks`): no recorded tip is on the branch any more. That is also the deliberate way to land the old work again.
- A revert made between the batch door and the cut of the batch worktree.
- A held branch keeps its own late-range landing.
- A confirm of a branch with nothing newer still finishes a reverted card as merged in a gated project (card d8961a90).
- A landed card's folder that Loom has given up removing (card 5e7ad920), with a commit made after the landing and the landing reverted on main: the give-up note names `worker_merge_confirm`, which this check refuses before any removal try, also with `forceRemoveWorktree`, and it goes on naming the cherry-pick after that was done. No sweep retries a given-up folder, so it stays for a person; nothing in it or on the branch is lost. The repeated cherry-pick is not special to a given-up folder: every reverted card with later work keeps naming it after it was done (read; the given-up case was run).

## Do not

- Do not ask inside batch assembly only: a dropped candidate is solo-confirmed, and several paths never assemble.
- Do not ask the confirm door about a branch with nothing newer than its landing: a kept folder must still finish after a later card's change.
- Do not read an unread lookup or merge preview as "kept".
- Do not replace the merge preview with a comparison of file contents.
- Do not ask only the oldest recorded tip: a later landing that was reverted would be landed again.

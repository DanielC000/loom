# 5a432ac6 — what a branch got since its landing needs a review before anything lands

## What happened

Both run on main. A card in Done kept its folder and its branch got a later commit: `worker_merge_confirm` answered `merged: true` from the verdict cache, and the commit was not on main. With the card reopened, the same call landed the commit although nobody had reviewed it. The reviewed-tip rule (bbccf470) only covered a branch that had been reviewed before, and a finished card skipped the cache's identity check.

## The rule

A branch that **landed before** and has a commit, or a merge with changes of its own, since that landing is refused until a `worker_merge` review covers its present tip. This is the new decision bbccf470 asked for before a never-reviewed worker could be refused. It holds for a held branch and for `merge_batch`.

- One resolver still: `reviewedTipVerdict`, so it is asked at confirm start, again against the pinned tip before the squash, and at batch assembly.
- "Landed before": a tip Loom recorded (solo or batch ledger, a retain event, the listed landed folder) that is still on the branch and not on main; or, where no tip is on the branch, a `merge_done` of this worker or of a session it was recycled from.
- **A recorded tip bounds what is new only where its landing commit is on the present mainline** (`landingOnBase`, shared with 9b8e00bd's check). A source that names no landing commit takes it from any ledger row for that tip.
- **Untold**: recorded tips are on the branch and none counts, or one that does not count lies under one that does (the bound would drop its work). Loom then says nothing about what landed: a review is asked for, and with the worktree gone only a `git log` command that looks is printed. Never a cherry-pick of everything: it stops on empty commits or brings back reverted work.
- A clean merge of main is not new work. Merges are counted by the rule every replay uses (bc2240d7); where that rule finds nothing, the merge preview is asked, because a merge that only drops what main gained shows no change of its own.
- What cannot be read refuses, and is never cached. An unreadable mainline watermark counts as that; HEAD is not asked in its place.
- Nothing is assembled or squashed whose tip the check did not read.
- Where the branch then conflicts with main (not asked of a held branch, which lands only its late range), or its worktree is gone, a review cannot help: the text prints 9b8e00bd's cherry-pick onto a new card. There is one command builder, `newCardWay`.
- **A held branch whose earlier landing is known and not on the present mainline is refused** (`heldLandingOffMain`, inside `resolveOwedRange`, so the confirm, `worker_merge` and the batch's text agree). Landing only the late range would finish the card and delete the branch while that work is on no mainline. Where the landing commit is unknown, the late range lands after a review as before. Which shape really landed T1..T2 on a main without T1: a retention **without** a `landedSha` (the folder clean-up's, `deleteLandedBranch`), where the release check does not run and only the ledger knows where T1 went. A retention **with** one was already refused, as "release could not be verified" (a landing no longer under HEAD reads as that), but with a text that said to retry for ever; so this check is asked before that one.
- A cached `merged` is not served for a branch with something since its landing, and such a candidate does not count as finished for the batch's cache.
- `worker_merge` names the number and newest subjects of those commits.

## Limits

- **No record at all still lands.** That is a branch that landed before the records existed: no ledger row, no retain event, no `merge_done`, no listed folder.
- Ordinary solo and batch landings write a ledger row with the tip, with commit trailers off too. No usable row is written where the mainline branch is unknown, the repo path was rebound mid-flight, a solo landing's trailer could not be read (no tip), or the repo or project was removed since. Those read as untold.
- A tip known only from a commit trailer is not read.
- A landed tip that was amended or rebased away is on the branch no more, so the record that names it does not count. Where this worker's lineage has no `merge_done` either (a finalize that stopped before writing it, or a fresh `worker_spawn` on the kept branch, whose lineage starts at itself), that reads as "nothing since the landing" and a never-reviewed branch lands. A held branch is still refused, by the range it owes.
- A branch cut from another branch, landed under the other name, is not seen.
- The refusal "the earlier landing isn't on …" can be served from the verdict cache after it stopped being true, until a tip moves or the daemon restarts.
- Where main is reset between the start check and the union, the held range does not land only because the review chain is then given no owed base; the text of that refusal says "reviews first".
- Where a held branch's landing commit is unknown and main lacks the earlier work, the confirm leaves that work out and deletes the branch, and `worker_merge` does not say so.
- A landing commit rewritten on main reads as not on main although main holds the work.
- A review is keyed by branch, so a new run on a card whose old run was reviewed is asked for a review (bbccf470, unchanged).
- On a git without `merge-tree --write-tree` the look is "unread" for every landed branch with later work, and stays refused.
- In a batch the review is asked for first; "main no longer holds" (9b8e00bd) is said by the next call. A solo confirm says that one first.
- A reopened card that lands a second time is not moved to Done again: the finalize moves a card only on a worker's first landing.
- A later commit that nets to nothing against the branch's fork point (a late revert, whole or part) gets past the look at confirm start. For a held branch it is refused only before the squash: nothing lands unreviewed, but a gated repo runs its gate first for nothing. A branch not yet held, with a late whole revert, is not refused: it is finished without a gate and retained, and nothing lands.
- The human Merge button shows the same text and keeps refusing: a person cannot record a review. The way out is the worker's manager, resumed if stopped, or its successor. Adopting a stopped manager's workers moves only live, parked, held and waiting ones, so it does not by itself reach a worker that has exited.

## Do not

- Do not answer "nothing since the landing" for something that could not be read.
- Do not count another run's `merge_done`: a branch cut fresh on an old card must land as any other.
- Do not count a recorded tip that is not on the branch.
- Do not bound what is new, or a printed command, by a tip whose landing is not on the present mainline.
- Do not print a cherry-pick where no record says what landed.
- Do not ask only at confirm start, or only where the folder is there or the card is open.
- Do not exempt a held branch, or land its late range over a landing known to be off main.
- Do not assemble or squash a tip the check did not read.
- Do not serve a cached `merged` for a finished card without this look.
- Do not build a second cherry-pick command.

Tests: `merge-late-commit-review-{solo,records,batch}.mjs`.

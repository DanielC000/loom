# 9635c3de — a first-sight solo landing writes its ledger row from the branch the commit was observed on

## Defect

`SessionService.confirmWorkerMerge` wrote the solo landing's `mainline_landed_commits` row only when
`expectedMainlineBranch` (the stored watermark's branch) was set. At first sight (no watermark yet) it is
`undefined`, so the first Loom solo landing on a project/repo left no row. With `commitTrailers:"on"` the
trailer scan still finds that landing. With `"off"` nothing does: `getLandedCommitByWorkerBranch` (the
trailers-off `merged` / `deferredUntilTaskId` fallback) reads only the ledger, so the blocker never read as
merged and a card deferred behind it never auto-cleared. The batch path was unaffected (it derives its own
branch and also writes `batch_landed_worker_tips`).

Reproduced by `packages/daemon/test/trailers-off-real-landing-ledger.mjs` scenario S2 (real
`confirmWorkerMergeTracked`, no watermark). The judge scenario that first reported it never did a real landing
(its `land()` is a bare `git commit`), which is why it could not show the cause.

## Fix

- `mergeBranchLocked`'s post-commit `verifyLandedOnMainline` used to return `{ok:true}` unread when no branch
  was pinned. It now reads canonical HEAD once (the same `readHeadShaAndBranch` read the pinned path uses) and
  returns `landedBranch` only when HEAD is exactly the commit just made and on a named branch. It never refuses
  and never invents a branch: an unreadable, detached or moved HEAD returns plain `{ok:true}`.
- `confirmWorkerMerge` writes the row with `expectedMainlineBranch ?? merge.landedBranch`. With neither it
  writes no row and logs why. The existing `landedBase` (parent + tree verified) requirement is unchanged.
- No second read: the branch comes from the read inside the landing's own lock.

## Trust analysis (every reader of `mainline_landed_commits`)

The new row is the same shape every later landing already writes: a parent+tree-verified own commit, keyed
`(branch, tip) -> base`. It is a ledger row Loom wrote for its own commit, never one derived from git text.

1. **Trust walk (`Db.isMainlineLedgerReachable`, callers `service.ts` advance/check).** Walks from the checked
   tip down to the stored trust, stopping the moment `cur === trust`. At first sight trust is null, and the
   existing rule (2a6a292a: a null-trust scope's next landing establishes trust at its own tip) stamps trust at
   this very tip, so the new row is never traversed: the walk stops at that tip before reading it. The row only
   matters if trust is later moved BELOW this tip (a human reset to the pre-landing head). Then a later tip can
   reach trust through this row, which is a genuine Loom-made commit on that parent. That is what any ordinary
   non-first row already does, so it grants no claim a normal landing's row did not. A forged tip has no row and
   still breaks the chain.
2. **Branch keying.** The walk is keyed on the watermark's branch; the new row carries the branch HEAD was
   actually on. Rows on a different branch name never interact with a walk on another.
3. **`goneBranchLedgerBoundary` (`recordMainlineLandedCommit`, `resolveGoneBranchLedgerBoundary`).** Seeded
   write-if-absent with the FIRST row's `base`. Before: the first row in a scope was the second landing, so the
   boundary was the first landing's tip and that tip counted as pre-ledger (accepted on its trailer alone). Now:
   the boundary is the pre-first-landing head, and the first landing is post-ledger and has its own row. This is
   stricter, never looser: a commit between the old and new boundary can only be that first Loom commit.
4. **`getVerifiedLandedTip` / `getLandedCommitByWorkerTip` / `getLandedCommitByWorkerBranch` / worker-tip
   facts.** Read `worker_landed_tip` / `worker_branch`, written only from `verifyLandedAsOwnCommit`'s own
   result. Adding the row makes these find the first landing; it cannot make them find a different commit.
5. **Merged-state readers (`resolveMergedInfo`, `getTaskMergedInfo`).** Consume 4. Same conclusion.
6. **`getGoneBranchLedgerRowsByTips`, `getGoneBranchLedgerMaxRowId`.** Lookups by tip / max id; a new row can
   only add a verified own commit to the set and bump the cache key.

Named residual (unchanged by this card): at first sight whose watermark is declined (a non-mainline-looking
checkout), the row's branch is that checkout's branch. Rows on that branch only ever describe a verified own
commit, and no trust record names that branch until a human adopts it.

## Residuals this card narrows or leaves

- **Narrowed — c13666c6's post-rebind gap.** A human-only repoPath rebind clears the gone-branch boundary, so
  the cutover gate is open (`resolveBoundary() === null`) until the next landing that writes a row. The rebind
  also purges the watermark, so the first landing after it is first sight: it used to write no row (the gate
  stayed open until the SECOND landing) and now writes one, closing the window at the FIRST landing. c13666c6's
  own record was corrected in place to say so. A first-sight landing that cannot verify an observed branch
  (detached or moved HEAD) still writes none, so for that case the window lasts to the next row.
- **Left open — a first landing with no verified branch writes no row.** Under `commitTrailers:"off"` its
  blocker then never reads as merged and a card deferred behind it never clears (the original symptom, now
  limited to a detached/moved/unreadable HEAD at the squash). It is logged, not refused. Test
  `trailers-off-real-landing-ledger.mjs` N1/N2 pin this behaviour.
- **Corrected elsewhere:** c13666c6 and 2a6a292a statements that a first-ever solo landing writes no row, and
  the tests that modelled that quirk, were rewritten in place; `seedWarmupAnalog` in
  `branch-gone-ledger-cutover-gate.mjs` now models only the still-reachable row-less shapes.

## Do not

- Do not write a ledger row with a branch other than one read from canonical HEAD inside the landing's lock
  while HEAD equals the commit just made. Never fall back to a fresh `readMainlineHead` after the lock, to a
  config default, or to the card's branch name.
- Do not write the row without `landedBase` (the parent+tree proof). An unverified landing earns no row.
- Do not make the first-sight read refuse a landing: it only withholds a row.
- Do not "fix" this by deriving `merged` from the task row's own `merged_sha` or the trailer: the ledger is
  the trailers-off source of truth by design.

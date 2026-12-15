# 69b631b8 — orphaned worktrees are reclaimed at retirement and by a periodic sweep, in every registered repo

Owner report 2026-12-15: ~400 GB of rust-port (secondary repo) worktrees on disk. Measured on the real host (counts only): 390
registered worktrees, 387 with an exited session row, 303 of those TASKLESS (review/spike spawns that auto-retire as a declared
no-commit role), 84 tasked (70 Done). Zero were parked.

## Root cause (hermetic, not reasoned)

- Loom's own removal is NOT the leak. `removeWorktree` runs `cmd /c rmdir /s /q` through `killableRemoveDir` (never `git worktree
  remove`, which follows junctions and failed with `Directory not empty` on the Lead's manual attempts). A landing through
  `confirmWorkerMerge` removed a worktree carrying pnpm-shaped junctions (one out to a fake store, one intra-tree) and a 494-char
  path, in the primary AND a secondary repo, with the store untouched.
- Boot Pass B already prunes a clean exited taskless review worktree (fixture: pruned) and logs one that holds work. The GC ran at
  boot ONLY ("RETAINED ... boot-reconcile GCs a leaked one" in the auto-retire code), so every worktree orphaned between two boots
  stayed until the next one, and a daemon that boots rarely accumulates them.
- Pass B also skipped protected paths with a bare `continue` (live, restart/crash-recovery, parked): no log, no counter, no retained
  record, so a leak behind that protection was invisible.
- A worktree with commits ahead of mainline is read as "unmerged work" forever (a squash never makes the branch an ancestor); that
  is deliberate fail-safe, kept and logged, and unchanged here.

## Round 2 — the real wall was the nested-repo scan (real host, 12-14 19:45Z boot)

All 303 taskless rust-port worktrees pre-dated that boot, so Pass B DID see them. The boot log carries 156 lines
`nested-repo scan of <path> was INCONCLUSIVE (truncated ...) ... Worktree RETAINED` from `gcWorktreeDir`'s b6d41db1 guard.
`findNestedGitRepos` charged its 20,000-entry budget for every FILE it listed, so a clean source tree with more than 20k tracked
files read as truncated and the guard retained it forever. Reproduced hermetically (21k files in 21 dirs: truncated before, clean after).

- The scan now charges only DIRECTORIES (a nested clone is a directory with a `.git` child; a file cannot be one). The cap and its
  fail-safe are unchanged: more than 20,000 directories is still INCONCLUSIVE and blocks.
- Junctions and symlinks are never followed: `Dirent.isDirectory()` is false for a link, so a loop or a link out to pnpm's store
  (even one holding a clone) neither costs budget nor is descended. Verified with a junction loop and a junction out.
- `target` joins the skip set beside `node_modules`, `dist`, `build`, `.turbo`, `.next`, `coverage`: cargo build output is bulk
  ephemeral output that never legitimately holds a nested clone, same reasoning as the existing entries. Skipping a tree is NOT
  free: a clone planted inside a skipped name would be missed; that is the accepted trade for those names only.
- A `nested-repo-blocked` outcome is now counted by cause (`nested-repo-blocked:scan-inconclusive` / `:nested-clone-found`) in
  every pass summary. The retained-worktrees view still lists only worktrees that hold work, so a CLEAN blocked one is named in
  the summary and log, not in that view.

## What changed (round 1)

- `runWorktreeGcPass` (the old Pass B loop body, moved) is shared by boot Pass B, a periodic sweep (`sweepOrphanedWorktreesOnce`,
  default 30 min, `worktreeGcSweepIntervalMs`, armed by `startWorktreeGcSweeper()` only AFTER boot reconcile settled) and a
  retire-time reclaim for TASKLESS workers (`reclaimRetiredTasklessWorktree`, from AUTO-retire only since round 3).
- Every path a pass leaves undecided is counted by NAMED reason (`protected:live`, `protected:parked-open-card`,
  `protected:restart-or-crash-recovery`, `project-gone`) and logged as one aggregated line.
- A parked worker's worktree stops being protected when its task is terminal (amends e6277d9c).

## Round 3 — Code Review b87531d2 (what an AUTOMATIC reclaim may touch)

- B1: a pty that is still ALIVE protects its worktree whatever the row says (auto-retire stamps `exited` eagerly, then stops the pty
  up to ~25 s later). Applied in `buildProtectedWorktreePaths` (`protected:live`) and in `findLiveSessionClaimingWorktreePath`
  (gcWorktreeDir's late staleKnowledge guard).
- B2: the sweep (policy `automatic`, `automaticReclaimBlock`) never reclaims a path with an OPEN-card row (`open-card`: an idle
  worker is stopped to save RAM and resumed later) and reclaims a TASKLESS one only once it was auto-retired (`worker_retired`
  reason `auto_retire:*`) or every aliasing row has idled >= `TASKLESS_WORKTREE_IDLE_RECLAIM_MS` (`@loom/shared` config.ts, 24 h;
  `taskless-recent` otherwise). `worker_stop` no longer triggers a reclaim. (Superseded for boot by round 4 below: boot applies the same keep.)
- S1: an automatic `gcWorktreeDir` (staleKnowledge) returns `removal-in-progress` when another removal holds an overlapping path;
  the GC sweep leaves wedge-tracked paths to the wedge sweep (`wedge-tracked`) so it cannot run its give-up clock ~2.5x faster.
- S2: `worker_resume` (`worktree-removal-in-progress`) and `worker_recycle` refuse while a removal of that worktree is in flight.
- N1: every other gcWorktreeDir outcome (`gc:wedged`, `gc:left-on-disk`, `gc:quarantined`, `gc:claimed`, ...) is counted and named.
- Q1 was first judged not implementable (round 3 looked at `merge_done` and `gate_history`, neither of which names the worker tip). Round 4
  found the record that does and implemented it (below).
- The constant is a plain exported value in `config.ts`, not a `PlatformConfig` key: a key drags in the validator, the Settings UI
  and the exhaustive key-set tests for a value nobody needs to tune yet.

## Round 4 - Code Review 519b1f9b (final)

- Boot Pass B applies the SAME open-card / taskless-recent keep as the sweep (`automaticReclaimBlock` runs under both policies): an exited
  worker is stopped to save RAM and resumed later, and that must survive a `daemon_restart` as much as a sweep tick. A blocked path is
  counted, named and listed in the retained view. Only the wedge-tracked skip stays automatic-only (boot retries wedged paths by design).
  Fixtures that expect boot to reclaim a clean exited worktree must make its card terminal (or the taskless row old).
- Q1 (reclaim by Loom's own landing record) IS implemented, from the existing ledger: task terminal AND the branch's current tip equals
  `Db.getLandedCommitByWorkerTip` (solo `mainline_landed_commits.worker_landed_tip` + `worker_branch`) or `Db.getBatchLandedWorkerTip`
  (`batch_landed_worker_tips`). A match counts commits-ahead against that tip (so 0) and the dirty/untracked and nested-repo checks still
  apply; a legacy NULL row never matches, a tip that moved past the record or no record keeps the path. Counted `landedByRecordReclaimed`.
- Two automatic removals never overlap: `gcWorktreeDir` re-checks `worktreeRemovalInFlight` in the same tick as `removingWorktreePaths.add`
  (the entry check alone lets two callers through, each awaiting a scan/reap). `resume()` throws synchronously during an in-flight removal
  and `recycleWorker` refuses it and a missing worktree dir; a gone worktree is already refused by `sessionCwdMissing`.
- The newest `worker_retired` reason is picked by `seq` (`Db.getLatestWorkerRetiredReason`), never `ts`. A recycle chain's path is judged by its
  CURRENT row (a predecessor's old auto-retire does not reclaim a live successor). Rows are grouped by path once per pass.

## Do not

- Do not add a `worker_stop` reclaim trigger, and do not let the sweep OR boot reclaim an open-card or a recent taskless worktree.
- Do not read liveness from the DB row alone in a removal guard: a live pty overrides an `exited` row.
- Do not reclaim a tasked worker's worktree at retirement: merge/recycle own it, and a standing card re-spawns onto the same path.
- Do not bypass the work check (`worktreeHasWorkDetailed`) or `gcWorktreeDir`'s nested-repo / path-refusal guards on any of the three
  paths: a retired reviewer with an uncommitted file or a commit ahead of its base is retained and listed, never deleted.
- Do not switch removal to `git worktree remove`, add a second removal primitive, or retry a hung removal (bd9fc808, e21cfd5f).
- Do not arm the sweep or the retire-time reclaim before boot reconcile has settled, and do not run two sweeps at once.
- Do not decide "landed" from branch ancestry (a squash-landed branch is never an ancestor of mainline) or from a Loom trailer; only the ledger record matched on (branch, tip) counts.
- Do not turn a protected/skipped path back into a silent `continue`.
- Do not reclaim `node_modules` of unlanded worktrees here; that is a separate follow-up (it leaves source and branch behind).

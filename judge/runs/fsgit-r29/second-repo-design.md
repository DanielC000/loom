# A second repository in the judge fixture (design only, not built in round 29)

Wanted by `batch-merge-hold-repo-scoped.mjs` (b1-review.tsv: not yet) and any later multi-repo row. Nothing here is built or run.

## What the TS test needs
Two registered repositories of ONE project (keys `primary` and `r2`). A worker `A` in repo 1 whose batch is retained by a real `merge_batch` (the gate command removes one of A's committed files on A's own branch while it runs, so the worker's worktree and branch are kept). The same card is then retargeted to repo 2 and a worker is spawned there on the same-named branch (the branch name is `loom/` plus a hash of the task id, with no repo axis), and confirmed in repo 2. The test then reads that repo 2's confirm neither inherits nor releases repo 1's hold (`merge_done` and the retain event carry `repoKey`; a legacy event without one keeps matching by branch only).

## What already exists
- Registering a second repo is plain REST: `PATCH /api/projects/:id` with `repos: [{key, path}, ...]` (used by `scenarios/b1-db-r15-mainline.mjs` lines 92 and 100). `c.makeRepo()` (`lib/runner.mjs:78`) already makes any number of fixture repositories; it registers each for cleanup.
- A card carries a `repoKey` and a spawn on it cuts its worktree from that repository (the reference's `createWorktree(..., repoKey)`).

## What changes
1. A new lib `judge/lib/second-repo.mjs` (not an edit of `lib/fsgit.mjs`, so no existing scenario is a consumer): `secondRepoFixture(c, files)` = `fixture(c, ...)` from `lib/fsgit.mjs` for repo 1, then a second `c.makeRepo()` seeded with its own committed files, then the PATCH above, and a `doneWorkerIn(c, mgr, repoKey, files, title)` that creates a card with `repoKey` (`POST /api/projects/:id/tasks`), spawns on it (`worker_spawn` with the card's id, as `scenarios/b1-db-r4-workers.mjs` does) and commits in the returned worktree.
2. A per-repo gate: the project's gate command runs in whichever repository the merge is for, so the same `scriptGate` works for both; the scenario only needs to say which repository's worktree it edits (its `git rm` step names a path relative to the gate's own directory).
3. Retargeting a card is NOT reachable over REST for this shape: the human `PATCH /api/tasks/:id` repoKey retarget is REFUSED while any of the task's sessions still holds a worktree on disk or an undeleted branch (`checkTaskRepoKeyRebind`, `gateway/server.ts`:6883-6898, a 400), and the TS test's whole point is that worker A's worktree and branch are RETAINED by the batch. A scenario must therefore get repo 2's same-named branch another way (a second card whose id hashes to the same branch name cannot be made), or the row is marked unreachable over REST and only the event-shape half is pinned. Re-scope before building.
4. The scenarios would read the hold through the events the batch files (`batch_merge_retained` and `merge_done` with their `repoKey`) and through whether repo 1's worktree and branch survive a boot, so the boot-time orphan sweep (round 29's `b1-fsgit-r29-orphan-sweep.mjs`) is the natural second half.

## Libs touched, and consumers to re-run
- New: `lib/second-repo.mjs` only. Existing libs (`lib/fsgit.mjs`, `lib/runner.mjs`, `lib/daemon.mjs`) are used, not edited, so no existing scenario needs a consumer re-run.
- If `c.worker(mgr, { repoKey })` is added to `lib/runner.mjs` instead of a helper in the new lib, every scenario that spawns a worker is a consumer: the filtered re-run set would then be the `b1-db-r4-workers`, `b1-db-r15-mainline`, `b1-db-r16-batch` families plus all `b1-fsgit-r*` scenarios that call `c.worker`. Prefer the helper in the new lib.
- Platform: the second repository is another temp directory, so both OSes work the same; nothing depends on the host's temp layout beyond `tempDir`.

## Open questions for the card that builds it
- Whether any REST state puts a same-named branch in repo 2 while repo 1's worktree and branch are held: the human repoKey retarget does not (step 3).
- Whether the batch's retain hold is observable over REST at all, or only through the events and a boot (the TS test calls `isBranchHeld`-style helpers in process): if only through events, the first scenario is an event-shape pin, and the "inherit" half is reachable only as "repo 2's confirm does not delete repo 1's held branch".

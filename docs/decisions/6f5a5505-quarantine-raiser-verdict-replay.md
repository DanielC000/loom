# 6f5a5505 — a merge re-call gets the verdict of the op that raised the still-standing quarantine

Found by the rust-port judge against the TS reference daemon. `merge_batch` and `worker_merge_confirm` are bounded calls (`SYNC_ATTACH_BUDGET_MS`): a slow op returns `{opId, status:"pending"}` and the documented client move is to re-call with the same args. When that op's own git work latches the canonical repo into quarantine (an unconfirmed kill) and settles while no caller is inside `attach`, the re-call used to mint a SECOND op (`"quarantined"` is in `NEVER_CACHED_OUTCOMES`, so nothing is retained) and that op was refused with the standing quarantine text. The raising op's own verdict (opId, reason, fallback list) was lost to the caller — the same class as `89539537`.

## Design

- `PendingOpRegistry` keeps a SEPARATE process-local map, `quarantineRaiserVerdicts` (key → `{opId, repoPath, identity, value}`). `NEVER_CACHED_OUTCOMES`, `retained` and `untilSupersededVerdicts` are untouched.
- Written at settle only when the op classified `"quarantined"` AND `quarantineHeldByOp(repoPath, opId)` (`git/merge-quarantine.ts`): the repo's entry still holds an outstanding raise TOKEN minted by this op (`enterMergeQuarantine` records token → op id, process-local). The entry's own `opId` is NOT used — it stays the FIRST raiser's across folds and token clears, so a second raiser folding in and the first raiser's own token later clearing would otherwise keep the first op's record servable against a latch that now belongs to another op. Attribution is structural: every raise site on the batch path (`batch-merge.ts`, via `BatchGitDeps.raisingOpId`) and the solo union-merge path (`mergeMainIntoWorktree`, via `BoundedGitDeps.raisingOpId`) now stamps the op id on the entry; the solo squash/commit sites already did.
- Read in `attach()` before the fresh mint (so before any quarantine refusal): same key, same defined `verdictIdentity`, owner check passes, and the SAME latch is still in force (`entry.opId === record.opId`). Otherwise the record is dropped and the call mints fresh. A fresh mint under the key also drops it.
- Both paths opt in through ONE option, `attach(..., { quarantineRaiser: { repoPath } })`; there is no per-path copy.

## `merge_batch` looks before its doors

A `merge_batch` call made while the repository is quarantined never gets this far: it gets the verdict of the raiser over the same worker set (raise token, unmoved tips), joins one still running, or is refused whole (record `ba4a3a35`). `attach()`'s replay above still serves `worker_merge_confirm`; a batch looks a second time directly before the attach, so its own call no longer reaches that replay.

## Limits (named, not closed)

- Process-local: a daemon restart drops the record; boot re-entry of the quarantine itself is unchanged.
- An op whose raise folded into an EARLIER entry still holds its own token and IS replayable while that token stands; once its token clears it stops being served. A raise site that passes no op id (a direct/test caller) is never attributed.
- Two later solo re-union raise sites (post-gate and admission) are threaded like the pre-gate one but no cheap test seam reaches them.
- The token → op map is never pruned (one small entry per raise that carried an op id).
- A replayed verdict's note says a human clear is the remedy, never `forceRemoveWorktree`.
- The solo identity includes the branch tip and main tip; if the op moved the worker branch before the latch (union-merge fast-forward), the re-call's identity differs and it mints fresh as before.
- Records are dropped lazily on the next read/mint of their key, not by a timer.

## Do not

- Do not add `"quarantined"` to the cached set, or serve this verdict from `retained`/`untilSupersededVerdicts`: after a human clears the latch a re-call must genuinely re-attempt (`batch-merge-quarantined-not-cached.mjs`, `merge-confirm-verdict-cache-quarantine.mjs`).
- Do not serve the record on key alone: it needs the same defined identity (an undefined identity never matches, per `3a460d4a`), the owner check, and the exact same latch still standing.
- Do not decide "this op still holds the latch" from `entry.opId` alone; ask per token (`quarantineHeldByOp`).
- Do not attribute the raiser by a before/after snapshot of the quarantine or by timing when the entry itself can carry the op id; do not match on reason text.
- Do not re-run, re-derive or re-gate anything to answer the re-call: the verdict is the stored settled value.
- Do not hand a DIFFERENT op (other candidate set, other worker) this verdict — it must still be refused.
- Do not give `merge_batch` and `worker_merge_confirm` separate copies of this logic.

Tests: `batch-merge-quarantine-raiser-verdict-recall.mjs`, `merge-confirm-quarantine-raiser-verdict-recall.mjs` (both reach the REAL raise path via an unconfirmed-kill message injected through the existing git-factory seams); the never-cached contract stays pinned by `batch-merge-quarantined-not-cached.mjs` and `merge-confirm-verdict-cache-quarantine.mjs`.

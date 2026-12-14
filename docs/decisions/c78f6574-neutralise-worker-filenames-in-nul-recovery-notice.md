# c78f6574 — worker-chosen filenames in the NUL-filled recovery notice are neutralised

`nulFilledNoticeLine` (`git/worktrees.ts`) names flagged worktree paths in the crash-recovery notice that `sessions/service.ts` (`nulFlagged` / `workerNulClause`) delivers into the manager's turn. A path is chosen by the worker, so it is untrusted text. Same principle as `de614802` (`safeAlertText`) and `d1d876f7`.

## Do not

- Do not neutralise before collapsing line breaks (CR, LF, NEL, VT, FF, LS, PS). SECURITY reason: an LF inside `[\nloom:` survives the projection and breaks the frame match, so collapsing AFTER neutralising rejoins an unescaped `[ loom:`. Secondary: the neutraliser's control strip would delete NEL/VT/FF and glue words together. The one helper is `neutraliseOneLineText` (`sessions/current-plan.ts`), shared with attention-push's `safeAlertText`; do not re-implement it.
- Do not cap the label before sanitising, or cut it through a surrogate pair (`sliceByCodePoints`).
- Do not call a raw neutraliser; use `neutraliseLoomFrames` (strips ESC/C0/C1 first).

Test: `packages/daemon/test/nul-notice-path-neutralisation.mjs`.

# 279366c1 — the `crash_recovery_nul_filled` event detail stores neutralised path labels

The event's `paths` / `untrackedPaths` are worker-chosen filenames. They are written in `recoverCrashOrphanedWorkers` (`sessions/service.ts`) through `nulPathLabel` (`git/worktrees.ts`, exported for this), the same helper the recovery notice uses (c78f6574).

Chosen: store the neutralised, capped label (option a), not raw paths with reader-side neutralisation (option b). The event is durable and read only generically by kind-agnostic event readers (`db.listEvents` and the MCP event tools built on it; a repo-wide grep finds no reader that names this kind besides the kind lists in `db.ts` and `shared/types.ts`), so neutralising once at the single write site covers every present and future reader. A reader-side exemption would need each of them to remember to neutralise. The forensic loss is small: the NUL scan only names a bounded number of paths, and a label differs from the raw path only for a name with control characters, line breaks, a forged `[loom:` frame or more than the label cap.

## Do not

- Do not store `nul.paths` / `nul.untrackedPaths` raw in the event detail.
- Do not write a second collapse+neutralise+cap composite at the write site; use `nulPathLabel`.

Test: `packages/daemon/test/crash-recovery-nul-filled-files.mjs` (`D2`).

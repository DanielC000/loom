# 1e4f6dba — pin harness auto-compaction OFF for the roles Loom recycles

From the 2026-12 Claude Code harness capability audit §3.4. Only the owner's own user-level
`autoCompactEnabled:false` kept auto-compaction off; Loom never wrote it, and `context-watcher.ts` assumed
"owner-disabled". Since Claude Code 2.1.334 the per-model auto-compact default is near 400K on 1M models, so
on a stock install a manager or worker compacts silently at about 40% and Loom's 0.80 recycle never fires.

## Decision

`writeSessionSettings` writes `autoCompactEnabled:false` into the per-session `--settings` file for `manager`
and `worker` only (`pinsAutoCompactOff`, `pty/claude-settings.ts`, called at the single `createPty` chokepoint).

- **Lever:** the settings key, not `--autocompact`. The flag only picks a window size (minimum 100k), cannot
  turn compaction off, and would need hand-syncing to each model's window and to Loom's recycle ratio.
- **Why the key reaches the session:** `autoCompactEnabled` is a documented settings.json key (scope "any
  file"), and `--settings` ranks above project and user settings (only managed settings outrank it), so the
  per-session value wins over a user-level `true` or `false`.
- **Why manager + worker:** they are the roles the context machinery recycles — the manager's ratio nudge and
  emergency check, the worker's `[loom:worker-context-high]` warn then the manager's `worker_recycle`.

## Why the others are excluded (do not "complete" the list)

- **Platform Lead (`platform`):** human-driven; a claude Lead is deliberately unwatched by the ratio watcher
  (only IdleWatcher and the codex turn-count fallback cover it), so nothing would recycle it.
- **Companion (`assistant`):** long-lived chat with no recycle path and no ratio nudges; its context-exhaustion
  check only notifies the owner. Compaction is its only relief valve.
- **setup / auditor / workspace-auditor / run / plain:** not watched for context at all.

Adding a role here is only correct together with a recycle path for it.

## Do not

- Do not widen `pinsAutoCompactOff` to a role that has no recycle path: that role would then hit the window
  limit with nothing to relieve it.
- Do not replace the key with `--autocompact <n>`: it cannot disable compaction.
- Do not read `context-watcher.ts` as relying on an owner setting: the pin is Loom's own for these two roles.
  A human `/compact` still shrinks occupancy mid-session (the accepted residual in `9f279c7b`).

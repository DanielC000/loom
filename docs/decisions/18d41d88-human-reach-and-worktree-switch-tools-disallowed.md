# 18d41d88 — harness tools that reach the human directly or switch a worker's worktree are disallowed at spawn

From the 2026-12 harness audit (parent epic e03305ca). `disallowedToolsForRole` (`pty/host.ts`) appends two more lists to the same `--disallowedTools` flag as the human-prompt (8dd1dd1c), scheduling (7a624213), cross-session (4b43a21c) and worker-unused (61b3a150) lists:

- `HARNESS_HUMAN_REACH_TOOLS` (`PushNotification`, `SendUserFile`) for every role in `LOOM_DRIVEN_ROLES` (via `isLoomDrivenRole`). They let a Loom-driven session reach the human directly, bypassing its manager; the sanctioned upward channel is `worker_report`.
- `WORKER_WORKTREE_SWITCH_TOOLS` (`EnterWorktree`, `ExitWorktree`) for `role:"worker"` only. A worker that switches worktree or branch leaves the one Loom assigned, so its work escapes what the merge sees.

Both are appended LAST, after the cross-session list. Every role outside those scopes (manager, platform, operator, plain sessions) keeps a byte-identical argv.

## Codex parity

None needed: `createCodexPty` has no per-tool lever and never reads `disallowedTools` (same as the 7a624213 record).

## Do not

- Do not add `manager`/`platform` or a plain session to the human-reach list: they are human-facing by design.
- Do not undo the spread of this list into `RESTRICTED_NATIVE_TOOLS` (card `54c8b0d3`): a `restrictedTools` session of any role loses these names.
- Do not extend the worktree-switch list to other roles without checking that role's doctrine for a legitimate need.
- Do not treat this as a substitute for the merge gate's own branch checks; it removes the tools from the model's list, nothing more.
- Do not assume codex can receive an equivalent disallow.

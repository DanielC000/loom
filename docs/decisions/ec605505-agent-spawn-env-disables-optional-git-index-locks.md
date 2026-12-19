# ec605505 — The agent spawn env sets GIT_OPTIONAL_LOCKS=0 (and nothing else git-related)

## Decision

`buildSpawnEnv` (`packages/daemon/src/pty/host.ts`; used by `createPty` for claude and `createCodexPty` for codex, role-independent) sets `GIT_OPTIONAL_LOCKS=0` in every agent session env, before the sessionEnv merge so a project override still wins.

## Why

Stale 0-byte `.git/worktrees/<id>/index.lock` files appeared in rust-port worker worktrees and blocked the worker's next commit until the Lead removed them. A `git status` takes the OPTIONAL index lock to refresh the stat cache; killed inside that window it leaves the lock (Windows git runs no cleanup on a hard kill). `GIT_OPTIONAL_LOCKS=0` stops that for `git status`.

## Attribution evidence (Lead's `lockwatch.log`, quoted as data, not verified by this worker)

- 16:55:13.616Z: an `index.lock` was CREATED in `.git/worktrees/19812411e18d`. The only live git.exe was `git.exe diff --name-only`, parent `pwsh -NoProfile -File ~/.claude/statusline.ps1`. The same shape recurred at 16:55:14.9, :15.9, :16.6, :17.5.
- The STALE lock (mtime 16:55:25.480746Z) was created at 16:55:25.481 when the only live git.exe was `git.exe diff --name-only` with its parent ALREADY GONE: a statusline run superseded and killed mid-refresh.

## What this fix does NOT cover (measured, git 2.47.0.windows.2, 300-file fixture, stale stat, fs.watch on `.git`, 20 runs each)

Index.lock creations: `git diff --name-only` plain 8/20; with `GIT_OPTIONAL_LOCKS=0` 8/20; `git diff --stat` with it 8/20; `git status --short` plain 5/5 (the test's positive control) and with it 0/20. So **`GIT_OPTIONAL_LOCKS=0` alone does NOT stop porcelain `git diff` from taking `index.lock`** — consistent with `bounded.ts` @decision 1143e6c3 (`diff.autoRefreshIndex=false` is the lever for `diff`). The statusline's `git diff --name-only` therefore stays uncovered by Loom; its fix belongs in the owner's `~/.claude/statusline.ps1` (e.g. `git -c diff.autoRefreshIndex=false diff ...`). Counts are small-n and timing dependent.

## Rejected: injecting `diff.autoRefreshIndex=false` via `GIT_CONFIG_COUNT`

The first version of this card did that (commit f0369daf4) and was backed out. simple-git refuses any explicit env carrying `GIT_CONFIG_COUNT` unless the caller enables `allowUnsafeConfigEnvCount`: with `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=diff.autoRefreshIndex GIT_CONFIG_VALUE_0=false` in the process env, `boundedSimpleGit(repo, ms, {...process.env}).raw(["rev-parse","HEAD"])` threw `Use of "GIT_CONFIG_COUNT" is not permitted without enabling allowUnsafeConfigEnvCount` (Lead's measurement on main's dist; I did not re-run it). Every agent shell inherits the spawn env, so daemon code a worker runs and any end user's own simple-git tooling using `{...process.env}` would break, while the merge gate (daemon env) stays green. `bounded.ts` itself documents `GIT_CONFIG_COUNT` as blocked-if-present.

## Do not

- Never inject `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` into the agent env (simple-git refuses it; breaks user tooling). `test/spawn-env-git-index-lock.mjs` guards this.
- Do not set `GIT_OPTIONAL_LOCKS` after the sessionEnv merge.
- Do not claim `GIT_OPTIONAL_LOCKS=0` covers porcelain `git diff` (measured above: it does not).
- Do not edit the owner's `~/.claude/statusline.ps1` from Loom.

Rust sibling: the Rust spawn path needs the same `GIT_OPTIONAL_LOCKS=0` (and the same no-`GIT_CONFIG_COUNT` rule); separate card.

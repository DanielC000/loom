# 4339f94a: keep a worktree's dependency install inside the worktree

Scope: `packages/daemon/src/git/provision-root.ts`, `provision-yarnrc.ts`, and `provisionWorktreeDeps` in `worktrees.ts`. The rules are the Rust port's (its record `4181e811-provision-a-worker-worktree.md`), which holds the full reasons and measurements.

## Why

npm, pnpm and yarn search upward for their own root. A root above the worktree is where they install, and delete, while still exiting 0, so it was logged as a success. Worktrees live under the user's home, so one stray `package.json`, workspace file or rc file there is enough. Reproduced through `createWorktree` on the old code with npm 10.9.2, pnpm 10.32.1 and yarn 1.22.22 (Windows, offline): a parent package deleted by npm (no `package.json` in the worktree) and by yarn (under `workspaces`, and through `--modules-folder` in a parent `.yarnrc`), another project's tarball deleted through `yarn-offline-mirror-pruning`, and installs written into the parent by npm and pnpm.

## Decisions

- **Plan before any command** (`planProvision`), ahead of the injectable `deps.provision` seam too.
- **A manifest or lockfile is a regular file.** A directory of its name is not one: npm walks past a `package.json` directory and installs in the parent, and pnpm takes only a FILE as `pnpm-workspace.yaml`.
- A lockfile with no `package.json` beside it: skipped, with one `[worktree:provision:SKIPPED]` line.
- pnpm with no `pnpm-workspace.yaml` in the worktree and one above: `--ignore-workspace` BEFORE the install command. A build runs only when the worktree has its own workspace file, so it never needs the argument.
- npm, or yarn in a worktree that is not itself a workspace root, under a `package.json` above that declares `workspaces` or cannot be read: nothing runs, and the install is logged FAILED with the reason. A `package.json` DIRECTORY above is ignored for npm, as npm ignores it, and refuses yarn, which reads it.
- **yarn's own root needs a `packages` ARRAY** (`workspaces: []` or `workspaces: { packages: [] }`, yarn's `extractWorkspaces`). A string, `null` or `nohoist` alone does not stop yarn, which then installs in the parent. A root without `private: true` does stop there (yarn then fails), so it is not refused.
- yarn: a `.yarnrc` or `.yarnrc.yml` in any directory above may hold only known-harmless settings. The list and the line parsing are copies of Rust's; the test table holds Rust's and more rows.
- **yarn's user-level rc files are held to the same list** (`yarnUserRcFiles`), named by the child's environment: `<PREFIX or the node folder>/etc/yarnrc`, `%LOCALAPPDATA%\Yarn\Config` on Windows or `$XDG_CONFIG_HOME/yarn` elsewhere (`~/.config/yarn` without them), `~/.config/yarn/config`, `~/.config/yarn`, `~/.yarn/config`, `~/.yarnrc`, `~/.yarnrc.yml` (also under `os.homedir()`, which root with `HOME` unset reads as well as `/usr/local/share`), and `/etc/yarnrc`, `/etc/yarn/config` off Windows. A directory at one of them refuses nothing. Measured: a `--modules-folder` line in each file read for flags, and an offline-mirror setting in `~/.yarnrc` or `<prefix>/etc/yarnrc`, deleted outside the worktree. **The cost: one unusual setting in any of them refuses yarn in every worktree.**
- `YARN_<NAME>` variables pass to the child on the same rule; `NPM_CONFIG_WORKSPACE_DIR` is withheld. Measured: each of `NPM_CONFIG_WORKSPACE_DIR` (pnpm) and `YARN_YARN_OFFLINE_MIRROR` with pruning (yarn) reaches outside the worktree without this.
- Both the path as given and the one it resolves to are walked, each folder once.
- A refusal or a failure never blocks the spawn.

## What bounds the reads

The folders above a worktree may be slow or gone (a network home). The planner's reads are asynchronous, so the event loop keeps running; a manifest is capped at 4 MiB and an rc file at 1 MiB, counted as read. After `PROVISION_PLAN_TIMEOUT_MS` (10 s) a plan is refused and its walk starts no further read.

A stalled read cannot be cancelled and keeps its libuv thread, so every planner read goes through one gate (`provision-reads.ts`):

- At most TWO reads are in flight in the whole daemon, so at most two can be hung. A read is hung once it alone has taken the whole bound.
- No second read starts in a folder that has one in flight, so retries on one bad worktree hold one slot. A plan that needs a hung folder refuses at once, naming it.
- One hung read leaves the other slot, so other worktrees go on being planned. With two, a new plan refuses at once, naming one of the folders.
- A read that returns, however late, frees its slot and its folder without a restart.

An earlier shape ran walks one at a time. It made a healthy project wait for a slow one's whole walk, and one read that never returned refused every project until a restart.

**Accepted: the daemon's own lateness can refuse a healthy install** (card `fd352056`). Both bounds are wall-clock, so two things that are not a stalled folder pass them. Measured on Linux against the built planner, on a healthy npm project that otherwise ran in 2 ms:

- **The event loop is blocked past the bound.** Blocked 10,500 ms from a `setImmediate` callback at the default 10 s: refused. At a 200 ms bound, 400 ms blocked refused and 100 ms ran. The expired timer ran before the finished read's callback; a block at another point of the loop was not tried.
- **All libuv threads are held.** With 4 of 4 held by opens that never return and the loop still ticking: refused after 10,001 ms. With 3 of 4: ran in 1 ms. A read's bound includes its wait for a thread.

The effect is one `[worktree:provision:FAILED]` line and a worker without dependencies: nothing persists, the spawn goes on, and the same project was planned once the threads were free. How often the live daemon stalls that long is NOT measured. Counting only time the loop was responsive was rejected: it adds timer logic to a safety check and fixes only the first case.

Not gated or time-bounded: the reads inside the worktree (the lockfile and `pnpm-workspace.yaml` stats of `detectPackageManager` and `isWorkspaceMonorepo`, the `package.json` read after the install, and the two `access` checks of `hasIntactNodeModules`). They are asynchronous, but a link there to a stalled drive holds that spawn and one thread until it returns.

## Where TS and Rust still differ

- TS runs the command through a shell, and keeps `cmd.exe` out of the worktree with `NoDefaultCurrentDirectoryInExePath`. Rust resolves an absolute path from `PATH`. What each withholds from an install, and which linked `node_modules` each refuses: `ba498d47`.
- TS keeps its own timeouts, output tail (unmasked) and `npm ci` fallback.
- The yarn rc key shown in a refusal is masked by a simpler pattern than Rust's.
- The TS table has rows Rust's lacks, one for a JavaScript difference (a U+FEFF counted as whitespace) and the rest for parsing rules Rust's table does not pin.

## Flaws Rust still has

Until its own card lands, the Rust port has three of the flaws fixed here: a `pnpm-workspace.yaml` DIRECTORY in the worktree suppresses `--ignore-workspace`; any `packages` key counts as yarn's own root; and yarn's user-level rc files are not looked at.

## Open gaps, shared with Rust

- **yarn 1 reads `.npmrc` from the directories above, and neither side looks at them.** Measured: `yarn-offline-mirror` plus `yarn-offline-mirror-pruning` in a parent `.npmrc` deleted another project's tarball. A fix needs its own allow list for `.npmrc` under yarn.
- **yarn 1 reads `npm_config_*` variables too.** Measured: `npm_config_yarn_offline_mirror` plus `..._pruning` passes the filter and deletes. These come from the daemon's own environment, not from a folder above.
- The node that runs yarn may not be the daemon's, so its `etc/yarnrc` can be missed when `PREFIX` is unset.
- Rust's named gaps apply as well: Berry not run, a workspace named by another file, a workspace file that appears during an install, a repository script that installs again, a `packageManager` field above.

## Do not

- Do not run a manager without a REGULAR `package.json` file beside the lockfile, and do not test a manifest with `existsSync`.
- Do not count a `packages` value that is not an array as yarn's own root.
- Do not read the folders above a worktree synchronously or outside the gate, allow more than two such reads at once, or make one project's walk wait for another's whole walk.
- Do not move an isolating argument after the command.
- Do not keep npm or yarn inside with an argument (`--workspaces=false`, `--prefix`): refuse. `--workspaces=false` installs only a monorepo root's own dependencies and exits 0.
- Do not turn the yarn allow list into a deny list, and do not add a name yarn's own source or documentation does not confirm.
- Do not change the list or the line parsing on one side only; the TS and Rust tables stay the same.
- Do not start an install or build ahead of `planProvision`, or with an environment that skipped `provisionEnv`.

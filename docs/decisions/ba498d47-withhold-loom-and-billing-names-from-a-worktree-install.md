# ba498d47: a worktree's install gets no Loom or billing name, looks no program up in the worktree, writes through no link that leaves it, and dies whole on a timeout

Scope: `provisionEnv` (`git/provision-root.ts`), `git/provision-links.ts`, `provisionWorktreeDeps`, the install runner, `hasIntactNodeModules` and `reclaimNodeModulesDir` (`git/worktrees.ts`), and the leaf `pty/spawn-env-scrub.ts`. Follows the Rust port (its record `4181e811-provision-a-worker-worktree.md`).

## Why

An install and a build run the repository's own scripts. Reproduced offline with npm 10.9.2, pnpm 10.32.1 and yarn 1.22.22 on Windows, made-up values:

- A `postinstall` received the daemon's `LOOM_*`, `ANTHROPIC_*`, `AWS_BEARER_TOKEN_BEDROCK`, `OPENAI_*`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN`, which an agent session does not get (`c8eeda93`, `6a94d4f0`).
- With `node_modules` a junction to another folder, `npm ci` emptied that folder and replaced the junction, logged as a success.
- With a workspace MEMBER's `node_modules` a junction, `npm ci` and yarn emptied the target, and `npm install` and pnpm wrote into it, all exiting 0 (pnpm left it alone only for a member with no dependencies).
- A `npm.cmd`, `pnpm.cmd` or `yarn.cmd` committed in the worktree ran instead of the real one. Only when the daemon's environment has no `NoDefaultCurrentDirectoryInExePath`.
- A timeout killed only the shell: its grandchild went on running.

## Decisions

### Environment

- **The names are the session spawn's predicates** (`isAlwaysScrubbedEnvKey`, `isClaudeConfigDirEnvKey`, `isAnthropicSpawnEnvKey`, `isOpenAiSpawnEnvKey`), plus every `LOOM_*` by prefix and `CODEX_HOME` by name. The first two live in `pty/spawn-env-scrub.ts`, so the git layer loads neither the pty host nor `claude-config.ts` (which imports `worktrees.ts`). Registry tokens, proxies and ordinary names pass.
- **`CLAUDE_CONFIG_DIR` and `CODEX_HOME` are withheld**: an install has no use for the folder that holds an engine's login. `6a94d4f0` keeps `CODEX_HOME` flowing because it "carries the ChatGPT login and must keep flowing": a codex session needs that login, an install does not. `HOME` still passes, so the default folders stay readable.
- **`LOOM_PASS_ANTHROPIC_ENV` and `LOOM_PASS_OPENAI_ENV` do not apply.** They restore how a SESSION is billed. A build that really needs such a key is run by the worker, in a session that has it.
- **No build of this repository needs a withheld name.** Its build scripts read `LOOM_SYNC_SKILLS_REPO_ROOT` (`scripts/sync-claude-skills.mjs`, a test override) and `LOOM_PORT` (`packages/web/vite.config.ts`, the dev server's proxy).

### No program from the worktree

- On win32 `NoDefaultCurrentDirectoryInExePath=1` is set, replacing any spelling of the name.
- On every platform relative and empty `PATH` entries are dropped. win32 counts as absolute only a drive with a separator (`C:\x`) and a UNC or device path (`\\server\share`, `\\?\C:\x`); drive-relative (`C:x`), root-relative (`\x`, `/x`) and plain entries are relative. POSIX: a leading `/`. A quoted win32 entry may hold `;` and is kept as written; one with an unmatched quote is dropped with what it swallows. Of several spellings of `PATH` one is left, the one Node's spawn picks (the first in sorted order).
- **An absolute entry that is the worktree or inside it is dropped too** (`installEnv`, the environment every install and build starts with), compared as written and with links resolved: its programs are the repository's. An entry that cannot be resolved is dropped. All entries share one 10 s bound, so none is dropped for waiting on a free thread; when the bound leaves no entry, the refusal says so. Not seen: an alias `realpath` does not map, such as a UNC loopback path.
- **With nothing absolute left, nothing runs** and the install is logged FAILED. An empty `PATH` must never reach a POSIX shell, which reads it as the current directory.
- **Two side effects reach the repository's own scripts**, which inherit this environment: on Windows `foo.bat` without `.\` no longer resolves from the current directory, and a tool reachable only through a relative `PATH` entry is not found.

### Resolving each manager to an absolute path: rejected

It needs new `cmd.exe` quoting and a carve-out from `8ddd12c6`, and closes no case reproduced here that the two environment rules do not. Running the shim's script without `cmd.exe` is not available either: `parseNpmCmdShim` refuses the first-on-`PATH` `npm.cmd` and `pnpm.CMD` of a standard Windows Node install.

### Links

One rule for npm, pnpm and yarn, checked before any command (`linkedInstallReason`). Nothing runs, the link is left in place and the install is logged FAILED when:

- a `node_modules` anywhere in the worktree is a symlink or junction (dangling included), or cannot be checked;
- a linked DIRECTORY has its real target outside the worktree or inside `.git`;
- a link cannot be resolved for any reason but being dangling, or a directory cannot be listed;
- a root `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `pnpm-workspace.yaml`, `.yarnrc` or `.yarnrc.yml` is a link that leads outside or into `.git`, there or not: `npm install` writes its lockfile through a link.

A linked directory that stays inside the worktree is allowed, one into `node_modules` included, so a repository that links into `node_modules` installs again and not only once. What such a link leads to is then walked too: the walk does not otherwise enter a `node_modules`, and pnpm and yarn wrote outside through a member that was a link into one with a linked `node_modules` behind it. A linked file below the root does not refuse. A linked root `node_modules` also does not read as intact.

**The walk always runs**: every directory once, never into `.git` or a `node_modules` (but for the case above), never following a link while walking. It is bounded by 50,000 directories and 15 s, three listings at a time; past a bound it refuses, naming the bound and the number reached. Measured on Windows, warm: about 30 ms for this repository (277 directories), about 210 ms for 4,001 directories holding 16,000 files.

**Why there is no exemption**, each measured with real managers:

- pnpm was exempt for a linked member directory. With `shared-workspace-lockfile=false` (`.npmrc`, or `sharedWorkspaceLockfile` in `pnpm-workspace.yaml`) it installs into one. A review also reported writes and deletes under `nodeLinker: hoisted` / `node-linker=hoisted`; the fixtures of the fix round did not reproduce that. Provisioning reads none of these settings.
- The walk ran only when `workspaces` or a `pnpm-workspace.yaml` could mean members. With neither, npm and yarn still write into a local `file:` dependency, which may be a link.
- **Members are not worked out from patterns or YAML** either. An earlier form did, and accepted forms got past it: `{pk/a,q/b}`, `.*/a`, `!!pk/*`, `/pk/*`, `x/../pk/*`, `!(zz)/a`, and in YAML a flow map after `---` or a comment, an indented root, an escaped or `?` key, a merge key, a tag.

**A custom modules folder** (pnpm `modulesDir`, yarn's `--modules-folder` in the worktree's own `.yarnrc`) is not named `node_modules`. When it is a link leading outside, the directory rule refuses it; both wrote through it unchecked.

**A dangling link** that is not one of the root files is allowed. No install created its target in probes with directory junctions (member, `packages/`, `file:` dependency, `node_modules`, pnpm `modulesDir`, `virtualStoreDir` and `store-dir`, yarn's modules and cache folders, npm's cache). A write does follow a dangling FILE link, which is why the root files are checked.

**Accepted refusals**, rare and visible in the log: a build-output link that leads outside (`bazel-out`, a nix `result`), and a linked `node_modules` in a directory that is no member.

**The reclaimer leaves a linked root `node_modules` alone** (`left-on-disk`). It measured through the link and removed only the link, so it reported the target's bytes as reclaimed.

### Timeout

- A timed-out install or build kills its whole tree (`killGateProcessTree`; on POSIX the child leads its own process group) and provisioning goes on only after the child's `close`, so `npm install` never runs beside a timed-out `npm ci`.
- That wait is bounded (5 s). Past it the log says the tree could not be confirmed dead, the pipes are let go and the spawn goes on. The shell is killed only once the tree kill is over: `taskkill /T` finds the descendants through it.
- A normal exit kills nothing, as before.
- On POSIX the install no longer shares the daemon's process group, so a terminal Ctrl-C does not reach it.

## How Rust differs

- It resolves an absolute program path from `PATH` and runs no shell of its own, so it needs no `NoDefaultCurrentDirectoryInExePath`. Of several spellings of `PATH` it takes the last.
- It passes `CODEX_HOME`.
- It checks only the root's `node_modules`.

## Named gaps

- Not checked: a link swapped in during the install; a linked file below the root; links inside a `node_modules` that no link leads into; a member pattern or a setting that names a folder outside the worktree directly, with no link.
- A descendant that has left the tree (its parent exited, or `setsid`) and holds none of the output pipes is not seen by the kill or by its confirmation.
- Install scripts run as the daemon's user and can read files under its home. Only the environment is narrowed.

## Do not

- Do not keep a second list of the billing or session names: use the predicates.
- Do not apply the `LOOM_PASS_*` hatches to an install or a build.
- Do not widen the billing match to the whole `CODEX_` prefix, and do not withhold registry tokens or proxies.
- Do not give an install a relative `PATH` entry, fall back to the original `PATH` when none is left, or drop `NoDefaultCurrentDirectoryInExePath` on win32.
- Do not run a manager over a linked `node_modules` anywhere, or over a linked directory or root manifest or lockfile that leads outside, and do not remove the link.
- Do not exempt a manager, and do not skip the walk for a manifest that declares no members.
- Do not work out members from patterns or YAML, and do not pass a walk that could not finish.
- Do not give an install a `PATH` entry inside its worktree, and do not kill the shell while its tree kill is still running.
- Do not test for the link with `existsSync` or `stat`: they follow it.
- Do not settle a timed-out install before its tree kill, or wait for that kill without a bound.

# a799f797 — codescape's `ingest`/`serve` children are spawned with `GIT_OPTIONAL_LOCKS=0`

Three stale 0-byte `index.lock` files appeared in rust-port worker worktrees on 2026-12-16 with no older git process running. Each blocked the worker's next `git add`/commit until the Lead removed it.

## Root cause: ATTRIBUTED, not proven

Codescape is an external binary the daemon spawns (`codescape/supervisor.ts`: `ingest`, and the long-lived `serve`). Both children inherited the daemon's own env, which carries no `GIT_OPTIONAL_LOCKS` (only agent-session envs get it, `pty/host.ts`). In the codescape repo, `src/gitInfo.ts` runs `git -C <root> status --porcelain` via `execFileSync` with a 5 s `timeout`, from `ingestRepo` (`src/ingestPipeline.ts`), and the live overlay ingests a worker WORKTREE's on-disk state (`src/live/overlayController.ts`). A stat-stale index (e.g. after a mass file rewrite) makes `status` rewrite the index under `index.lock`; Node's timeout kill is TerminateProcess on Windows, which skips git's lock cleanup.

Evidence: it matches all three criteria (runs on worker worktrees, can take the lock, can be killed hard) and `1143e6c3` already listed "codescape's own `git status --porcelain` on worktrees" as NOT covered.

Unproven: that codescape ran on those worktrees at those instants, and that status exceeded 5 s there. The codescape logs live under the real `~/.loom` and were deliberately not read. Rejected as unlikely on Windows: SIGPIPE from `| head`/`| tail` (git exits through its own cleanup on a closed pipe; 0 stale locks in 60 piped runs, though the hard-kill positive control also could not land in the lock window, so that rig proves little).

## The fix

`codescapeSpawnEnv()` (`codescape/supervisor.ts`) builds the env for both spawns: the daemon env, `CODESCAPE_HOME` pinned (194d343d), and `GIT_OPTIONAL_LOCKS=0` forced over any inherited value (case-insensitive key removal first, win32 env keys are case-insensitive). `--version` and the memory sampler never run git and keep the plain env. Test: `test/codescape-supervisor.mjs`, section (a-git-locks).

## Do not

- Do not fill `GIT_OPTIONAL_LOCKS` only when absent; an inherited `1` must not win.
- Do not add a new codescape spawn that can run git without going through `codescapeSpawnEnv`.
- Do not read this as covering a worker's own git, an editor, or antivirus.

## Not done here (route to the Codescape project)

Defence in depth belongs in the codescape repo itself: `gitInfo.ts` should pass `--no-optional-locks` on its `status` read and stop killing a lock-taking git on a short timeout. Not touched from this repo.

# 052e6315 — one bounded git runner, with the canonical hardening as a layer over it

The Rust port had two git runners: `loom-setup-host`'s `RealGit` and eae46e99's canonical runner. `RealGit` read its pipes only after the child exited, so a call
that printed more than a pipe buffer (about 64 KiB on Linux, 4 KiB for Windows anonymous pipes) stalled until its own timeout killed it. The canonical runner
had the concurrent, budget-bounded drains. There is now ONE runner, `loom_setup_host::run_bounded(Command, timeout)` (`git/run.rs`), and two layers that build
the `Command` it runs.

## What ships

- **The runner** owns stdio, spawn, the kill-and-reap on every exit path, both pipe drains (one thread each, running while the child runs) and the
  wall-clock bound. The reads back wait only for what is left of the budget, so a descendant that keeps an inherited pipe open cannot hold the caller
  (eae46e99's regression, kept as `a_descendant_that_keeps_a_pipe_open_...`).
- **The stream cap fails closed.** A drain reads `cap + 1` bytes (cap 16 MiB per stream); a stream past the cap is `RunError::OutputTooLarge` and the child is
  killed. Reading only `cap` would drop the pipe, git would take EPIPE and (on Windows) could exit 0 or 141 with nothing on stderr, and `into_stdout` would
  return the truncated stdout as a success: a fail-open on, for example, a merge-driver enumeration. A stream of exactly `cap` is whole.
- **A drain thread that died** is `RunError::DrainFailed`, never `Timeout`. Drain threads are detached: a descendant holding the pipe keeps its thread (and
  only that) alive past the call, per call and unbounded across calls.
- **Exit-status contract.** Any exit is `Ok(GitOutput { code, stdout, stderr })` and the caller reads it: `code` is `None` for a signal or a terminated
  process. Only a call that could not finish is a `RunError` (`Spawn`, `Wait`, `Timeout`, `OutputTooLarge`, `DrainFailed`). `GitOutput::into_stdout` is
  simple-git's rule (exit 0: stdout; a non-zero exit with an EMPTY stderr, whatever the code: stdout, e.g. `check-ignore`'s "not ignored"; otherwise
  stderr's first line). Its `None` row ("no exit code: never a success") is a DECLARED fail-closed deviation: simple-git treats a null exit code as success
  (eae46e99 ruling 6). Only `CanonicalGit::head` (via `raw`) uses `into_stdout`; `is_ignored` reads `code` itself, as do the setup callers (`config` exits 1 for an
  unset key, `rev-parse` 128 outside a repository).
- **Setup layer** (`RealGit`): bare `git` on `PATH`, `GIT_TERMINAL_PROMPT=0`, the six repository selectors removed. DECLARED DEVIATION: the TS setup readers
  (`git/reader.ts` `isGitRepo`, `checkCommitIdentity`) run a plain `boundedSimpleGit` with no environment of their own and never `canonicalGit`, so this scrub
  is Rust's own and `GIT_TERMINAL_PROMPT=0` is inert (stdin is null and no setup call reaches a remote). Kept: harmless, and it stops an ambient `GIT_DIR` from
  answering for another repository.
- **Canonical layer** (`loom::canonical_git`): `canonical_command` = the `CANONICAL_CONFIG` `-c` pairs (including `diff.autoRefreshIndex=false`) + `isolate`
  (the working directory, nothing inherited) + the `canonical_env` environment (scrub, `GIT_OPTIONAL_LOCKS=0` with ambient stripping, sentinels, ceiling).
  d391f809's index-lock tests pass untouched.

## Callers of the runner (layer used)

| Caller | Call | Layer |
| --- | --- | --- |
| `loom-gateway` `project_init_routes` (create-project route) | `git init` via `bootstrap_project_dir` | setup |
| `loom-gateway` `project_init_routes` | `check_commit_identity`: `config user.name`, `user.email`, `remote get-url origin` | setup |
| `loom-setup-host` `project_validate/probe.rs` `git_stdout` | `rev-parse --is-inside-work-tree`, `--show-toplevel` | setup |
| `loom-gateway` `setup_mount` (`ProjectHost.git`) | hands the same `RealGit` to the setup routes | setup |
| `loom::current_plan` via `CanonicalGit` | `check-ignore`, `rev-parse` | canonical |

No current setup caller prints more than a few lines, so the stall was latent; the runner fix removes the class, not an observed incident.

## Behaviour changes, each matches TS

(1) Setup output past a pipe buffer returns instead of timing out: simple-git streams its output. (2) Output is decoded lossily: simple-git's `toString` is
utf-8 with replacement; the old `RealGit` returned "" for a stream that was not valid UTF-8. (3) A setup child starts with `CREATE_NO_WINDOW` on Windows, as
the canonical one did: TS's `windowsHide`.

## Verdicts on the TS records

- 356538ef canonical git isolation (replace refs, grafts, shallow, ceiling, shape check): KEEP, already in the canonical layer (eae46e99).
- 1143e6c3 / d391f809 optional index lock: KEEP, both pins carried (`GIT_OPTIONAL_LOCKS=0` in `canonical_env`, `diff.autoRefreshIndex=false` in `CANONICAL_CONFIG`).
- `readOnlyGitEnv` for the non-canonical `status` callers: KEEP-DEFERRED (d391f809's verdict stands). A first version of this card shipped a bare
  `GIT_OPTIONAL_LOCKS=0` helper; it was dropped because it was not TS's helper and nothing calls it.
- a746a3eb local-only env (transport keys stripped): KEEP for the canonical layer (`TRANSPORT`); the setup layer never reaches a remote and TS gives it no such strip.
- 1718416d Windows Job Object containment of the git tree: KEEP-DEFERRED to the `loom-git` step. This runner kills git, not its descendants.

## Do not

- Do not read a pipe after the child exited, and do not give a drain an unbounded wait: the read-back budget is `timeout - elapsed`.
- Do not truncate a stream silently: a stream past the cap is an error, never a short success.
- Do not route a vault or skills-store git call through the canonical layer. Their ports build the TS `readOnlyGitEnv` equivalent themselves: env-only
  `GIT_OPTIONAL_LOCKS=0` (ambient spelling replaced, case-aware on Windows) PLUS the strip of the 7 `GIT_ENV_TRANSPORT_KEYS` (including `GIT_CONFIG_COUNT`),
  and NO selector scrub (the vault pins `GIT_DIR`/`GIT_WORK_TREE`, so `RealGit`'s scrub is wrong for it). The vault also carries its `VAULT_GIT_SAFETY_CONFIG`
  `-c` flags (`vault/versioner.ts:326`). An env-only helper cannot carry `diff.autoRefreshIndex`. They build a `Command` and call `run_bounded`.
- Do not add a second runner; a new env or config layer builds a `Command` and calls `run_bounded`.
- Do not set `GIT_OPTIONAL_LOCKS` or the canonical config at a call site (d391f809).

## Not covered

- A descendant that holds a pipe past the kill outlives the call (detached drain thread, unbounded across calls); only git itself is killed.
- The cap test uses a small cap on a fixture child, not 16 MiB of real git output.
- Evidence: Windows and Linux run `48566572349` on the post-fix tree (12/12 expected tests, both EXIT=0), `judge/runs/052e6315/remote-cargo-t2/`; run `48558313960` (10/10) on the pre-fix tree stays in `remote-cargo-t1/`.

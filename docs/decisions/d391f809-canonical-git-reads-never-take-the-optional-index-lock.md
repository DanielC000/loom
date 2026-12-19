# d391f809 — the Rust canonical git reads never rewrite the index (no stat-cache refresh, no `index.lock`)

Rust sibling of primary `1143e6c3` (record `docs/decisions/1143e6c3-read-only-git-never-takes-the-optional-index-lock.md`, `git/bounded.ts`
`CANONICAL_GIT_CONFIG` and `prepareCanonicalEnv`). Mechanism: `git status` and porcelain `git diff` rewrite the index to refresh its stat cache and take
`index.lock` for the write; a git killed holding it (on Windows a kill is `TerminateProcess`) leaves a 0-byte lock that blocks every later commit in that
worktree. It fired four times on rust-port worktrees in one hour.

## What ships

- `canonical_git/env.rs`: `GIT_OPTIONAL_LOCKS=0` on every canonical call. An ambient spelling is stripped first (any case on Windows), so exactly one entry
  survives. Covers `status`; git's docs name `status` only.
- `canonical_git.rs`: `-c diff.autoRefreshIndex=false` in `CANONICAL_CONFIG`. Covers porcelain `diff` (`diff`, `diff HEAD`, `diff <base>`, `diff --stat`),
  which ignores `GIT_OPTIONAL_LOCKS`. Patch and `--stat` output are unchanged.
- Tests: `canonical_git/index_lock_tests.rs`. The observable is the byte content of `.git/index` on a stat-stale tree; each check has a positive control
  (plain git rewrites the index; for `diff`, plain git under `GIT_OPTIONAL_LOCKS=0` still does).

## Call sites of git in the workspace (verdicts)

| Site | Verdict |
| --- | --- |
| `loom::canonical_git::CanonicalGit::run` (the one canonical runner; its only consumer is `current_plan`, which runs `check-ignore`, `rev-parse`) | FIXED here |
| `loom-setup-host::git::RealGit` (`git init`, `config`, `remote get-url`, `rev-parse --is-inside-work-tree` and `--show-toplevel` in `loom-setup-host` `project_validate/probe.rs:114,121`) | no `status`/`diff`: not affected. Card `052e6315` merged the runners into one (`loom_setup_host::run_bounded`) and carried both pins in the canonical layer; record `052e6315-one-bounded-git-runner.md` |
| `xtask/src/paths.rs` (`ls-files -z`) | `ls-files` was measured not to rewrite the index; not affected |
| `Command::new("git")` in `#[cfg(test)]` code (`init`, `commit`, setup) | test setup, not under test |

## Verdicts on the TS record

- `GIT_OPTIONAL_LOCKS=0` in the canonical env: KEEP. `diff.autoRefreshIndex=false` in the canonical config: KEEP.
- `readOnlyGitEnv` (the env-only helper for callers outside `canonicalGit`): KEEP-DEFERRED. The Rust port has no such caller yet, but TS has two
  non-canonical `git status` callers, `skills/assets-git-status.ts:61` and `vault/versioner.ts:378,1939`, and neither is ported. Their Rust ports must
  pin `GIT_OPTIONAL_LOCKS=0` through ONE shared env-only helper (the `readOnlyGitEnv` equivalent). The vault repository is not the canonical checkout,
  so the versioner must not route through `CanonicalGit`. `diff.autoRefreshIndex` is a `-c` config that an env-only helper cannot carry.
- The kill-in-the-lock-window tests (`K1`/`K2`): NOT PORTED. They need a poll-until-the-lock-appears race; the index-hash checks are deterministic and
  cover the same mechanism.

## Do not

- Do not run a working-tree `diff --name-only`, `--name-status` or `--raw` through the canonical runner: with `autoRefreshIndex=false` they list every
  stat-stale unchanged file as modified. A commit range or `--cached` never reads working-tree stat data; keep every caller to those.
- Do not set `GIT_OPTIONAL_LOCKS` or `diff.autoRefreshIndex` at a call site; they live in `canonical_env` and `CANONICAL_CONFIG` only.
- Do not assume `GIT_OPTIONAL_LOCKS=0` covers `diff`; it does not. Do not drop `diff.autoRefreshIndex=false`.
- Do not add automatic removal of a stale `index.lock`; this only stops the daemon creating one on a read.

## Not covered

A lock taken by anything that is not a canonical call (a worker's own git, an editor integration, antivirus). Mandatory locks (add, commit, merge,
checkout) are unaffected either way.

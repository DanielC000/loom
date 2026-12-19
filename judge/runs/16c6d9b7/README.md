# Card 16c6d9b7: `GIT_OPTIONAL_LOCKS=0` in the Rust agent session spawn env

Compared against primary `da813889d` (`fix(pty): disable optional git index locks in agent session envs`): `packages/daemon/src/pty/host.ts` hunk at `buildSpawnEnv`, line 5504-5510 of that commit's file; record `docs/decisions/ec605505-agent-spawn-env-disables-optional-git-index-locks.md`; test `packages/daemon/test/spawn-env-git-index-lock.mjs`.

## What changed

- `crates/loom-engine/src/env.rs` `build_spawn_env` sets `GIT_OPTIONAL_LOCKS=0` right after `GIT_TERMINAL_PROMPT`, BEFORE the sessionEnv merge, so a project override wins (the TS places it at the same spot). It is the one chokepoint: `crates/loom/src/spawn_env.rs` `build_session_env` calls it for claude and codex, and has no role parameter.
- Nothing injects `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`; an inherited or sessionEnv one passes through untouched.
- Tests: engine `env::tests::optional_git_locks_are_disabled_and_a_session_env_override_wins`, `env::tests::loom_adds_no_git_config_variable_of_its_own`; seam (`build_session_env`, both harnesses, both `EnvPlatform`s) `spawn_env::tests::every_session_env_for_either_harness_on_either_os_disables_optional_git_locks_and_adds_no_git_config`, `spawn_env::tests::a_project_session_env_override_of_optional_git_locks_wins_for_either_harness`.

## Decision verdicts

`ec605505` KEEP (the env var and the no-`GIT_CONFIG_*` rule). The record's measured note that `GIT_OPTIONAL_LOCKS=0` does not stop porcelain `git diff` is carried by reference only; the TS real-git measurement section of its test is NOT ported (the Rust side tests the env value, not git's behaviour).

## Evidence (judgebox, Linux only; fresh `git archive`, `--locked`)

| Leg | Commit | Result | Log |
| --- | --- | --- | --- |
| fmt --check | `129227f8b` | EXIT=0 | `fmt.txt` |
| clippy `-D warnings` | `129227f8b` | EXIT=0 | `clippy.txt` |
| `LOOM_TEST_NO_SKIP=1` workspace test | `129227f8b` | EXIT=101: ONE failure, `resume::tests::recycle_settle::a_successor_that_never_confirms_raises_the_timeout_alert_and_a_late_ready_resolves_it_and_cancels_the_stale_question` (`pending` vs `cancelled`) | `test.txt` |
| xtask ci | `129227f8b` | EXIT=0 | `xtask.txt` |
| mutants m7277 m7278 m7279 m7280 | `d5ce5f9ee` | all KILLED, controls green | `mutants.txt` |
| workspace test, rerun | `d5ce5f9ee` | EXIT=0, no failure | `test-rerun.txt` |

`d5ce5f9ee` differs from `129227f8b` only in `judge/runs/16c6d9b7/mutants.json`, so fmt/clippy/xtask were not rerun on it.

The one red test is in code this card does not touch (recycle settle, a late-ready race reading a question state right after the resolved event). It passed on the rerun at the next commit, so it looks like a timing flake, but I did NOT reproduce it red at the parent commit and did not investigate it: a named OPEN item, not a "pre-existing" claim and not fixed. The EXIT=101 log is kept as `test.txt`. The Lead routed its diagnosis to card `bd882a5e` (the same recycle_settle family). A first fmt run (commit `af8562761`, scratch log, not committed) was red on one over-long assert; fixed in `129227f8b`.

## Mutants (`mutants.json`)

| id | breaks | killed by |
| --- | --- | --- |
| m7277 | var name changed, so `GIT_OPTIONAL_LOCKS` is absent | `env::tests::optional_git_locks_are_disabled_and_a_session_env_override_wins` (`None` vs `Some("0")`) |
| m7278 | `set` again AFTER the sessionEnv merge, so the override loses | same test (`Some("0")` vs `Some("1")`) |
| m7279 | `GIT_CONFIG_COUNT=1` injected | `env::tests::loom_adds_no_git_config_variable_of_its_own` |
| m7280 | codex session env loses the var in `build_session_env` | both seam tests (2 failed of 27) |

A first mutants run (commit `129227f8b`) reported m7278 `BAD-SPEC old occurs 0 times`: its two-line `old` did not match the box's checkout; the spec was re-anchored on one line and the whole run redone (the log here is that rerun, overwritten, not edited).

## Windows request

`request-cargo.json` (tag `16c6d9b7-cargo`): packages `loom-engine`, `loom`; filters `env::tests::`, `spawn_env::tests::`; 5 full expectTests. Validated with `node judge/ci/plan.mjs --request` (2 jobs, windows + linux). Run by the Lead as GitHub Actions run 49076307367 (snapshot `b654b0482a8a7210b632b93fb721e695ed56a53a` of tip `530464284`): both OSes EXIT=0, 112 passed, 0 failed, all 5 expectTests present (`complete=yes`, `coverage=PARTIAL`: the listed packages and filters only, not the workspace). Collected unedited into `gh/` (`SUMMARY.txt`, `judge-windows-cargo/windows-cargo.txt`, `judge-linux-cargo/linux-cargo.txt` and their provenance files). The tests are platform-neutral (they pass `EnvPlatform::Windows` explicitly), so this shows they build and pass on a real Windows host, not a Windows-only behaviour. Windows is no longer a gap for these tests.

Not covered: no real-git check that git takes no index.lock (the TS test's section 2); no check of the live child env at a real spawn, only the pure builders.

# 18ee9e32 — the Rust daemon refuses to boot on a real home from an agent session

Port of TS decision `dcc09144` (reference `packages/daemon/src/boot-precheck.ts`, `bin/lib/agent-session-home.mjs`, `bin/lib/canonical-home.mjs`). Lead decision (gen 517): the rail is wanted in Rust, because agent sessions and the judge launch Rust daemons constantly. `assertProdDbOpenAllowed` stays OBSOLETE (`dac52d7d`): that guard keyed on `LOOM_TEST` and the TS test layout, this one keys on who is launching.

## What the Rust code does

`loom::real_home` (`crates/loom/src/real_home.rs`), run as `Step::RealHomePrecheck`, the first thing `boot::prepare` does, on the blocking pool and before `HomeLock::acquire`. A refusal returns `RealHomeRefused` (the TS message, `[boot] REFUSING to start: ...`) and the process exits non-zero. No directory, lock, database, key or `.gitignore` is written; `tests/real_home_precheck.rs` compares a byte snapshot of the home before and after.

- Markers: `LOOM_WORKTREE`, `LOOM_SCRATCH_DIR`, `LOOM_PROJECT_WORK_DIR`, any one with a non-empty value, read from `Env::inherited` (names folded on Windows, exact on POSIX).
- Opt-in: `LOOM_ALLOW_REAL_HOME_IN_SESSION` is the literal `1` (`Env::allow_real_home_in_session`). Human-only; no config key, route or tool sets it.
- Refuse when `LOOM_HOME` canonicalises to `<account home>/.loom` or to `LOOM_DAEMON_HOME` (`Env::daemon_home_stamp`, an empty value is no stamp). The account home is `loom_pty::account_home()`, which finds it as Node's `os.userInfo().homedir` does (libuv `uv_os_get_passwd`): POSIX `getpwuid_r(geteuid())` and `pw_dir`, Windows `GetUserProfileDirectoryW` on the process token. An overridden `HOME` or `USERPROFILE` cannot move it. As in TS (`agentSessionRealHomeHit`) the HOME-derived path is NOT protected on its own. When the lookup fails the check fails closed: it protects `Env::user_home/.loom` instead.
- `main` prints a refusal as its bare `[boot] REFUSING to start: ...` line on stderr and exits 1, as the TS daemon does (no `Error:` prefix).
- `canonical_home` is one canonicaliser: the nearest existing ancestor's real path (links, junctions, 8.3 names), the missing tail re-attached, lower-cased on Windows. The TS `canonicalLoomHome` has no other Rust port yet (`HomeLock` compares nothing), so this is the first; a later home-comparison caller reuses it.

## Spawn-side obligations (card 3 triage note)

| Obligation | Rust |
|---|---|
| scrub `LOOM_ALLOW_REAL_HOME_IN_SESSION` and `LOOM_DAEMON_HOME` from an agent-session spawn env | already done by `loom_engine::build_spawn_env` (`BOOT_ONLY_ENV_VARS`, matched case-insensitively on Windows), covered by `spawn_env` and `loom-engine` tests |
| re-stamp `LOOM_DAEMON_HOME` after the env build | already done: `spawn_env::pin_daemon_values` (every spelling removed, then pinned, a forged `sessionEnv` value loses) |
| scrub the opt-in from a gate child's env (`buildGateChildEnv`) | NOT DONE: the Rust daemon has no gate runner or gate-child env builder yet. The obligation (TS `buildGateChildEnv`, gate-runner.ts:14-17, called at :696) moves to card `0a8cc444` (P8-7); `env-vars.tsv` names it |

## Decision verdicts

| TS record or guard | Verdict |
|---|---|
| `dcc09144` precheck before any write, marker set not widened, opt-in human-only | KEEP, as above |
| `dcc09144` "one early-boot call site in `index.ts`" | UPDATE: one step in `prepare`; a new refusal joins `real_home::check` |
| `dcc09144` launcher-side refusal (`bin/loom.mjs`, the supervisor, `f11e8cfe`) and its stop-shaped sibling `agentSessionStopRefusal` (`loom stop\|restart\|update`) | OBSOLETE for now: the Rust `loom` bin has no launcher, supervisor or stop/restart command that writes before `main`; revisit if one is added |
| `4e026f35` the one canonicaliser for a `LOOM_HOME` (`canonicalLoomHome`: native realpath of the nearest existing ancestor, 8.3 expansion, lower-case on win32) | KEEP: `real_home::canonical_home`; it is the first Rust port, so a later home-comparison caller reuses it |
| `c5325e30` a pinned post-build env value removes every case spelling first | KEEP: already honoured by `spawn_env::pin_daemon_values` for `LOOM_DAEMON_HOME` |
| `dcc09144` test-spawn hermetic-env guards (`hermeticSpawnEnv`) | OBSOLETE here: Rust tests build their own `Env` with `Env::from_vars`/`from_lookup` and a temp home; none reads the process environment |
| `assertProdDbOpenAllowed` | stays OBSOLETE (`dac52d7d`) |

## Intentional differences from TS

- Account home: closed. An earlier version of this card protected `Env::user_home/.loom`, which an overridden `HOME`/`USERPROFILE` moves; the review showed the miss was wider than recorded: a judge or throwaway daemon on a custom home H stamps H, so a session it launches with `HOME` overridden and `LOOM_HOME` = the account's real `~/.loom` was not refused, and the judge overrides `HOME` constantly. The Lead reversed the earlier "accept the gap" ruling. `loom_pty::account_home` is the one small module with `unsafe`. It lives in `loom-pty` because xtask rules 5 and the layer table let only `loom-pty` and `loom-git` write `unsafe` or depend on `windows-sys` (`libc` and `windows-sys` are already its dependencies; `Win32_UI_Shell` is the one feature added); each block has a `// SAFETY:` line, the POSIX buffer is retried on `ERANGE`, and a failed lookup fails closed on `Env::user_home`. Why this lookup: Node's `os.userInfo().homedir` is libuv's `uv_os_get_passwd`, which reads the passwd entry of the effective uid on POSIX and the process token's profile directory on Windows, never the environment.
- The refusal text and the exit are TS's: the bare `[boot] REFUSING to start: ...` line on stderr and exit code 1.
- Known shared limitation, not fixed here: the POSIX `..`-after-symlink hole in the canonicaliser exists in the TS `canonicalLoomHome` too and is primary card `573aedd3`. `canonical_home` resolves `..` lexically before the realpath, as TS does (`path.resolve`).

## Do not

- Do not move the check below `ClaimHome` or `EnsureDirs`, or into `main` after `prepare` starts.
- Do not widen the marker set to a name a human's own terminal can carry.
- Do not compare homes lexically: a junction, a symlink or an 8.3 spelling is the same home.
- Do not forward `LOOM_ALLOW_REAL_HOME_IN_SESSION` or an inherited `LOOM_DAEMON_HOME` into an agent-session or gate child. (Other children, such as the daemon's `git` calls, inherit the full environment, at parity with TS.)

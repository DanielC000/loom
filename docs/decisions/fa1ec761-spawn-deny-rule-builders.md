# fa1ec761 — the spawn's deny-rule builders, and the 3c-2 follow-ups

Rust port of the TS spawn's `permissions.deny` additions (card fa1ec761, the first half of 3c-3; the prepare closure that calls them is 58cf9cb0).
Code: `crates/loom-engine/src/{permission_rules,deny_rules,loom_home_registry}.rs`, `fspath.rs` (`canonical_or_resolved`), `crates/loom/src/spawn_env.rs`.
TS reference (the in-tree copy): `pty/permission-rules.ts`, `pty/claude-transcript.ts` 47-90, `pty/claude-settings.ts` 440-496, `pty/loom-home-deny.ts`,
`paths.ts` 750-860, `pty/host.ts` 4908 (`withTranscriptRootDenyForSpawn`) and 9798-9801 (the composition order).

## Verdicts on the TS decisions this subsystem carries

| Record | Verdict | What the Rust does |
|---|---|---|
| ac90ca8e role-scoped transcript-root deny | KEEP | `role_transcript_deny_rules` keys off the PINNED role the caller passes and `spawn_deny_list` UNIONS the rules into the deny list, so a project's own deny list can never strip them. `run` stays outside the blanket set (`TRANSCRIPT_ROOT_DENY_ROLES`, already ported). The chokepoint rule (one place, every start path) binds the prepare closure, which takes the role from the session row. |
| d78f8217 worker per-other-project deny | KEEP | `other_project_transcript_deny_rules`, with its limit carried verbatim: a deny-list over a database-derived set, fails open, never structural. |
| f2bb9dbe settings-dir read deny resolves a junction alias | KEEP, UPDATE | The real-directory twin is emitted only when it differs from the raw spelling. The TS resolves the realpath once at module load; the Rust takes the realpath from the caller PER SPAWN (`canonical_or_resolved`), so a directory aliased after boot is still covered. |
| ed0757d6 settings-dir secret files are unreadable | KEEP | `settings_dir_read_deny_rules` applies to every role, with no carve-out. |
| 37310431 / 00a999e8 home write deny | KEEP | Both registries are ported as DATA (`loom_home_registry.rs`) and a test pins every entry and its kind. The per-entry exemption, the no-role exemption and the rebound Platform roots (a SET of repo paths, one vault path, each entry following its own reader) are ported as written. |
| 8d0ba38b absolute-path rules | KEEP | `//<path>`, `//<drive>/<rest>`, plus the plain `C:/` form on Windows only. The TS branch for "plain form equals universal form" is unreachable (the universal form always has one more slash), so it is dropped. |
| a92a0913 the relocated config dir | KEEP | The rules read `ClaudeDirs`, never the process env, and ADD the absolute forms beside the home-relative rule. |

## Deliberate differences from the TS

- **D1: a project id that is not one plain path segment is refused.** `project_work_dir` returns `Err(ProjectIdRefused)` for an empty, absolute, dotted, separator-bearing or `:`-bearing id. The TS `path.join`s whatever it is given, so an id of `../x` escapes the work root and an absolute id under Rust's `Path::join` would REPLACE the root. Unreachable with a daemon-made UUID id; the guard is for a caller that ever passes text it did not make.
- **D2: the codex child's token rides the env on every OS** (`token_rides_env`), where claude's rides on Windows only. The TS `createCodexPty` sets it whenever a token exists (host.ts:7839) and codex's argv names the variable. `SessionEnvInput` no longer takes a `mcp_token_rides_env` flag: a caller could pass the wrong harness's answer, so the harness decides.
- **D3: `SpawnEnv` has a keys-only `Debug` and no `PartialEq`.** Its env holds the plaintext token and every delivered credential.
- **D4: two new log lines.** A dropped real-home opt-in and a dropped unspawnable `sessionEnv` entry now have a line each, naming only the key (the invalid entry by its prefix before `=`). The TS has no such line; without one the notes 3c-2 collected were never logged.
- **D5: no source-scanning drift guard yet.** The TS fails a test when a new `path.join(LOOM_HOME, ...)` is covered by neither registry. A new home path needs its registry entry by hand until the Rust has the same scan.
- **D6 (parity with the TS): a non-UTF-8 path is named lossily in a rule.** Node decodes such a path lossily too. The lossy text names a path that does not exist, so for a non-UTF-8 home, settings directory, config dir or Platform root the rule protects NOTHING (it fails open), and it is never wider than the real path. Arbitrary `Bash` stays the accepted residual.
- **D7: the project id is a token** (`[A-Za-z0-9_-]` with inner dots only). A one-segment test still let `...` and a space resolve to the work root on Windows and `p1.` alias `p1`. Accepted residuals: an NTFS case variant (`P1` aliases `p1`) and reserved device names (`CON`, `NUL`, `COM1`, `aux.txt`). Both pass the charset, cannot escape the root, and are unreachable because every TS mint is `randomUUID` (`gateway/server.ts:4737` and `:5764`, `platform/seed.ts:347`; the setup seed's id is minted the same way).
- **D8: the relocated transcript root is folded like `path.join`.** `ClaudeDirs::projects_root_text` folds `.`, `..` and repeated separators (`join_normalized`, POSIX and Windows rules, never made absolute), so a `CLAUDE_CONFIG_DIR` of `/srv/x/../claude` yields the rule the TS yields and not one that never matches. `projects_root()` (the read path) is NOT folded and is not parity: the TS read path folds `..` (`claude-transcript.ts:122`), the Rust one does not. Pre-existing, carded as rust-port c3841e3a; left as is here. A UNC base skips any run of separators between host and share, as Node's `win32.normalize` does.
- **D9: a deny batch is filtered against the list as it stood before the batch** (`union_deny`), so a rule the batch names twice is added twice, exactly as each `with*DenyForSpawn` step does (host.ts:4923-4927). Two other projects whose repo paths encode alike therefore give the rule twice. The home builder keeps the TS `Set` semantics.

## Pre-existing parity, not fixed here

`claude_absolute_glob` does not escape glob metacharacters in a human-set path (`LOOM_HOME`, the settings directory, `CLAUDE_CONFIG_DIR`, a rebound repo or vault root), so a `[a]` in such a path makes that rule match something else and fail open. The TS has the same gap.

## Follow-ups named, not done

- `loom/src/env.rs` `normalized` still folds env names with its own `to_ascii_uppercase`; it should route through `loom_engine::env_names_match`.
- `is_anthropic_spawn_env_key` and `is_openai_spawn_env_key` fold with `to_uppercase` on every platform by design (decision c8eeda93) and are not name-equality checks.

## Do not

- Do not build a `Read(...)` or `Edit(...)` rule around an absolute path by hand. A single-slash absolute rule is inert on POSIX; `claude_absolute_rules` is the one place.
- Do not replace a project's deny list with the spawn's rules. `union_deny` only appends.
- Do not enumerate the home's directory to build the write registry: it would deny a note the Platform or Setup agent writes, and miss a path that does not exist yet (37310431).
- Do not widen the instruction registry's exemption to `setup`, and do not give a rebound root both reader paths for one entry.
- Do not add `run` to the blanket transcript set.
- Do not describe any of these rules as a filesystem boundary: arbitrary `Bash` stays an accepted residual.

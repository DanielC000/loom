# 86cf53d9 — the Rust spawn refuses a deny root that holds glob metacharacters

Port of TS card 4719181f (`docs/decisions/4719181f-refuse-spawn-on-glob-metacharacter-roots.md` in the reference). The engine reads a `Read`/`Edit` rule path as a gitignore pattern, so a host path spliced into a deny rule with `[ ] * ? \`, or with a segment starting with `#` or `!` or ending in a space, stops matching the real directory and the deny FAILS OPEN. The spawn is refused instead, unless the human-only opt-out `LOOM_ALLOW_UNSAFE_DENY_ROOTS=1` is set.
Code: `crates/loom-engine/src/{permission_rules,deny_rules,env,env_warnings,claude_config}.rs`, `crates/loom/src/{env,start}.rs`, `crates/loom/src/spawn/prepare.rs`, `.../prepare/model.rs`.

## Verdicts on the TS decisions

| Record | Verdict | What the Rust does |
|---|---|---|
| 4719181f refuse rather than warn, escape nothing | KEEP | `assert_glob_safe_root` refuses with the reference's text byte for byte; nothing is escaped (the engine documents no escape syntax; still unmeasured). |
| 4719181f the opt-out is literal `1`, daemon env only | KEEP | `Env.allow_unsafe_deny_roots` (`flag`, `== "1"`) reaches the builders through `PrepareCtx.allow_unsafe_deny_roots` and `SpawnDenyInputs.allow_unsafe_roots`; no builder reads the process env. |
| 4719181f never forwarded to a session | KEEP | In `BOOT_ONLY_ENV_VARS` (the daemon env never reaches a child) and dropped from a `sessionEnv` by `is_allow_unsafe_deny_roots_env_key` (every case variant on Windows), with the reference's warn text. |
| 4719181f check only a root that feeds a rule | KEEP | Each builder asserts exactly the roots it splices: settings dir (raw and real), `LOOM_HOME` (raw and real), a rebound Platform repo or vault path only where a rule is emitted, `CLAUDE_CONFIG_DIR` and its projects root only when set. A project repo path and a codex spawn are never checked. |
| 4719181f gate/deploy child env scrub (`buildGateChildEnv`) | LATER | No Rust gate runner yet (P8-7, card 0a8cc444). |
| 4719181f project `sessionEnv` key rejection (`mcp/platform.ts` 606-612, `realHomeOptInSessionEnvKeyError`) | DONE | `validate_project_config_override_with` (the human PATCH and project-create validator) refuses both opt-in keys, case-insensitively on every platform, after the dotted-key check and before `CLAUDE_CONFIG_DIR`, with the reference's text. The first revision of this record wrongly deferred it. The elevated Lead route (`lead_guard`) is not wired for these keys yet: LATER, with the Lead surface. The spawn-time drop remains the backstop. |
| 4719181f `[boot]` early-signal lines | KEEP | Ported by card 8e5b85c0 with the reference's text byte for byte: `loom_home_unsafe_deny_root_boot_line` (the first unsafe of the raw home and its UNFOLDED realpath, the form 04ded6eb/98d3db32e made it check) and `claude_config_dir_unsafe_deny_root_boot_line` (`loom-engine/permission_rules.rs`), warned once as the `WarnUnsafeDenyRoots` step between `EnsureDirs` and `SeedGlobalSkills`, on the blocking pool, never gating the boot. Both lines are emitted with the opt-out on or off; it only changes the wording. **Recorded gap, TS parity:** the config-dir line checks only the RAW `CLAUDE_CONFIG_DIR`, while the spawn refusal also checks the projects root under it (and its realpaths), so a config dir that is safe but whose projects root is not refuses spawns with no boot line. The TS try/catch is OBSOLETE (no throwing path). The boot reads `CLAUDE_CONFIG_DIR` with the exact-name match `start.rs` uses (`daemon_claude_config_dir`): card 027ca925, which makes that read case-insensitive on Windows, must update the boot read too (it is the same helper). **Timing deviation:** TS computes `LOOM_HOME_REAL_UNFOLDED` once at module load, before `ensureDirs` (on a fresh install the home does not exist yet, so it falls back to `path.resolve`); Rust realpaths the home after `EnsureDirs`, matching its per-spawn `canonical_or_resolved`. The two differ only when the home is created through a link during this very boot. The wording is pinned structurally: `the_four_boot_templates_are_the_reference_copys_text` renders the four templates of the in-repo reference copy of `pty/loom-home-deny.ts` and compares them with the Rust lines. |
| 4719181f residual: home-relative transcript rules splice no path | KEEP | Unchanged, still tracked on TS card 108f3563. |

## Where it sits

`prepare_claude_spawn` is the one door of every claude spawn (fresh, resume, fork, recycle, boot). `Prepare::deny_list` is its FIRST fallible step, before the engine-config trust write, the skills mirror and the settings and MCP files, so a refusal leaves nothing on disk. (The TS builds the deny list later in `createPty`; the earlier placement is deliberate and pinned by a test.) The refusal is `PrepareError::UnsafeDenyRoot`, transparent over `UnsafeDenyRoot`, whose `Display` is the reference's text.

## Parity with TS on a POSIX backslash realpath (TS 98d3db32e, card 04ded6eb; Rust card 3e11a790)

A POSIX `\` in a realpath is a filename character, so every assert (`LOOM_HOME` raw and real, the settings dir raw and real, a rebound Platform root, the config dir) sees the UNFOLDED text, and the rebound-root-vs-`LOOM_HOME` comparison uses the unfolded realpaths: `comparison_key` folds `\` and case only on Windows. Comparing folded twins skipped both the assert and the rules for a rebound `/x/we\ird` equal after the fold to a home `/x/we/ird`. Rule text is still built from the slash-folded twin, byte-identical on both platforms. The settings-directory raw-vs-real comparison stays slash-folded on both platforms, as in TS after its revert (card 56285351): the emitted rule text is slash-folded, so an unfolded compare only emits the same rule twice, and the `\` directory stays uncovered either way; the assert is the real guard. TS compares the rebound root on its lowercase-only `comparisonKey` on win32 where Rust slash-folds: equivalent, because both sides come from `canonical_or_resolved` (a realpath with `\` separators). `comparison_key` has no other caller in `loom-engine`.

## Intentional differences from TS

- The builders return `Result` and take `allow_unsafe` as an argument instead of throwing and reading `process.env`.
- The check order inside a spawn differs (above); the refusal text and its triggers do not.
- One existing test (`a_relocated_root_adds_its_absolute_forms_...`) passed a Windows-spelled config dir with the POSIX platform; a POSIX backslash is now correctly a hit, so that one POSIX line uses `C:/cfg`.

## Do not

- Do not downgrade the refusal to a warning by default; the opt-out is the only warn-only mode.
- Do not forward `LOOM_ALLOW_UNSAFE_DENY_ROOTS` into a session or a gate child, and do not let a project `sessionEnv` set it.
- Do not add a builder that splices a host path into a rule without calling `assert_glob_safe_root` for it.
- Do not move `deny_list` after the trust write or the skills mirror.
- Do not refuse a spawn over a path no deny rule splices (a project's repo path, a codex spawn).
- Do not read the opt-out anywhere but `Env`: `start::prepare_ctx` copies `env.allow_unsafe_deny_roots` and a test builds the production context to pin it (m8757).
- Do not escape the path until the engine's escape handling is measured on POSIX and Windows.

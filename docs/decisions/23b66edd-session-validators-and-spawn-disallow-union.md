# 23b66edd (P8-5 3c-1): the session validators, the spawn disallow union and the small pure spawn pieces

Scope: pure functions in their own crates. The spawn recipe (3c-2, 3c-3), the recorder and callers (3c-4a, 3c-4b) and the liveness switch (3c-5) are other cards. Reference cites are to this tree's reference copy (`packages/daemon/src`).

## What landed, and where

| TS | Rust |
| --- | --- |
| `explicitRoleGrantCarryoverError` (profiles/validate.ts:295) | `loom_contract::profile::session_grants::explicit_role_grant_carryover_error` |
| `sessionSkillsForRole` (validate.ts:273), `lockedRoleSkillsDroppedReason` (validate.ts:286) | `session_skills_for_role`, `locked_role_skills_dropped_reason`, same module |
| `agentRebindRestrictedToolsWideningError` (validate.ts:510) | `loom_contract::profile::rebind_guard::agent_rebind_restricted_tools_widening_error` |
| `frontmatterReadIncomplete` (skills/permissionWidening.ts:294), `isScannedPermissionField` (skills/permission-scan.ts) | `loom_skills::permission_widening::{frontmatter_read_incomplete, is_scanned_permission_field}` |
| `resolveConfig(p.config).obsidian.autoStart` (gateway/server.ts:4977) | `loom_contract::config::obsidian_auto_start`, called by the readopt route only; the TS spawn reads the merged sessionEnv `LOOM_OBSIDIAN_AUTOSTART` (host.ts:9654) instead, and so must the 3c-3 spawn |
| `disallowedToolsForSpawn` and its four sets (pty/host.ts:4882, 4854, 2892, 2960, 2970) | `loom_engine::{disallowed_tools_for_spawn, SpawnDisallowInputs, ...}` |
| the once-per-process scrub warn latches (pty/host.ts:5161-5163, 5240-5285) | `loom_engine::SpawnEnvWarnings` |
| the `LOOM_PASS_OPENAI_ENV` hatch read (paths.ts:644) | `loom::env::Env::pass_openai_env`; the anthropic hatch was already read |
| `meetsMinVersion` / the `-n` gate (pty/session-name.ts:36, pty/host.ts:9869) | `loom_engine::{meets_min_version, gated_session_name}` |
| recycle-no-cap, structural (gen 540) | `loom_session` registry `evaluate` |

## Decisions

### 1. The validators are pure over facts the caller read

They take `&str` roles (the profile and session roles are open strings, `SessionRole::as_str`) and borrowed grant lists. The two diverging-role branches of `explicit_role_grant_carryover_error` are kept in the reference's order: no explicit role, then no divergence, then the role-less-profile-minted-as-worker leg (judged on the AGENT ROW's own grants only, minus the fan-out exemption), then the general leg (profile grants first filtered by the harness exemption for a transcript-root-deny role, agent credential grants named first). The profile-grant half reuses `agent_guard::carried_grants` and `forbidden_key_reason`, made `pub(super)`, so the key order and reasons are one implementation.

**Caller obligation (owner 3c-4b, card 6f09b933).** The live TS caller (sessions/service.ts:3989-3993) builds `existing` from only `{vaultWrite, harness, browserTesting, documentConversion, allowDelta: resolved.allow}` and never passes `codexProvider`, so TS never refuses on `codexProvider`. The Rust caller MUST project the same slice (`codex_provider` None; harness and allow from the resolved profile; a default `Profile` when forcePlain or no profile), with a test pinning it (profile role worker, harness codex, codexProvider set, explicit role manager: allowed).

### 2. `disallowed_tools_for_spawn` takes the mount facts as inputs

`SpawnDisallowInputs` carries `restricted_tools`, `codescape_mounted`, `playwright_mounted` and the image-gen mount keys. **Stubbed inputs**: the capability registry (P8-9) does not exist in Rust, so there is no resolver for the mount keys or the mounted flags; the spawn path (3c-3) passes what it can see and `false`/empty for the rest. The reference's boolean `imageGenMounted` shape (`true` means the key `image-gen`) is not ported: a caller passes the key list, and the legacy boolean is the one-element list.

### 3. The scrub warn latches are values, not globals

TS keeps two module `let`s. `SpawnEnvWarnings` owns the two latches and the daemon owns one instance, so a test gets a fresh latch. A latch is spent only by a spawn that has something to report.

### 4. The `-n` gate is fail-closed and never probes

An older claude rejects the unknown flag and breaks every spawn, so a missing or unparseable version drops the name. The caller passes its cached version.

### 5. Recycle-no-cap is structural

`ClaimKey`'s fields are public, so the builder's `debug_assert` alone left a capped recycle reachable (a struct update, a field write, or a release build). `evaluate` now ignores the cap for `ClaimMode::Recycle`, so the text `concurrency cap reached` can never be given to a recycle, whatever built the key.

## TS decision verdicts

| Record | Verdict |
| --- | --- |
| 509176c8 (a locked session role never injects a subset from a profile of another role; clearing is allowed) | KEEP |
| acd3c688 (explicit-role mint refuses a human-set grant carried onto a diverging role; harness and null-to-worker exempt as specified) | KEEP |
| caca806c, afe1bc90 (credential grants live on the agent row; the fan-out exemption keeps only the null-to-worker leg) | KEEP |
| 8b236b22 (a rebind that strips `restrictedTools` is refused, Setup and manager only) | KEEP: the caller scoping is the caller's |
| 99f2ae1a, 015fdb23 (a byte-capped read is incomplete only when a block opened and never closed, under either reading) | KEEP |
| 712148f1 round 3 (the scan vocabulary is an exclude list, never an include list) | KEEP |
| c8eeda93, 6a94d4f0 (the scrub is announced once per process; hatches are literal `1`) | KEEP the behaviour; UPDATE the latch from a module global to an owned value |
| f9b47cd1 (gate `-n` on the installed version at the one spawn chokepoint) | KEEP |
| f1609e1a (the assistant-only Playwright pair), b7d6b7f3 (the image-gen `generate_video` union) | KEEP |
| 641cc62c (one shared claim predicate) | KEEP: unchanged |
| 5d8888b6, 709211f2, da51631b (env defaults) | not this card: 3c-2 |
| f2bb9dbe, d78f8217, ac90ca8e (E3 records) | not this card: 3c-3 |

## Do not

- Do not add a field to `SpawnDisallowInputs` to hide a missing P8-9 resolver: name it stubbed.
- Do not make a recycle's cap depend on how its `ClaimKey` was built.
- Do not turn the scan vocabulary into an include list.
- Do not probe the claude version in the spawn path; read the cached value.

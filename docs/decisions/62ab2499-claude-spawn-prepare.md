# 62ab2499 (3c-3b-2): the claude spawn prepare closure

Scope: the `loom` crate's `spawn::prepare` (the closure), `spawn::canonical_root` (the main-checkout rule), `spawn::world` (what the deny union reads from the database) and `TrustPause`, plus one read-only `loom-store` query (`Store::session_cwds_for_project_role`) and the `loom-pty` normal dependency of `loom`. Reference cites are to this tree's reference copy (`packages/daemon/src`). Evidence and the mutant table: `judge/runs/62ab2499/README.md`. The pure pieces it calls (matcher, pause function, `SessionFiles`, the boot sweep) are `docs/decisions/58cf9cb0-spawn-prepare-pure-pieces.md`; the builders for the deny union and the env are `docs/decisions/fa1ec761-spawn-deny-rule-builders.md`. Nothing here is wired to a spawn: the caller is 3c-4b (card `6f09b933`, `docs/cutover-notes.md`).

## What the closure does, in the order of `createPty` (host.ts:9647-9981)

`prepare_claude_spawn(ctx, input)` returns the closure `start_with` runs on its one blocking thread, and a receiver. In order: the claude executable (`None` is one refusal), the trust write (`ensure_trusted_resilient`, ONE refusal after ONE pause, nothing written), skills (non-fatal), the allow list and the deny union, the boot mode, the `-n` gate and the disallow union, the settings file (tracked in `Written` BEFORE the write), the mcp-config file (tracked before the write; with no token and no secret, a stale file is removed and the servers ride the command line), the argv, the Windows command-line preflight, the environment (`build_session_env`, then `LOOM_OBSIDIAN_PREFLIGHT`), the `SpawnSpec`.

## Decisions

### 1. What the prepare observed comes back as one message, not as part of the closure's result (a deviation from the approved shape)

`start_with` takes `FnOnce(&mut Written) -> Result<SpawnSpec, E>`, so the closure cannot return `{spec, files, report}`. It sends a `PrepareOutcome { files, report }` on a `std::sync::mpsc` channel, whether it succeeded or failed (`files` is `None` on failure), and the caller reads it with `try_recv` after `start_with` returns. No lock is held across an await and there is no shared mutable state. **No message means the closure never ran (a reserve or claim refusal before `start_with` called it) or it panicked.** **`files` is meaningful only with `Ok(Started)`:** the prepare can succeed and the spawn after it fail (the `Written` guard then removes both files), so a message carrying `files` does not mean the session owns them. The report carries the `trust_lock_degraded` detail (`reason`, `"unknown"` when the lock had none; TS service.ts:14344), the skills failure text, the advisory hooks the settings were written without, and the skill names and fingerprints `injectSkills` claimed (decision 7).

**D1.** The `reason` of a degraded lock names the lock file's path, as the reference's does. It is data for the event row, never logged here.

### 2. The canonical root is a standalone port of the main-checkout rule (decisions 472f14d1, 7673d096)

`GitMainCheckoutRoot` ports `resolveGitMainCheckoutRootSync` over `resolveGitToplevelSync` and `findExistingAncestorRealpath` (repo-lock.ts:52-95, 214-238): a filesystem walk from the realpath of the nearest existing ancestor, no `git` child, no cache, no `GIT_DIR`. It is NOT built on the skills crate's `FsGitDirs`: a submodule has no `commondir`, and the main-checkout rule answers the TOPLEVEL there where a git-dir resolver answers the private git dir.

**Not replicated, as in the reference:** the CLI's own check that the private worktree dir sits under `<commondir>/worktrees` and points back at this `.git` file. **Open, as in the reference (card 17237fba):** the realpath canonicalizes Windows drive-letter and 8.3 casing where the CLI's own key does not, so a `repoPath` stored with non-canonical casing can key a different entry than the CLI reads. **The alias caveat (found by the Windows leg, fix round 1):** the toplevel is a realpath, but the answer for a linked worktree or a bare common directory is the `gitdir:` / `commondir` text RESOLVED LEXICALLY (`path.resolve`, repo-lock.ts:229-237), never canonicalized. A pointer written with an alias spelling (a symlink, or the 8.3 short temp path of a hosted Windows runner) is answered as written, so it can differ from the realpath of the same directory. That is the reference's behaviour and is kept; `a_pointer_written_with_an_alias_spelling_is_answered_as_written` pins it (unix: a symlink), and the three tests that compared against a realpath now compare against the pointer's own spelling. The `gitdir:` line is read as `/^gitdir:\s*(.+?)\s*$/m` is, including `\s*` crossing a line break (so `gitdir:\n/a/b` answers `/a/b`) and its single-character backtrack when only whitespace follows.

### 3. A corrupt config is one refusal (a deviation from the reference, already made in `loom-engine`)

The reference treated an unparseable `.claude.json` as empty and overwrote it. `ensure_trusted_resilient` refuses it and writes nothing; a retryable failure (an unreadable file, a transient handle error) is retried once after one pause of 150 to 400 ms, drawn from the caller's entropy, and the second failure is the ONE `PrepareError::TrustConfig`, which names a kind and never the path (f024f21b). A lock that cannot be taken is NOT a refusal: the write happens and the degrade is reported (5b97da80).

### 4. The two Obsidian reads are different on purpose (host.ts:9654, 9931)

Skills are told Obsidian is on when the SESSION's own `sessionEnv` says `LOOM_OBSIDIAN_AUTOSTART` is exactly `"1"` (credentials and the daemon's inherited names do not count). The preflight script is set when the BUILT environment says so, inherited daemon names included, exactly as the reference reads `env.LOOM_OBSIDIAN_AUTOSTART`; an empty `LOOM_OBSIDIAN_PREFLIGHT` is replaced, a non-empty one is a deliberate override. `Env.obsidian_autostart` is never read.

### 5. The deny union's inputs are read per spawn by the async caller (`SpawnWorld`)

`read_spawn_world(store, role, project_id)` reads, for each spawn and never cached: for a worker with a project, every OTHER live project (`projects_list_all`: reserved homes included, archived ones not; TS `listAllProjects`), and for every spawn the platform home's roots, `repo_path` first and then the cwd of each unarchived non-dead platform session, once each (`session_cwds_for_project_role`, db.ts:7809; decision 37310431). The two realpaths (the settings directory and the home) are taken inside the closure, per spawn (f2bb9dbe).

### 6. No token or file content reaches a log or an error, and a path only where the reference logs one

`PrepareError` and `TrustFailure` print a kind, never a path. The shape-failure log (`[pty][settings-invalid]`) carries the session id and the violations, never the error's own context, which can name the settings file. A skills failure logs a kind and a count, not the target path.

### 7. The world carries its role, the secret is read from the map, and capability skills are bound (fix round 1)

- `SpawnWorld.role` is the role the world was read for, and the closure refuses an input of another role (`WorldRoleMismatch`) before anything is written: a world read for another ROLE is refused. The guard checks the role only, NOT the project, so a world read for (worker, project A) handed to a worker spawn in project B passes; the caller must read the world with the spawn's own project id, and card `6f09b933` adds a project-id check (the doc comments at world.rs:23-24 and model.rs:110-111 over-claim until then). `read_spawn_world` reads everything in ONE store closure (`Store::spawn_world_rows`). **A store error there must refuse the spawn** (fail closed, as the reference's reads throw out of `createPty`): an empty world would drop the other projects' transcript rules and the home's roots without a trace.
- Whether the servers go in the `0600` file is read from the map (`mcp_config_has_secret`, host.ts:4944-4961: any non-empty string in any server's `env` or `headers`), ORed with a real MCP token (a50b8afd). There is no caller flag.
- `injectSkills` is called with the capability-bound table (`CAPABILITY_BOUND_SKILLS`), as `createPty` does (host.ts:9663, defaulting the seventh parameter, inject.ts:1139), so `loom-shadcn` reaches a session only when `shadcn` is granted AND its cwd is a worktree (31f997e7). The reference comment "empty today" (host.ts:9657) is stale.
- The skills' claimed names and fingerprints are kept on the report, for the scan decision 015fdb23 owns (below).

## Verdicts on the reference's records

| Record | Verdict | What the Rust does |
|---|---|---|
| 5b97da80 (a held trust lock is broken on a dead holder or a hard ceiling; a degraded lock still writes, and is reported) | KEEP | `trust_lock_degraded` is data in the report; the engine's lock is unchanged. |
| f024f21b (one whole-call retry after a jittered pause; never a wider inner budget) | KEEP | One pause, one retry, then one refusal. The pause source is injected (`TrustPause`), so a test asserts the bound without sleeping. |
| 7673d096, 472f14d1 (a synchronous walk; the main-checkout rule is not the git-dir resolver) | KEEP | Decision 2. |
| e789ef3b, 37310431 (the engine reads its per-project state under the canonical root; the platform home roots are a SET with the lead's pinned cwds) | KEEP | Decisions 2 and 5. |
| 17237fba (key and casing of the per-project entry) | KEEP, open | Named in decision 2, with the 8.3 / alias caveat; not fixed here. |
| 31f997e7 (a capability-bound skill is withheld unless the capability is granted AND the cwd is a worktree; delivery hygiene, not a boundary) | KEEP | The closure passes `CAPABILITY_BOUND_SKILLS`; three cases pin it (not granted, granted outside a worktree, granted in one). |
| d78f8217 (a worker's other-project transcript deny) | KEEP | `SpawnWorld.other_projects`, reserved homes included, pinned by a store test. |
| f2bb9dbe, ed0757d6 (the settings directory is unreadable, under both its spellings) | KEEP | The realpath is taken per spawn. |
| a50b8afd (a real MCP token forces the file; the file is removed at ready and at exit) | KEEP, the removal is 3c-4b | A token or a secret in any server's `env` or `headers` forces the `0600` file; `SessionFiles` (3c-3b-1) owns the removal. |
| ea2fbcca (refuse a settings file the CLI would reject) | KEEP | The writer refuses; the closure logs the violations without the token and refuses once. |
| 51926260, f9b47cd1, 8dd1dd1c, 7a624213, 61b3a150, c1575ee7 (boot mode, the `-n` gate, the disallow sets, shell execution off for driven roles) | KEEP | The engine builders are called in the reference's order with the caller's mount facts. |
| 015fdb23 (the cwd skill permission-frontmatter scan of host.ts:9674-9696, and the placed-name registry that feeds it) | KEEP, the scan is deferred to 6f09b933 | `loom-skills` has the detector (`permission_widening`) and the strip, but NO cwd scan and no event for it (grep: no `CWD_SKILLS`/`skill_permission` hit in `crates/`; the known-present control is `permission_widening_field`). The closure carries `claimed_names` and `claimed_fingerprints` on the report so the caller can run the scan the way host.ts:9677 does. `disableSkillShellExecution` IS written. |
| 0050a17e, abcf0eba (no prompt on argv; the Windows command-line preflight) | KEEP | `preflight_windows_command_line` runs on a Windows platform; the prompt has no field. |
| 9d73e537 (prune the skills manifest on current liveness) | KEEP | `PrepareCtx.is_session_live` is the registry's `is_live_or_starting` (3c-3b-1). |
| 462c4ae8 (auto-mode setup is suppressed in the per-session file, never in `.claude.json`) | KEEP | The writer's; `ensure_trusted` writes only trust, MCP and the import decline. |
| 5d8888b6, 5eace211, ad41d0dc (scratch dir, project work dir, env pins) | KEEP | Created best-effort before the env is built; a project id that is not a plain token is refused. |

## Deliberate differences from the TS

- **D2.** A path that is not valid UTF-8 (the working directory, the scratch directory, the home, the project work directory, the claude executable, the settings and mcp-config paths) is refused with `NotUtf8`; JavaScript strings never carry one.
- **D3.** A project id that is not a plain token is refused (`ProjectId`), from the existing `spawn_env` guard.
- **D4.** A skills failure's text names a kind and a count, not the target path or the OS message.
- **D5.** The `PrepareOutcome` channel of decision 1.
- **D6.** A claude executable that cannot be found refuses the spawn BEFORE the trust write and the skills run. The reference's `resolveExecutable` (pty/resolve-bin.ts:37) returns the bare name when no PATH entry has it, so its `createPty` goes on to trust, deliver skills and write both files, and only then fails at the OS spawn. Refusing first is safer (no config write, no skills mirrored, no file left behind for a spawn that cannot happen); it is a visible difference, not a port.

## Not done here

- The cwd skill permission-frontmatter scan (host.ts:9674-9696, decision 015fdb23) is NOT called: `loom-skills` has no cwd scan and no event for it, so it is owned by 3c-4b (card `6f09b933`), which reads `claimed_names` and `claimed_fingerprints` from the report. `disableSkillShellExecution` IS written.
- The `[pty] spawn ...` log line with the redacted argv (host.ts:9951-9959) is owned by 3c-4b (card `6f09b933`): the closure has the argv and the secrets, but the reference logs the session id, the binary and the cwd beside it, and the redaction list is the caller's. The codex prepare, `buildMcpServers`, the capability allow list and the claude version probe are the caller's or later cards'; the closure takes their results as input.
- The settings and mcp-config files' `Windows` held-open removal is `SessionFiles` (3c-3b-1) and is untested on Windows from this branch.
- Windows junction realpath: the per-spawn realpath test is unix-only (a symlink), so the Windows leg runs the rest of the closure but not that case.

## Do not

- Do not build the canonical-root resolver on `FsGitDirs` or the git-dir helpers: a submodule's answer differs (472f14d1).
- Do not write a file before `Written::track` has its path, and do not put a token or file content in a `PrepareError`, a log line or the report's failure text, nor a path anywhere the reference does not log one (decision 6).
- Do not read `Env.obsidian_autostart` for the preflight or the skills flag: the first is the built env, the second the session's own `sessionEnv` (decision 4).
- Do not make a trust refusal, a missing hook-assets directory or a failing settings write non-fatal, and do not make a skills failure fatal (the reference's posture, host.ts:9661-9665).
- Do not take the secret-to-file decision from a caller flag, and do not pass an empty capability-binding table to `injectSkills`: both were defects of the first cut.
- Do not build the spawn input after a failed `read_spawn_world`: refuse the spawn.
- Do not cache `SpawnWorld` or the two realpaths: a project created, a home rebound or a directory aliased after boot must reach the next spawn.

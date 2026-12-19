# 58cf9cb0 (3c-3b-1): the pure pieces of the spawn prepare step

Scope: `loom-session` (`SessionRegistry::is_live_or_starting`, `remove_file_quietly`), `loom-gateway` (`WATCHED_TOOLS` is `pub` and carries the server), and the `loom` crate's new `spawn` module (`attribution`, `trust_pause`, `session_files`, `settings_gc`). Nothing here is wired to a spawn, a hook, a ready event or the boot yet: the prepare closure, the deny-union callers and the trust path are 3c-3b-2 (card `62ab2499`), the wiring of `SessionFiles` is 3c-4b (card `6f09b933`). Reference cites are to this tree's reference copy (`packages/daemon/src`). Evidence and the mutant table: `judge/runs/58cf9cb0/README.md`.

## Decisions

### 1. Liveness is the registry's, and it counts `Starting` (O3; a deviation from the reference)

The reference answers `isSessionLive` from the database row: `processState` is `live` or `starting` (index.ts:844-847, decision 9d73e537). Here `SessionRegistry::is_live_or_starting(id)` answers from the registry: any slot counts, a `Starting` one (which has no handle, so `get` cannot say it) and a `Live` one whose run has ended while its exit row is still being written (the row still says `live` until then). An id the registry no longer holds does not count.

**D1.** After an exit write that FAILED, the reference row stays `live` until a boot reconcile, so the reference keeps counting it; the registry has already let the id go. The consumer is the skills manifest prune, which then drops a dead session's entry sooner. No live session is ever pruned: a live one always has a slot. Two more windows where the registry and the row differ, both harmless: between a successful exit write and the registry's `forget` the slot is still held, so the answer is live a moment longer than the row; and the row is inserted as `starting` before `reserve` takes the slot, so the row is live a moment before the registry says so, which only under-prunes (the 9d73e537 margin). The boot sweep (decision 5) has no registry yet and takes its own closure, which the caller builds from the database as the reference does.

### 2. The `PreToolUse` matcher has one source, the watched-tool table (O20)

`loom_gateway::WATCHED_TOOLS` is now `pub` and holds `(server, tool)` pairs in the reference's order (tool-attribution.ts:87-99); the hook queue's `watched_tool` reads the tool half. `spawn::attribution::pre_tool_use_attribution_matcher` joins `mcp__<server>__<tool>` with `|`, as claude-settings.ts:11 does. One test computes the expected string by parsing the reference's own `tool-attribution.ts` (so a table edit there that Rust has not followed fails it), one pins the literal read off that file.

### 3. The trust-retry pause is a pure function of caller entropy (O19)

`trust_retry_pause_ms(entropy)` maps any `u64` onto `150..=400` whole milliseconds (claude-config.ts:647-678 draws a real number in `[150, 400)`). The caller owns the randomness and the sleep; this card builds neither.

### 4. `SessionFiles` owns the two secret files, and holds no flags (O21)

`own(id, SessionFilePaths { settings, mcp_config })`, `on_ready(id, session_start_observed)`, `on_session_start(id, ready)`, `on_exit(id)`. The caller (the live session) knows whether `SessionStart` was seen and whether it is ready; the owner only decides what to remove. Paths are two named fields, not 3b's `Started.files: Vec<PathBuf>`, because that vector has no labels and a classifier over a file name hits the dotted-id ambiguity of decision 5.

- Ready always removes the mcp-config (host.ts:15823); it removes the settings file only when `SessionStart` was observed (15827, a50b8afd).
- A `SessionStart` after ready removes the settings file the ready step skipped (host.ts:10173); before ready it removes nothing.
- Exit removes both, whatever happened before (host.ts:7529-7533): the entry keeps BOTH paths from `own` until `on_exit`, and ready and `SessionStart` only remove early, never take a path out of it. A removal that failed early (on Windows a scanner holding the file) is therefore tried again at exit, so a token never outlives its session until the next boot sweep.
- Removal is best-effort and idempotent (`loom_session::remove_file_quietly`, shared with `Written`): a missing file or an unknown id is fine, another error is logged by kind only, never by path.

`write_file_atomic` (`loom-contract` `atomic_write.rs`) removes its own temp on a failed write and on a terminal rename failure (`commit_tmp`), and creates it only if nothing is at that name. A crash between the write and the rename leaves `<file>.<pid>.<n>.loom.tmp`, which no guard tracks: the boot sweep (decision 5) is its only remover.

### 5. The boot sweep reads a name both ways a dotted id allows (O21; a deviation from the reference)

`sweep_orphaned_settings_dir_secrets(dir, is_live_or_starting)` ports mcp-config-gc.ts:56-68: every `*.json`, `*.mcp-config.json` and their temps under the settings directory whose session is not live or starting is removed; an id with no row is not live; no resumability is consulted (ed0757d6). It also removes stale Rust temps `<file>.<pid>.<n>.loom.tmp` and keeps the TS temp suffix `<file>.tmp` for a home the TS daemon wrote.

The reference reads the longer suffix first (a50b8afd). A session id may hold dots (`bare_arg` allows letters, digits, `.`, `_`, `-`), so `a.mcp-config.json` is both `a`'s mcp-config and the settings file of a session `a.mcp-config`. **D2.** The reference reaps it whenever `a` is not live, even if `a.mcp-config` is. Here both readings are candidates and the file stays when either is live. Daemon-made ids are UUIDs, so this is unreachable with a real id.

**D3.** The sweep logs a failed removal by error kind (`tracing::warn!`, no path); the reference is silent. A directory named `*.json` in the settings directory therefore warns on every boot. A file named exactly `.json` or `.mcp-config.json` reads as an empty session id, which has no row, and is reaped as in the reference.

### 6. The trust-lock re-verdict needed no change (gen 538)

`remove_if_incarnation` (loom-engine `trust_lock/removal.rs:65`) already runs `aside_is_abandoned` on the MOVED file when it is breaking a lock. Mutant m6479 drops that clause; `x1_the_reused_inode_really_matches_so_only_the_abandonment_reverdict_protects_the_new_lock` fails on it (race.rs:110).

## Verdicts on the reference's records

| Record | Verdict |
| --- | --- |
| a50b8afd (settings file removed at ready only after `SessionStart`; a late `SessionStart` removes it; the sweep reads the longer suffix first) | KEEP: decision 4; decision 5 reads the longer suffix first and adds the second reading (D2). |
| ed0757d6 (mcp-config removed at ready and at exit; the boot sweep never consults resumability) | KEEP. |
| 9d73e537 (prune on current liveness, not resumability, and not from the pty host's own maps) | UPDATE: the answer comes from the registry, with D1; never from resumability and never from a map filled after the spawn returns. |
| d15c9f36 (one `{tool, server}` table for the matcher and the watched names) | KEEP: decision 2. |
| f024f21b (one jittered whole-call retry of the trust write) | KEEP, the pause only; the retry exists in loom-engine. |
| 5b97da80, 1e2bdb9c (break a held trust lock on a dead holder or a hard ceiling; verdict re-run on the moved file) | KEEP, already in loom-engine; decision 6 pins the re-run with a mutant. |

## Do not

- Do not answer liveness from `SessionRegistry::get` or `len`: a `Starting` slot has no handle and an exited run with its row still pending is not alive, and both count here (9d73e537).
- Do not build the `PreToolUse` matcher from a second list: it is derived from `WATCHED_TOOLS`, and a tool added there is the only way to widen it (d15c9f36).
- Do not remove the settings file at ready without `SessionStart` having been seen (a50b8afd).
- Do not forget a path at ready or `SessionStart` because its removal was tried: exit removes both again, so a failed early removal cannot leave a token behind.
- Do not give the boot sweep a resumability check (ed0757d6), and do not read a settings-dir name by its shorter suffix first.
- Do not log a secret file's path or content, anywhere in this module.

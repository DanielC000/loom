# c5325e30 — spawn env / argv smuggling: refuse "=" and NUL, scrub every Windows case variant

Closes three holes the Rust port's code review found in the shipped TS spawn recipe (`pty/host.ts`).

## What is enforced, and where

- **Env-name/value smuggling** — `sanitizeSessionEnv` runs in `buildSpawnEnv` over the WHOLE merged session
  input (project `sessionEnv` plus the credential env the callers spread in front of it). It drops an empty
  key, a key containing `=` or NUL, and a value containing NUL. node-pty's `_parseEnv` emits `key=value`
  with no check; on Windows `conpty.cc` appends each pair to a wide env block with a NUL separator, so a NUL
  inside a value splits into an extra entry (real injection), and a `=` in a name splits at the first `=` on
  every OS. On POSIX `unix/pty.cc` `strdup`s each pair, so a NUL only truncates.
- **Case-insensitive scrub on win32** — `isAlwaysScrubbedEnvKey` matches the always-scrubbed daemon-inherited
  names in every spelling on win32 (injectable `platform` for tests). The `LOOM_PASS_*` hatch reads stay exact
  literal `"1"`. `LOOM_ALLOW_REAL_HOME_IN_SESSION` is never re-set after `buildSpawnEnv`, so two drops keep it
  off the child: this scrub of the daemon-inherited value, and a SESSION-SIDE drop in `buildSpawnEnv` (every
  case spelling on win32, logged by name only) of a `sessionEnv`/credential-env entry of that name. The
  validator additionally refuses the key case-insensitively on every platform (a stored config can move
  between hosts and no spelling has a legitimate use). Gate children are not reached by `sessionEnv`
  (`gate-runner.ts` builds from the daemon's own env); `buildGateChildEnv` removes the opt-in from the gate
  child in every case spelling on win32 (exact-case on POSIX) via the shared `src/env-key-match.ts` matcher.
- **Case-variant shadowing** — `assignPinnedEnv` removes every case variant of a key before setting it on
  win32. It is used for the session merge and for every pinned set after `buildSpawnEnv` (MCP token, codex
  provider key, scratch dir, daemon-home stamp, project work dir). node-pty does not de-duplicate: every own
  key of the env object becomes its own env-block entry, and a case-variant pair is a Windows duplicate whose
  winner is up to the child's lookup, so the pin must be the only spelling left.
- **Argv NUL** — `preflightWindowsCommandLine` refuses any argument (or the executable) containing NUL,
  naming the argument index only. `conpty.cc` copies the command line with `StringCchCopyW`, which stops at the
  first NUL and silently drops `--disallowedTools` / `--strict-mcp-config` / `--mcp-config`.
- **Validator** (`mcp/platform.ts` `malformedSessionEnvError`, run BEFORE the dotted-key check whose error
  echoes the whole raw key) refuses the same shapes early with a clear error. It is a runtime refine only: no
  schema key set or tool description changed.

## Do not

- Do not log a dropped key's tail or any value. A key like `GITHUB_TOKEN=ghp_…` is a pasted secret; log only
  the part before the first `=`/NUL plus a marker. Do not `JSON.stringify` the whole name.
- Do not rely on the validators for this. The project create/init routes DO run `validateProjectConfigOverride`
  (via `projects/create-input.ts`), but the credential env and already-stored rows skip it; the spawn backstop
  is the guarantee. Validating the profile `model` field was deliberately left out (the argv NUL refusal
  covers it).
- Do not add a second copy of the name-list matcher in `src/env-key-match.ts` (gate-runner, `git/bounded.ts`
  and the host's real-home drop share it). The prefix match, the CLAUDE_CONFIG_DIR predicate and the pin/scrub
  helpers in `pty/host.ts` are separate on purpose.
- Do not replace `assignPinnedEnv` with a bare `Object.assign` for a post-`buildSpawnEnv` pin.
- Do not compute the Anthropic/OpenAI session-key warnings from the raw `sessionEnv`: they read the
  sanitized copy so a dropped key is never named there.

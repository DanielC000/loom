# 4719181f — refuse a spawn whose denied paths contain glob metacharacters

Claude Code reads a `Read`/`Edit` permission-rule path as a gitignore pattern (its docs say so; the installed engine bundles a node-ignore-style matcher). Loom splices host paths into deny rules through `claudeAbsoluteRules` (`pty/permission-rules.ts`) without escaping. A root such as `C:\work[a]\.loom` makes `[a]` a character class, so the rule stops matching the real directory and the deny fails OPEN.

## What each character does (precisely)

Every spliced rule has the shape `Tool(//<root>/…<suffix>)`, with a `//` prefix and, for a directory, a `/**` suffix.

- `[`, `]` and `\` make the rule STOP matching the real directory: a character class or an escape, so the deny FAILS OPEN.
- Unescaped `*` and `?` WIDEN the rule to sibling paths. That over-denies rather than failing open, but the rule no longer names the configured directory.
- A middle segment that starts with `#` or `!`, or ends in a space, is NOT special in gitignore given the `//` prefix and the `/**` suffix (`#` and `!` only matter at the start of a whole pattern, a trailing space only at its end). Refusing them is deliberate, conservative over-refusal, kept until card 108f3563 measures what the engine does.

## Decision

Refuse the spawn (throw, loud and human-readable, never warn-only) when a root actually spliced into a deny rule for THIS spawn contains `[ ] * ?` or `\` (checked on the POSIX-normalized form: a Windows separator is not a hit, a POSIX backslash is), a segment starting with `#` or `!`, or a segment ending in a space. The one predicate is `unsafeGlobRootReason`; `assertGlobSafeRoot` throws and is called from each builder for exactly the roots that builder splices (raw and canonicalized form):

- `loomHomeWriteDenyRules` — LOOM_HOME, and each rebound Platform repo/vault candidate only where a rule is emitted for it.
- `withSettingsDirDenyForSpawn` — SETTINGS_DIR.
- `transcriptRootReadDenyRules` / `otherProjectTranscriptDenyRules` — CLAUDE_CONFIG_DIR's projects root, only when CLAUDE_CONFIG_DIR is set.

A project repo path with `[` still spawns ordinary workers, because no rule splices it. `{ }` and `( )` are literal in gitignore and are not refused. The codex harness does not use these builders, so it is not refused.

## The check runs on the UNFOLDED realpath (card `04ded6eb`)

A root's realpath is forward-slashed for comparison and rule text, but the assert must see it BEFORE that fold. On POSIX a `\` is a real filename character, so a symlinked root whose realpath holds `\` passed the check once folded, and the emitted rule (`/` where the real name has `\`) matched nothing: a silent fail-open. On win32 the helper folds `\` to `/` itself before testing, so folded and unfolded checks give the same verdict there and nothing changes.

All four assert sites now see the unfolded value:

- `LOOM_HOME_REAL_UNFOLDED` (`pty/loom-home-deny.ts`) in `loomHomeWriteDenyRules`, and the same value in `loomHomeUnsafeDenyRootBootLine`'s default paths.
- The rebound Platform repo/vault realpath in `loomHomeWriteDenyRules`: asserted unfolded, and its skip-when-equal-to-LOOM_HOME check also compares the UNFOLDED realpaths (comparing folded values would skip a `/x/we\ird` rebound root whose fold equals LOOM_HOME `/x/we/ird`, so neither the assert nor its rules would run). The fold is used for rule text only.
- `SETTINGS_DIR_REAL_UNFOLDED` (`pty/claude-settings.ts`) in `withSettingsDirDenyForSpawn`.
- `transcriptRootReadDenyRules` / `otherProjectTranscriptDenyRules` (`pty/claude-transcript.ts`) never folded anything, so they were already correct.

Card `d3b54893` (landed `2262c0cb2`) unfolded `SETTINGS_DIR_READ_DENY_RULES`'s raw-vs-realpath compare on POSIX; it was reverted (card `56285351`). The premise was false: `claudeAbsoluteRules` → `toClaudeAbsoluteGlob` (`pty/permission-rules.ts`) forward-slashes the path on every platform, so rule text is slash-folded on POSIX too and the rule built from a realpath `/x/we\ird` is byte-identical to the raw `/x/we/ird` rule. No distinct rule can exist, so the unfolded compare only added a duplicate deny entry under the opt-out. The guard is the unfolded glob-safety assert (`04ded6eb`'s rebound skip-check, kept), which refuses by default. Under the human opt-out a backslashed realpath cannot be expressed as a rule at all; that is the opt-out's accepted risk.

`LOOM_HOME_REAL` and `SETTINGS_DIR_REAL` remain the forward-slashed twins, byte-identical to before, for comparison and rule text only. Parity reference: the Rust port (card `86cf53d9`) checks all three realpaths unfolded. Test: `glob-metachar-root-refusal-backslash-realpath.mjs` (POSIX-only legs, run on a Linux host; the Windows merge gate skips them).

## Opt-out: `LOOM_ALLOW_UNSAFE_DENY_ROOTS=1`

A user whose LOOM_HOME sits under a path such as `C:\Users\Jo [Admin]\.loom` would otherwise spawn nothing, the first-run Platform Lead included. The human-only opt-out is the env var `LOOM_ALLOW_UNSAFE_DENY_ROOTS`, literal `1` only, read from the daemon's own env (`assertGlobSafeRoot`, `pty/permission-rules.ts`).

- **When to use it:** only when you cannot move the path and accept the cost below.
- **What it costs:** the builders emit the rules unescaped as before, so a deny for the named path may not match and agents may be able to write or read there. The warning is one per unsafe path per builder call, not one per spawn: the settings-dir builder checks two forms of its root and can log 2, and the other-project transcript builder logs one per other project on every worker spawn.
- **Early signal:** at daemon start `index.ts` logs a `[boot]` line when LOOM_HOME, raw or real, is unsafe (`loomHomeUnsafeDenyRootBootLine`), and another when CLAUDE_CONFIG_DIR is set and unsafe (`claudeConfigDirUnsafeDenyRootBootLine`: it refuses every transcript-deny-role spawn, the Platform Lead included). Each says whether sessions will be refused or the opt-out is on.
- **First-run Platform Lead:** the first-run marker is stamped before the spawn, so a first-run launch refused for this reason is NOT re-armed when the human later sets the opt-out; they start the Lead by hand.
- **Never forwarded:** the var is in `SPAWN_ENV_SCRUB_BOOT_ONLY` (daemon env never reaches a claude or codex session), is dropped from a project `sessionEnv` at spawn and rejected by the `sessionEnv` validator, and is deleted from gate/deploy child envs (`buildGateChildEnv`), the same pattern as `LOOM_ALLOW_REAL_HOME_IN_SESSION`.
- Documented here only. CLAUDE.md has no single list of the sibling human-only env hatches (they are described inline in separate paragraphs), so it was not edited.

## Residual (not closed)

The home-relative transcript rules (`Read(~/.claude/projects/**)` and the per-project pair) splice no host path from Loom, so nothing is checked for them. If the engine expands `~/` to the real home directory and that directory is unsafe, those denies weaken with no refusal. Tracked on card 108f3563.

## Deferred

Escaping (Option A) is not done: the CLI documents no escape syntax and whether a backslash survives its Windows POSIX normalization is unmeasured. A measured escape is a separate follow-up card.

## Do not

- Do not downgrade the refusal to a warning by default: a deny that silently stops matching is the bug. The only warning-only mode is the human-only opt-out above.
- Do not forward `LOOM_ALLOW_UNSAFE_DENY_ROOTS` into a session or gate child env, and do not let a project `sessionEnv` set it.
- Do not add a builder that splices a host path into a rule without calling `assertGlobSafeRoot` for it.
- Do not escape the path in the helper until the engine's escape handling is measured on POSIX and Windows.
- Do not pass a forward-slashed realpath to `assertGlobSafeRoot` or `unsafeGlobRootReason`: assert on the unfolded one, or a POSIX `\` filename character is erased before the check.
- Do not refuse a spawn over a path that no deny rule splices (a project's own repo path, a codex spawn).
- Do not unfold a raw-vs-realpath compare whose only effect is which RULES are emitted — rule text is slash-folded, so it can only add a duplicate; unfold a compare only where it decides whether an ASSERT runs (04ded6eb's rebound skip).

# 725bd13b — a `.cmd` claude spawn is refused when cmd.exe would execute part of its argv, and a profile `model` is charset-validated

Card `725bd13b` (security investigation). Question: can an agent-authored claude spawn argument reach cmd.exe re-parsing (the BatBadBut class) when the claude binary is a `.cmd` npm shim? Verdict: **EXPOSED** through exactly one argv element, `--model`, and only when claude resolves to a `.cmd`/`.bat`.

## The exposure

- `createPty` (`pty/host.ts`) runs `resolveExecutable(LOOM_CLAUDE_BIN || "claude")` and hands the result straight to node-pty's `spawn(bin, args)`. Unlike codex (`resolveCodexLaunchTarget`, card `e92cd4a3`), `usage-status.ts` and the codescape supervisor, it does NOT route a `.cmd` through `winCmdShimSpawnTarget`.
- `resolveExecutable` walks PATH directories in order and tries each PATHEXT extension inside a directory, so an npm-global `claude.cmd` in an earlier PATH dir beats a native `claude.exe` in a later one. A `.cmd` claude is a real deployment (`npm i -g @anthropic-ai/claude-code`).
- For a `.cmd`, `CreateProcessW` runs cmd.exe, which re-parses the whole command line. node-pty's `argsToCommandLine` (mirrored by `windowsCommandLine`) quotes an argument only when it holds a space or tab, so `x&calc`, `x|y`, `^` and `%VAR%` reach cmd.exe bare, and a `"` is escaped as `\"`, which cmd.exe does not honour, so it breaks out of the quote.
- `profile.model` was `z.string().nullable().optional()` (`profiles/validate.ts`) with no charset check, and `model` is not in `AGENT_FORBIDDEN_PROFILE_KEYS`. The Platform Lead (`mcp/platform.ts` `profile_create`/`profile_update`) and the Setup Assistant (`mcp/setup.ts` `profile_create`/`profile_update`) can write it. The Setup Assistant is the least-privilege surface, so a prompt-injected Setup session could reach host command execution: the real trust-boundary crossing.
- Proof (pure functions, nothing spawned): `validateProfile({name, model: "x&calc"})` was `ok`, and `windowsCommandLine("...\\claude.cmd", buildSpawnArgs({..., model: "x&calc"}))` emitted `--model x&calc` unquoted.
- Not exposed on the owner's own host: `claude` resolves to a native `claude.exe` there.

## Provenance of every claude argv element (`buildSpawnArgs`, called at one site, so fresh/resume/fork/recycle/boot all pass through it)

| element | source | agent-authorable? |
|---|---|---|
| bin | `LOOM_CLAUDE_BIN` or PATH lookup (daemon env) | no |
| `--resume <id>` | engine session id from the claude SessionStart hook payload, persisted via `db.setEngineSessionId`; the hook route is guarded by a per-session `hookToken` | no by agent text; see Residual |
| `--fork-session`, `--session-id <id>` | `randomUUID()` | no |
| `--settings <path>` | LOOM_HOME path plus a Loom uuid sessionId | no |
| `--permission-mode <m>` | `computeBootMode`, a fixed enum | no |
| `--append-system-prompt` | the constant `LOOM_PASTED_CONTENT_SYSTEM_PROMPT` (no cmd metacharacter) | no |
| **`--model <id>`** | `profile.model` | **yes** (Platform Lead and Setup Assistant profile tools) |
| `--disallowedTools <names>` | role constants plus `mcp__<slug>__generate_video`; the slug is validated by `SLUG_RE` (`capabilities/registry.ts`) | no |
| `-n <name>` | `pty/session-name.ts`; project, agent and task title all pass `slugify` to `[a-z0-9-]` | no (sanitised) |
| `--mcp-config <path>` | LOOM_HOME path with the sessionId (file form); the inline JSON form contains `"` and is reachable only without an mcpToken, which only a test-only direct `createPty` call does | no |

## The two layers

1. **Spawn-time refusal (structural backstop, covers stored values too).** `preflightWindowsCommandLine` (the single Windows preflight `createPty` runs for every claude spawn) runs `findCmdExeInjection` when `bin` ends in `.cmd`/`.bat` (case-insensitive). It is a STATEFUL scan of `windowsCommandLine(bin, args)`, the exact string node-pty hands cmd.exe, tracking cmd's quote state across the line:
   - `& | < > ^ ( )` are refused only OUTSIDE quotes. node-pty quotes an argument that holds a space or tab, so a spaced value keeps them inert. `( )` are in the set because a pnpm block-form shim expands `%*` inside `IF ... ( ... ) ELSE ( ... %* )`, where an unquoted `)` closes the block and runs the rest (a review probe ran `x),else,(echo.INJECTED)` as the last argument).
   - `"` inside an argument value is refused anywhere (node-pty's `\"` escape is not an escape to cmd.exe and flips its quote state), as is `%` (variable expansion runs even inside quotes) and CR/LF (cmd.exe ends the command there).
   - `!` is NOT refused: delayed expansion is off by default and runs after the special-character phase, so it can substitute a value but never execute.
   It fails closed through the existing refusal path (a thrown `Spawn refused:` error the callers already reconcile). The message names the argument index, the character class and, positionally, the immediately preceding argument only when it is a known VALUE-taking Loom flag (boolean flags such as `--strict-mcp-config` and `--fork-session`, and later values of a variadic, name none); it never quotes a value. A `.exe` or extension-less bin is never refused. The first version of this layer tested each argument against a character set; that over-refused a legitimate spaced home path (a Windows profile like `C:\Users\R & D\...`, or one with `!`) and was replaced.
2. **Charset in `validateProfile`.** `model` must match `PROFILE_MODEL_RE`: empty, or an alphanumeric first character then letters, digits and `. _ : / @ + [ ] -`, at most 200 characters. It is a strict superset of `CODEX_MODEL_ID_RE` (`pty/codex-host.ts`: the same set minus `[ ]`, max 128), so every id the codex harness accepts is storable; a `[1m]` id is still dropped with a warning at codex spawn. `+` is not a cmd.exe metacharacter. This admits every model id format Loom knows (aliases `opus`/`sonnet`, `claude-opus-4-8`, bracket suffixes `claude-opus-4-8[1m]`, Bedrock `us.anthropic...:0` and ARNs, Vertex `@date`, codex `gpt-5-codex`) and rejects spaces, quotes and every shell character. It lives in `validateProfile` so every writer (human REST, Platform Lead, Setup Assistant) gets the same rule. Existing stored values are NOT migrated; layer 1 still guards them at spawn. A profile already holding a bad `model` will also fail an unrelated `profile_update` patch (the merge is re-validated) until its model is fixed.

## Test and judge impact

- Tests that spawn a fake claude through a `.cmd` wrapper and call `createPty` directly WITHOUT an mcpToken carry the inline `--mcp-config` JSON (contains `"`) and trip layer 1. Production never takes that shape (every real spawn mints an mcpToken, so `--mcp-config` is a file path). `browser-testing-spawn.mjs` and `image-gen-disallow-createpty-chokepoint.mjs` now pass a token (file form); `mcp-config-secret-lifecycle.mjs`'s token-less spawn goes through `process.execPath`; `spawn-command-line-preflight.mjs`'s length-only argv uses an `.exe` path.
- Not run here (real-engine spawn files are off limits): `kickoff-real-spawn.mjs`, `give-up-hold-scale-real-spawn.mjs`, `disallow-harness-scheduling-tools-real-spawn.mjs` and the other `*-real-spawn.mjs`. By reading, those that go through `host.spawn` mint an mcpToken (file form) and carry no metacharacter, but a Windows judge run is the confirmation.

## Residual (not closed here)

- The `--resume <id>` engine session id is not UUID-validated. It originates from the claude hook payload and is protected only by the `hookToken`; a leaked hookToken could persist an arbitrary id. An id holds no space, so node-pty leaves it bare and layer 1 refuses any of `& | < > ^ ( )`, `"`, `%` or CR/LF in it on a `.cmd`; a hostile id built from other characters is not a cmd.exe injection, but nothing validates the id's shape.
- The inline `--mcp-config` JSON shape would be refused on a `.cmd` (accepted: test-only).
- Home-path availability on a `.cmd` claude (the Windows profile or LOOM_HOME paths that reach argv: `--settings`, `--mcp-config`):
  - STILL REFUSED: a path containing `%`; a path containing `"`; a path with NO space that contains an unquoted `& | < > ^ ( )` (e.g. `C:\Users\R&D\...`, `C:\Users\a(b)\...`).
  - NO LONGER REFUSED: a path containing `!`; a path that contains a space together with `& ^ | < > ( )` (e.g. `C:\Users\R & D\...`, `C:\Program Files (x86)\...`), because node-pty wraps it in quotes.
  - The `%` refusal is accepted until `6373e7f8` (route claude through the shim resolver) removes cmd.exe from the path altogether.
- Accepted NITs from the Code Review: argv[0] (the bin itself) is not scanned (it is resolved from `LOOM_CLAUDE_BIN`/PATH, never agent text, and cmd.exe would already have run it). (An earlier version also accepted `( )` unquoted on the reasoning that a single command line never forms an `if`/`for` block; that was wrong for a pnpm block-form shim, which supplies the block itself, so `( )` are now refused outside quotes.) Closing the pnpm block-form shim's own fragility is in scope of follow-up `6373e7f8`.

## Follow-up (separate card, filed by the Lead)

Route the claude spawn through `winCmdShimSpawnTarget` like codex, so a `.cmd` is never handed to cmd.exe at all. Caveat to settle there: the modern `@anthropic-ai/claude-code` npm shim may exec a native `claude.exe` rather than node, and `NPM_CMD_SHIM_NODE_BLOCK_RE` refuses that shape on purpose (`adeb453f`, `8ddd12c6`). Layer 1 stays as defence in depth either way.

## Do not

- Do not remove or narrow layer 1 because layer 2 exists: layer 2 does not cover stored values, other writers of a future argument, or the resume id.
- Do not widen `PROFILE_MODEL_RE` to admit a space, quote or any of `& | < > ^ ( ) % !` to make a fixture pass; fix the fixture. Do not narrow it below `CODEX_MODEL_ID_RE`.
- Do not turn layer 1 back into a per-argument character set; the stateful quote-aware scan is what keeps a spaced home path usable. A Rust sibling must copy the stateful line scan with the set `& | < > ^ ( )` outside quotes (plus `"`, `%`, CR/LF anywhere), not a per-argument character set.
- Do not echo the offending argument's value in the refusal message or a log line.
- Do not add a `cmd.exe`/`shell:true` fallback for a `.cmd` claude; see `8ddd12c6` and `e92cd4a3`.
- Do not exempt the `--mcp-config` argument from layer 1: its inline JSON can carry `&` or `|` from a URL or env value and would be mis-parsed too.

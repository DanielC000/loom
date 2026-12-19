# ad41d0dc — the spawn env is built after the sessionEnv merge, and the daemon's pinned names lose every spelling first

`crates/loom/src/spawn_env.rs` wraps `loom_engine::build_spawn_env`. TS reference: `createPty` in `packages/daemon/src/pty/host.ts` (env build, `applyMcpTokenEnv`, the `Object.assign` of the scratch, daemon-home and project-work-dir names).

## Do not

- Do not set a pinned name (`LOOM_MCP_TOKEN`, `LOOM_SCRATCH_DIR`, `LOOM_DAEMON_HOME`, `LOOM_PROJECT_WORK_DIR`) without first removing every spelling of it from the env. On Windows a second case spelling is a real duplicate in the child's env block; `pin_env` and `remove_env_name` are the one place that does it.
- Do not let a pinned name stand in from the daemon env, `sessionEnv` or a delivered credential. When there is no value to carry (the token does not ride env, or the session has no project) the name stays absent.
- Do not inline the token conditional: `apply_mcp_token_env` is the one place (decision a50b8afd). The caller resolves "rides env" once.
- Do not log a dropped `sessionEnv` entry's name past its first `=` or NUL: that tail is often a pasted secret.

## Verdicts on the TS records and guards in this subsystem

| Record | Verdict |
|---|---|
| dcc09144 (no real-home opt-in or inherited `LOOM_DAEMON_HOME` into a session) | KEEP. The inherited names are scrubbed by `build_spawn_env`; `LOOM_DAEMON_HOME` is re-stamped here from the daemon's own home after the merge. |
| a50b8afd (token rides env only on the platform that needs it, via one named function) | KEEP, with one UPDATE below. |
| 82b22817 (credential env merged first so a deliberate `sessionEnv` entry wins) | KEEP. |
| 5eace211 (`LOOM_PROJECT_WORK_DIR`, best-effort `ensureProjectWorkDir`) | KEEP. The helper never fails a spawn. |
| 6a94d4f0, c8eeda93 (hatches `LOOM_PASS_OPENAI_ENV`, `LOOM_PASS_ANTHROPIC_ENV`) | KEEP. Literal `1` only, read from the daemon env slice the caller passes; the warn latches are card 23b66edd's. |

## Intentional behaviour changes from TS

The approved change (Lead, gen 540) is one rule: the Rust spawn removes every spelling of the four pinned names from the daemon env and `sessionEnv` before it sets the daemon's own value, and leaves a name with no value to carry absent. Fail-closed for a credential-shaped name. Its observable deviations from TS are:

1. **A `sessionEnv` `LOOM_MCP_TOKEN` is never carried, on any OS.** TS merged it and only overwrote it when the token rides env, so a project's `sessionEnv` value reached the child on POSIX, and on Windows too when the token does not ride env or a case variant (`loom_mcp_token`) was used.
2. **A project-less session drops a `sessionEnv` `LOOM_PROJECT_WORK_DIR`.** TS carries it: `buildSpawnEnv` scrubs only the process env (host.ts 5214), and the `Object.assign` of the name is gated on `projectId` (host.ts 9946-9949).
3. **On Windows a case-variant spelling of any of the four names, from the daemon env or `sessionEnv`, is removed.** TS keeps it beside the canonical spelling, a real duplicate in the child's env block.
4. **A `sessionEnv` `LOOM_ALLOW_REAL_HOME_IN_SESSION` is dropped** (all case variants on Windows). Rust-only: the TS reference copy scrubs it only from the daemon env at boot. `build_spawn_env` already did this; this card keeps it and pins it with a test through the spawn module.

## Parity, not additions

On POSIX node-pty's own constructor sets `PWD` to the spawn cwd and `TERM` to `opt.name || env.TERM || default` (`node_modules/node-pty/lib/unixTerminal.js` lines 62-64). Loom always passes `name: "xterm-256color"` (`host.ts` lines 8002, 9107, 9965), so `TERM` is always that name. `loom_pty`'s POSIX backend clears the env, so the Rust spawn sets both here. Neither is set on Windows.

## Not covered here

`LOOM_OBSIDIAN_PREFLIGHT` (host.ts 9931) is a post-merge env step too, but it needs the bundled asset path and belongs to the prepare step. A project id is joined onto the work-dir root with no guard. That is not identical to TS: Rust `Path::join` REPLACES the root for an absolute id, where Node `path.join` concatenates. Unreachable with the daemon-made UUID ids.

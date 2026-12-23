/**
 * The env names a child never inherits from the daemon, as a leaf module: the session spawn (`pty/host.ts`) and a
 * worktree's dependency install (`git/provision-root.ts`) share these predicates without the git layer loading the
 * pty host.
 */
import { CODEX_PROVIDER_KEY_ENV_VAR } from "../profiles/codex-provider.js";
import { ALLOW_UNSAFE_DENY_ROOTS_ENV } from "./permission-rules.js";

/** The env var carrying a session's MCP bearer token (card a50b8afd). See `codex-host.ts`. */
export const MCP_TOKEN_ENV_VAR = "LOOM_MCP_TOKEN";

/**
 * @decision dcc09144 — daemon-launch controls must NEVER reach an agent session.
 *
 * They are the human-only real-home opt-in (an owner who starts the daemon with it would otherwise disarm the
 * boot refusal in every session it spawns) and the daemon-home stamp (re-set explicitly per spawn AFTER
 * buildSpawnEnv, so a value inherited from a daemon launched in a session can never leak through).
 */
export const SPAWN_ENV_SCRUB_BOOT_ONLY: ReadonlySet<string> = new Set(["LOOM_ALLOW_REAL_HOME_IN_SESSION", "LOOM_DAEMON_HOME", ALLOW_UNSAFE_DENY_ROOTS_ENV]);

/**
 * Does `key` name `CLAUDE_CONFIG_DIR` under the given OS's env-var-name case rules? win32 env var names
 * are case-insensitive, so any case-variant spelling matches; POSIX is case-sensitive, so only the exact
 * case matches. `platform` defaults to the CURRENT process's `process.platform`.
 *
 * @decision fbb6e8ec — the ONE shared predicate behind the config-write validator
 * (`claudeConfigDirSessionEnvKeyError`, `mcp/platform.ts`), the spawn-time scrub (`buildSpawnEnv`,
 * `pty/host.ts`) and the install environment — never duplicate this match inline in a caller.
 */
export function isClaudeConfigDirEnvKey(key: string, platform: string = process.platform): boolean {
  return platform === "win32" ? key.toUpperCase() === "CLAUDE_CONFIG_DIR" : key === "CLAUDE_CONFIG_DIR";
}

/** True for a name the child must never inherit from the DAEMON's env. Windows env names are
 * case-insensitive, so on win32 every case variant is matched (`platform` is injectable for tests). */
export function isAlwaysScrubbedEnvKey(k: string, platform: string = process.platform): boolean {
  const n = platform === "win32" ? k.toUpperCase() : k;
  return n === "CLAUDECODE" || n.startsWith("CLAUDE_CODE_") || n === MCP_TOKEN_ENV_VAR.toUpperCase() ||
    n === "LOOM_PROJECT_WORK_DIR" || n === CODEX_PROVIDER_KEY_ENV_VAR.toUpperCase() || SPAWN_ENV_SCRUB_BOOT_ONLY.has(n);
}

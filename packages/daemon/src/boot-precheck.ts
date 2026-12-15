import { loadBinLib } from "./home-lock.js";

/**
 * The ONE early-boot precheck seam: everything that must refuse a boot BEFORE any write to LOOM_HOME
 * (crash handlers, ensureDirs, skill seeding, backups, the DB open) lives here, called as the first
 * statement of `main()` in index.ts. Checks run in a fixed order; a new refusal is added to
 * `runEarlyBootPrechecks`, never as a second call site in index.ts.
 *
 * The marker list and the real-home predicate live in ONE place, `bin/lib/agent-session-home.mjs` (shared with
 * the CLI and the supervisor, which refuse BEFORE launching); this file loads it the way home-lock.ts loads
 * the canonicaliser and re-exports the constants.
 *
 * @decision dcc09144 — never run this below installCrashHandlers()/ensureDirs(), and never widen the
 * marker set to env a human's own terminal can carry.
 */

interface AgentSessionHomeModule {
  AGENT_SESSION_ENV_MARKERS: string[];
  ALLOW_REAL_HOME_IN_SESSION_ENV: string;
  DAEMON_HOME_STAMP_ENV: string;
  accountHomeDir(): string;
  agentSessionOnRealHomeRefusal(o: { env?: NodeJS.ProcessEnv; homeDir?: string; loomHome?: string; canonicalize?: (p: string) => string; identityOf?: unknown }): string | null;
}

const shared = (await loadBinLib("agent-session-home.mjs")) as AgentSessionHomeModule;

/** Opt-in (human-only, env): the owner deliberately launching a daemon on the real home from a session. */
export const ALLOW_REAL_HOME_IN_SESSION_ENV = shared.ALLOW_REAL_HOME_IN_SESSION_ENV;
/** Env vars every Loom-spawned AGENT session carries and a human's own shell does not (see the shared module). */
export const AGENT_SESSION_ENV_MARKERS: readonly string[] = shared.AGENT_SESSION_ENV_MARKERS;
/** The daemon's own LOOM_HOME, stamped into every agent session's env (`daemonHomeEnv`, paths.ts). */
export const DAEMON_HOME_STAMP_ENV = shared.DAEMON_HOME_STAMP_ENV;
export const accountHomeDir = shared.accountHomeDir;

export interface RealHomeCheckInput {
  env: NodeJS.ProcessEnv;
  /** The OS account's home dir (`accountHomeDir()`), NOT the env-derived `os.homedir()`. */
  homeDir: string;
  loomHome: string;
  /** Defaults to the shared canonicaliser; injectable only so a test can show a weaker one misses an alias. */
  canonicalize?: (p: string) => string;
  /** Test seam: `null` turns the file-identity comparison off. Production never passes it. */
  identityOf?: unknown;
}

export interface PrecheckResult {
  refuse: boolean;
  message: string;
}

/** Pure decision: refuse when an agent-session marker is present AND LOOM_HOME is a protected real home. */
export function checkRealHomeInAgentSession(input: RealHomeCheckInput): PrecheckResult {
  const why = shared.agentSessionOnRealHomeRefusal(input);
  return why === null ? { refuse: false, message: "" } : { refuse: true, message: `[boot] REFUSING to start: ${why}` };
}

/** Runs every early-boot precheck in order. Exits the process non-zero on a refusal. */
export async function runEarlyBootPrechecks(loomHome: string): Promise<void> {
  const real = checkRealHomeInAgentSession({ env: process.env, homeDir: shared.accountHomeDir(), loomHome });
  if (real.refuse) {
    console.error(real.message);
    process.exit(1);
  }
}

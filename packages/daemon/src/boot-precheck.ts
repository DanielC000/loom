import { loadBinLib, loadCanonicalLoomHome, homeLockEndpoint, type HomeLock } from "./home-lock.js";

/**
 * The ONE early-boot precheck seam: everything that must refuse a boot BEFORE any write to LOOM_HOME
 * (crash handlers, ensureDirs, skill seeding, backups, the DB open) lives here, called as the first
 * statement of `main()` in index.ts. Checks run in a fixed order; a new refusal is added to
 * `runEarlyBootPrechecks`, never as a second call site in index.ts. The ONE exception is `recheckHomeAfterLock`
 * (b731a933): it needs the home claim, which is taken after this seam, so it can never move into it.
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

const canonicalLoomHome = await loadCanonicalLoomHome();

/**
 * Re-runs the SAME real-home refusal (one predicate call path, file identity included) right after `acquireHomeLock`
 * succeeds, with the same RAW home and live env as `runEarlyBootPrechecks`. A home whose component was missing at the
 * first check (allowed), or an existing agent-owned component (rmdir + link), can be made a symlink to a real home
 * before the claim; the claim then keys on the real home. It ALSO refuses when the endpoint the claim holds is no longer
 * the one `lockedHome` (the home the claim was taken with) maps to now, which catches a swap reverted before this check.
 * On refusal: release the claim, write nothing, exit 1. Synchronous on purpose: no await between the claim and this
 * check, and it must stay ahead of every boot write, signal handler and the shutdown stub.
 * This is the ONE sanctioned call site besides `runEarlyBootPrechecks`: it needs the claim, so it can never move into it.
 * Residuals (a guard against confused boots, not a sandbox): the claim writes nothing into the home in TS (a macOS
 * tmpdir socket aside); a swapped boot holds the REAL home's endpoint key until this check releases it (a short
 * HomeOwnedError window for the real owner); a swap AFTER this check (during ensureDirs, the backup, `new Db()`) still
 * redirects later path-string opens and opens the REAL loom.db with no lock collision, even while the live daemon is up:
 * pre-existing, NOT closed here (follow-up card 36d9306f).
 * @decision b731a933 — never move this below any boot write or add an await between the claim and it.
 */
export function recheckHomeAfterLock(
  lock: HomeLock,
  loomHomeRaw: string,
  lockedHome: string,
  deps: { env?: NodeJS.ProcessEnv; exit?: (code: number) => never } = {},
): void {
  const real = checkRealHomeInAgentSession({ env: deps.env ?? process.env, homeDir: shared.accountHomeDir(), loomHome: loomHomeRaw });
  let message = real.refuse ? real.message : "";
  if (!real.refuse) {
    const now = homeLockEndpoint(canonicalLoomHome(lockedHome));
    if (now !== lock.endpoint) {
      message = `[boot] REFUSING to start: ${lockedHome} resolves to a different home than the one the home claim was taken on (claimed ${lock.endpoint}, now ${now}); the home was swapped while the daemon was starting.`;
    }
  }
  if (!message) return;
  lock.release();
  console.error(message);
  (deps.exit ?? process.exit)(1);
}

/** Runs every early-boot precheck in order. Exits the process non-zero on a refusal. */
export async function runEarlyBootPrechecks(loomHome: string): Promise<void> {
  const real = checkRealHomeInAgentSession({ env: process.env, homeDir: shared.accountHomeDir(), loomHome });
  if (real.refuse) {
    console.error(real.message);
    process.exit(1);
  }
}

import fs from "node:fs";
import path from "node:path";
import { loadBinLib, loadCanonicalLoomHome, homeLockEndpoint, type HomeLock } from "./home-lock.js";
import { suppressCrashlogWrites } from "./crashlog.js";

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
 * HomeOwnedError window for the real owner); a swap AFTER this check is narrowed by `pinHome` below (36d9306f).
 * @decision b731a933 — never move this below any boot write or add an await between the claim and it.
 */
export function recheckHomeAfterLock(
  lock: HomeLock,
  loomHomeRaw: string,
  lockedHome: string,
  deps: { env?: NodeJS.ProcessEnv; exit?: (code: number) => never } = {},
): void {
  const message = homeRefusal(lock, loomHomeRaw, lockedHome, deps.env ?? process.env);
  if (!message) return;
  lock.release();
  console.error(message);
  (deps.exit ?? process.exit)(1);
}

/** The ONE predicate behind the post-lock re-check and every later boot assertion: "" = fine, else the refusal message. */
function homeRefusal(lock: HomeLock, loomHomeRaw: string, lockedHome: string, env: NodeJS.ProcessEnv): string {
  const real = checkRealHomeInAgentSession({ env, homeDir: shared.accountHomeDir(), loomHome: loomHomeRaw });
  if (real.refuse) return real.message;
  const now = homeLockEndpoint(canonicalLoomHome(lockedHome));
  if (now !== lock.endpoint) {
    return `[boot] REFUSING to start: ${lockedHome} resolves to a different home than the one the home claim was taken on (claimed ${lock.endpoint}, now ${now}); the home was swapped while the daemon was starting.`;
  }
  return "";
}

/**
 * Pins the claimed home's directory identity (`statSync` follows links: dev + ino of what the path resolves to NOW) and returns
 * the assertion every boot write stage calls right before it writes, plus right after the DB / backup source is opened. The
 * assertion is `homeRefusal` (the same predicate as `recheckHomeAfterLock`) AND an identity compare against the pin, so a swap
 * reverted to a NEW directory of the same name is caught too. On refusal it releases the claim, silences the crash log (its exit
 * hook would otherwise write crash.log through the swapped path), prints a `[boot] REFUSING to start:` line naming the stage, and
 * exits 1. It never closes a handle opened through the swapped path: an unqueried handle (both call sites) closes without
 * writing, but closing one that has queried a WAL database checkpoints it and would write the real DB; kept as defence in depth.
 * Taking the pin creates the home directory when it is absent (the first write; microseconds after the b731a933 re-check).
 * Residuals (a guard against confused boots, not a sandbox): each stage's own duration (the skill seed, the backup body, its
 * rotation) is a window; a swap and a swap-back inside one open() call is invisible; the open itself may create a 0-byte
 * loom.db in the swapped-to home when none existed; every path-string open after boot is unguarded.
 * @decision 36d9306f — never copy the predicate, never close a handle opened through a swapped home on refusal.
 */
export function pinHome(
  lock: HomeLock,
  loomHomeRaw: string,
  lockedHome: string,
  deps: { env?: NodeJS.ProcessEnv; exit?: (code: number) => never } = {},
): PinnedHomeAssertion {
  fs.mkdirSync(lockedHome, { recursive: true });
  const pinned = fs.statSync(lockedHome, { bigint: true });
  const refusal = (opened?: OpenedDbHandle): string => {
    let message = homeRefusal(lock, loomHomeRaw, lockedHome, deps.env ?? process.env);
    if (!message) {
      try {
        const now = fs.statSync(lockedHome, { bigint: true });
        if (now.dev !== pinned.dev || now.ino !== pinned.ino) {
          message = `[boot] REFUSING to start: ${lockedHome} is a different directory than the one the home claim was pinned to (dev ${pinned.dev} ino ${pinned.ino}, now dev ${now.dev} ino ${now.ino}); the home was swapped while the daemon was starting.`;
        }
      } catch (err) {
        message = `[boot] REFUSING to start: ${lockedHome} can no longer be inspected (${(err as Error).message}); the home was swapped while the daemon was starting.`;
      }
    }
    if (!message && opened) message = openedFileRefusal(opened, pinned, lockedHome);
    return message;
  };
  const assertHome = (stage: string, opened?: OpenedDbHandle): void => {
    const message = refusal(opened);
    if (!message) return;
    suppressCrashlogWrites();
    lock.release();
    console.error(`${message} (before: ${stage})`);
    (deps.exit ?? process.exit)(1);
  };
  // `refusal` is the NON-exiting form of the same check ("" = still the pinned home): for a path that must skip one write
  // but still finish what it was doing (the shutdown-marker write, 6fbb1736). Same predicate, never a copy.
  return Object.assign(assertHome, { refusal });
}

/** The assertion `pinHome` returns: call it to assert-or-exit, or call `.refusal()` for the same check without exiting. Pass the just-opened DB handle as the second argument to ALSO check which directory the handle's file really lives in. */
export type PinnedHomeAssertion = ((stage: string, opened?: OpenedDbHandle) => void) & { refusal: (opened?: OpenedDbHandle) => string };

/** The slice of a better-sqlite3 handle `openedFileRefusal` reads (kept structural so this file does not import the driver). */
export type OpenedDbHandle = { pragma(source: string): unknown };

/**
 * The OPENED FILE's identity, not the path's (07f2acd2): the path compare in `pinHome` is blind to a home retargeted A -> real -> A
 * inside the open, because by the time it stats, the path points at A again while the handle is on the real home's loom.db.
 * `PRAGMA database_list` returns the filename SQLite stored at open. On POSIX `unixFullPathname` resolves symlinks, so that is the
 * CANONICAL path of the directory the open actually landed in (measured on Linux, 07f2acd2); stat its parent and compare dev/ino with
 * the pin. In-memory/temp databases store an empty name and are skipped.
 * WINDOWS RESIDUAL, deliberately a no-op here: `winFullPathname` does not resolve junctions, so the stored name still runs through
 * the junction and a stat of it follows the CURRENT target; a past retarget is invisible to any JS-only check. Closing it needs the
 * handle's real file identity (native), the Rust port's Windows route, card f7c02809. See docs/decisions/36d9306f-*.md.
 * @decision 36d9306f — a refusal here, like every other, must never close the handle.
 */
function openedFileRefusal(opened: OpenedDbHandle, pinned: fs.BigIntStats, lockedHome: string): string {
  if (process.platform === "win32") return "";
  let stored = "";
  try {
    const rows = opened.pragma("database_list") as Array<{ name?: string; file?: string }>;
    stored = rows.find((r) => r.name === "main")?.file ?? "";
  } catch (err) {
    return `[boot] REFUSING to start: the opened database's file could not be identified (${(err as Error).message}); the home may have been swapped while the daemon was starting.`;
  }
  // Fail closed: both boot opens are file paths, so SQLite always stores a name; an empty one means we cannot say where it opened.
  if (!stored) return "[boot] REFUSING to start: the opened database reports no file name, so its directory cannot be verified against the pinned home.";
  try {
    const dir = fs.statSync(path.dirname(stored), { bigint: true });
    if (dir.dev !== pinned.dev || dir.ino !== pinned.ino) {
      return `[boot] REFUSING to start: the database was opened in a different directory than ${lockedHome} (dev ${dir.dev} ino ${dir.ino}, pinned dev ${pinned.dev} ino ${pinned.ino}); the home was swapped while the daemon was starting. (A loom.db that is itself a symlink to another directory is unsupported: link or relocate the whole LOOM_HOME directory instead.)`;
    }
  } catch (err) {
    return `[boot] REFUSING to start: the opened database's directory can no longer be inspected (${(err as Error).message}); the home was swapped while the daemon was starting.`;
  }
  return "";
}

/** Runs every early-boot precheck in order. Exits the process non-zero on a refusal. */
export async function runEarlyBootPrechecks(loomHome: string): Promise<void> {
  const real = checkRealHomeInAgentSession({ env: process.env, homeDir: shared.accountHomeDir(), loomHome });
  if (real.refuse) {
    console.error(real.message);
    process.exit(1);
  }
}

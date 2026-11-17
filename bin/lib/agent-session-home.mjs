// Shared predicate for the launchers (bin/loom.mjs, scripts/daemon-supervisor.mjs): is this process an
// AGENT session about to start a daemon on the REAL default home? If so the launcher must refuse BEFORE it
// writes anything into that home (it would rotate the real crash.log and open the live output mirror before
// the daemon's own early-boot precheck could refuse). Pure + injectable (`env`, `homeDir`) so a test never
// touches the real ~/.loom. This is the ONE copy of the marker list and the predicate: the daemon's early-boot
// precheck (packages/daemon/src/boot-precheck.ts) loads this module too and re-exports from it.
// @decision dcc09144
import os from "node:os";
import path from "node:path";
import { canonicalLoomHome } from "./canonical-home.mjs";

export const ALLOW_REAL_HOME_IN_SESSION_ENV = "LOOM_ALLOW_REAL_HOME_IN_SESSION";
export const AGENT_SESSION_ENV_MARKERS = ["LOOM_WORKTREE", "LOOM_SCRATCH_DIR", "LOOM_PROJECT_WORK_DIR"];
// The daemon stamps its OWN LOOM_HOME into every agent session's env under this name (paths.ts daemonHomeEnv),
// so an agent-launched daemon is refused on a CUSTOM real home too, not only on <account home>/.loom.
export const DAEMON_HOME_STAMP_ENV = "LOOM_DAEMON_HOME";

/** The OS ACCOUNT's home (passwd/token-derived), so an overridden HOME/USERPROFILE cannot move the protected default. */
export function accountHomeDir() {
  try { return os.userInfo().homedir || os.homedir(); } catch { return os.homedir(); }
}

/**
 * Returns null (proceed) or a refusal message. Human-only opt-in env bypasses it. Refuses when an agent marker
 * is present AND LOOM_HOME canonicalises to <homeDir>/.loom or to the daemon-home stamp. `canonicalize` is
 * injectable only so a test can show a weaker comparison misses a junction/8.3 alias.
 */
export function agentSessionOnRealHomeRefusal(opts = {}) {
  const hit = agentSessionRealHomeHit(opts);
  if (!hit) return null;
  return `this process runs inside a Loom agent session (${hit.marker} is set) and LOOM_HOME resolves to a real Loom home (${hit.home}). ` +
    `Starting a daemon here would touch the live home's records. Set LOOM_HOME to a throwaway directory (and LOOM_PORT to a free port); ` +
    `to deliberately run on the real home set ${ALLOW_REAL_HOME_IN_SESSION_ENV}=1 (human-only).`;
}

/**
 * Sibling of agentSessionOnRealHomeRefusal for the STOP/RESTART management commands (`loom stop|restart|update`,
 * `pnpm daemon:stable:stop`): the SAME predicate, a stop-shaped message. An agent shell stopping the live daemon
 * takes the whole fleet down. null = proceed.
 */
export function agentSessionStopRefusal(opts = {}) {
  const hit = agentSessionRealHomeHit(opts);
  if (!hit) return null;
  return `this process runs inside a Loom agent session (${hit.marker} is set) and LOOM_HOME resolves to a real Loom home (${hit.home}). ` +
    `Stopping or restarting the daemon here would take down every live session on that home. ` +
    `Use the daemon_restart tool (a manager/Platform Lead) to restart it, or point LOOM_HOME at a throwaway daemon you started yourself; ` +
    `to deliberately stop the real daemon set ${ALLOW_REAL_HOME_IN_SESSION_ENV}=1 (human-only).`;
}

function agentSessionRealHomeHit({ env = process.env, homeDir = accountHomeDir(), loomHome, canonicalize = canonicalLoomHome } = {}) {
  if (env[ALLOW_REAL_HOME_IN_SESSION_ENV] === "1") return null;
  const marker = AGENT_SESSION_ENV_MARKERS.find((k) => (env[k] ?? "") !== "");
  if (!marker) return null;
  const home = loomHome ?? env.LOOM_HOME ?? path.join(homeDir, ".loom");
  const protectedHomes = [canonicalize(path.join(homeDir, ".loom"))];
  if (env[DAEMON_HOME_STAMP_ENV]) protectedHomes.push(canonicalize(env[DAEMON_HOME_STAMP_ENV]));
  if (!protectedHomes.includes(canonicalize(home))) return null;
  return { marker, home };
}

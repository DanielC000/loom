// Shared predicate for the launchers (bin/loom.mjs, scripts/daemon-supervisor.mjs): is this process an
// AGENT session about to start a daemon on the REAL default home? If so the launcher must refuse BEFORE it
// writes anything into that home (it would rotate the real crash.log and open the live output mirror before
// the daemon's own early-boot precheck could refuse). Pure + injectable (`env`, `homeDir`) so a test never
// touches the real ~/.loom. This is the ONE copy of the marker list and the predicate: the daemon's early-boot
// precheck (packages/daemon/src/boot-precheck.ts) loads this module too and re-exports from it.
// @decision dcc09144
import fs from "node:fs";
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
  if (hit.ambiguous) return ambiguousRefusal(hit, "Starting a daemon here");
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
  if (hit.ambiguous) return ambiguousRefusal(hit, "Stopping or restarting the daemon here");
  return `this process runs inside a Loom agent session (${hit.marker} is set) and LOOM_HOME resolves to a real Loom home (${hit.home}). ` +
    `Stopping or restarting the daemon here would take down every live session on that home. ` +
    `Use the daemon_restart tool (a manager/Platform Lead) to restart it, or point LOOM_HOME at a throwaway daemon you started yourself; ` +
    `to deliberately stop the real daemon set ${ALLOW_REAL_HOME_IN_SESSION_ENV}=1 (human-only).`;
}

function ambiguousRefusal(hit, doing) {
  const why = hit.ambiguous === "unresolvable"
    ? "LOOM_HOME cannot be resolved physically (a path component is unreadable, not a directory, or a symlink loop)"
    : hit.ambiguous === "tail-dotdot"
      ? "LOOM_HOME has a `..` after a path component that does not exist yet (it could step back through a symlink once created)"
      : "LOOM_HOME resolves differently through a symlink and `..`";
  return `this process runs inside a Loom agent session (${hit.marker} is set) and ${why} (${hit.home}): the daemon derives its paths lexically ` +
    `while the OS resolves them physically, so the home it would touch is ambiguous. ${doing} here is refused; use a plain path with no \`..\` after a symlink ` +
    `(a throwaway LOOM_HOME and a free LOOM_PORT), or set ${ALLOW_REAL_HOME_IN_SESSION_ENV}=1 (human-only).`;
}

/**
 * POSIX-only, agent-session-only: a PHYSICAL reading of `home` — the longest existing prefix of the RAW absolute path
 * resolved by `realpathSync.native` with `..` left for the kernel (so it is resolved AFTER a symlink), the missing tail
 * re-attached lexically on top of the resolved base. That is where a raw-string fs call lands ONLY while the tail is
 * `..`-free and no symlink appears in it later; the check treats a tail `..` as ambiguous too. Returns the path, or `null` when it cannot be resolved (ENOTDIR,
 * EACCES, ELOOP...) — the caller treats that as a REFUSAL, never as "fall back to a string".
 *
 * NOT a second canonicaliser and never an identity: the daemon derives every path with `path.join(LOOM_HOME, …)`, which
 * folds `..` LEXICALLY, so lock key, guard key and DB path all use `canonicalLoomHome`'s lexical form. This exists only
 * so the refusal can notice a LOOM_HOME whose lexical and physical readings disagree (a raw-string fs call would land
 * physically, the derived paths lexically) and fail closed.
 *
 * @decision 4e026f35 — never use this for a lock/guard key or a path: identity stays `canonicalLoomHome`'s lexical form.
 */
export function physicalHomeResolution(home) {
  const walked = walkPhysical(home);
  return walked === null ? null : walked.path;
}

// The existing prefix resolved by the kernel + the unresolved tail. `tailHasDotDot` is the part the kernel never saw:
// a `..` there is folded lexically by us, but a raw fs call (or a symlink created in the tail later) could step back
// into existing territory through a symlink (`<d>/w/newdir/../lnk/../.loom`), so the caller refuses it outright.
function walkPhysical(home) {
  const raw = path.isAbsolute(home) ? home : `${process.cwd()}/${home}`;
  const segs = raw.split("/").filter((s) => s !== "" && s !== ".");
  for (let n = segs.length; n >= 0; n--) {
    let real;
    try {
      real = fs.realpathSync.native(`/${segs.slice(0, n).join("/")}`);
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      return null;
    }
    const tail = segs.slice(n);
    const base = real.split("/").filter(Boolean);
    for (const seg of tail) {
      if (seg !== "..") base.push(seg);
      else base.pop(); // a tail `..` pops a tail segment first, else the resolved base; at the root it stays the root
    }
    return { path: `/${base.join("/")}`, tailHasDotDot: tail.includes("..") };
  }
  return null;
}

/** Why an agent-session LOOM_HOME is ambiguous on POSIX ("unresolvable" / "tail-dotdot" / "mismatch"), or null when lexical == physical. */
function ambiguousHomeReason(home) {
  if (process.platform === "win32") return null;
  const walked = walkPhysical(home);
  if (walked === null) return "unresolvable";
  if (walked.tailHasDotDot) return "tail-dotdot";
  return walked.path === canonicalLoomHome(home) ? null : "mismatch";
}

// A Windows UNC spelling (`\\host\share\...`, `\\?\UNC\...`); `\\.\C:` and `\\?\C:` are LOCAL drive spellings.
function isUncSpelling(p) {
  return process.platform === "win32" && /^\\\\(?:\?\\UNC\\|\.\\UNC\\|\?\\GLOBALROOT\\Device\\Mup\\|(?![?.]\\))/i.test(path.resolve(p));
}

/**
 * FILE identity of `p`: the deepest EXISTING ancestor's `{dev, ino}` plus the not-yet-existing tail segments (so a home
 * that does not exist yet still has an identity). Stat'ing follows links and loopback-UNC aliases, so every spelling of one
 * directory gives the same `ino`. `null` = unresolvable (a stat error other than ENOENT, or nothing resolves).
 * Windows measured: a local path reports `dev` 0n, its `\\localhost\C$\...` alias the SMB share's volume serial, with the SAME `ino`.
 * @decision c8986e40
 */
export function fileIdentity(p) {
  let existing = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      const s = fs.statSync(existing, { bigint: true });
      return { dev: s.dev, ino: s.ino, tail, unc: isUncSpelling(p) };
    } catch (err) {
      if (!err || err.code !== "ENOENT") return null;
      const parent = path.dirname(existing);
      if (parent === existing) return null;
      tail.unshift(process.platform === "win32" ? path.basename(existing).toLowerCase() : path.basename(existing));
      existing = parent;
    }
  }
}

/** Same directory? `ino` + tail always; POSIX also `dev`; Windows `dev` only when both are comparable (equal, or one is 0n, or a UNC spelling is involved). */
function sameIdentity(a, b) {
  if (a.ino !== b.ino || a.tail.length !== b.tail.length || a.tail.some((s, i) => s !== b.tail[i])) return false;
  if (process.platform !== "win32") return a.dev === b.dev;
  return a.dev === b.dev || a.dev === 0n || b.dev === 0n || a.unc || b.unc;
}

// `canonicalize` and `identityOf` are injectable only for tests (`identityOf: null` turns identity off, so a test can show the
// string compare alone misses an alias). Production never passes either.
function agentSessionRealHomeHit({ env = process.env, homeDir = accountHomeDir(), loomHome, canonicalize = canonicalLoomHome, identityOf = fileIdentity } = {}) {
  if (env[ALLOW_REAL_HOME_IN_SESSION_ENV] === "1") return null;
  const marker = AGENT_SESSION_ENV_MARKERS.find((k) => (env[k] ?? "") !== "");
  if (!marker) return null;
  const home = loomHome ?? env.LOOM_HOME ?? path.join(homeDir, ".loom");
  const ambiguous = ambiguousHomeReason(home);
  if (ambiguous) return { marker, home, ambiguous };
  const protectedRaw = [path.join(homeDir, ".loom")];
  if (env[DAEMON_HOME_STAMP_ENV]) protectedRaw.push(env[DAEMON_HOME_STAMP_ENV]);
  if (protectedRaw.map((r) => canonicalize(r)).includes(canonicalize(home))) return { marker, home };
  if (identityOf) {
    const mine = identityOf(home);
    // A UNC spelling that cannot be resolved cannot be vouched for either way: fail closed (UNC only).
    if (mine === null) return isUncSpelling(home) ? { marker, home, ambiguous: "unresolvable" } : null;
    for (const raw of protectedRaw) {
      const theirs = identityOf(raw);
      if (theirs && sameIdentity(mine, theirs)) return { marker, home };
    }
  }
  return null;
}

// Serializes concurrent `loom start --detach` / `daemon-supervisor.mjs --detach` launches against the
// SAME (LOOM_HOME, port) pair, using an OS-released primitive instead of a file-based lock.
//
// @decision 4e026f35 — no reclaim/staleness logic belongs in this file, on any platform; a macOS gap
// stays a documented residual, never a mutex.
import net from "node:net";
import crypto from "node:crypto";
import { resolveLoomHome } from "./canonical-home.mjs";

// The home canonicaliser lives in canonical-home.mjs (shared with the daemon home claim) — @decision 4e026f35

/** sha256(`<canonical home>::<port>`) first 20 hex — the key for ANY canonical-home string (the real one or the legacy probe's). */
export function guardKeyForCanonicalHome(canonicalHome, port) {
  return crypto.createHash("sha256").update(`${canonicalHome}::${port}`).digest("hex").slice(0, 20);
}

// Returns the OS target string to `.listen()` on, or null when this platform has no OS-released primitive
// available (see the darwin/other branch in the module header) — null means "guard nothing, always succeed".
function guardTargetFor(platform, key) {
  if (platform === "win32") return `\\\\.\\pipe\\loom-start-${key}`;
  if (platform === "linux") return `\0loom-start-${key}`;
  return null;
}

const noopRelease = () => {};

/**
 * Acquire the OS-released start guard for (loomHome, port). See the module header for the mechanism and
 * its platform coverage.
 * @param {{ loomHome: string, port: number }} opts
 * @returns {Promise<{ acquired: boolean, release: () => void, code?: string, degraded?: boolean }>}
 *   - `acquired: true, release` — caller holds the guard; MUST call `release()` exactly once when done
 *     (idempotent — a second call is a harmless no-op). Even if `release()` is never reached (a crash),
 *     the OS reclaims the underlying handle the instant this process dies — see module header.
 *   - `acquired: false, code: "EADDRINUSE"` — another launcher already holds the guard for this EXACT
 *     (loomHome, port) pair, right now. Refuse: do not spawn.
 *   - `acquired: false, code: "ELOOPBACKUNC", message` — LOOM_HOME is a loopback UNC spelling that cannot be
 *     mapped to a local drive path (canonical-home.mjs); a launcher prints `message` and exits non-zero.
 *   - `acquired: true, release, degraded: true, code` — a genuinely unexpected `.listen()` error that is
 *     NOT `EADDRINUSE` (e.g. an exotic sandbox/permission restriction). Fails OPEN rather than refusing:
 *     this guard is a safety net on top of behavior that already works without it (the daemon's own port
 *     bind already prevents two daemons from ever serving — card 4e026f35), so an obscure environmental
 *     quirk must never be able to brick an otherwise-legitimate single `loom start`. A caller may choose
 *     to log `code` for diagnostics; it must not treat this case as a refusal.
 */
export async function acquireStartGuard({ loomHome, port }) {
  // @decision 4d5e600a — a loopback UNC home that cannot be mapped to a local drive path gets no guard of its own.
  // The home is resolved ONCE: key, legacy probe and refusal all come from this one result.
  const home = resolveLoomHome(loomHome);
  if (home.refusal !== null) return { acquired: false, code: "ELOOPBACKUNC", message: home.refusal };
  const target = guardTargetFor(process.platform, guardKeyForCanonicalHome(home.canonical, port));
  if (target === null) return { acquired: true, release: noopRelease };
  // TRANSITIONAL, probe-only (delete with `legacy` in canonical-home.mjs): a pre-remap launcher on a UNC spelling holds the
  // legacy key. Connecting succeeds iff a live launcher holds it; this never binds the legacy target.
  if (home.legacy !== null) {
    const legacyTarget = guardTargetFor(process.platform, guardKeyForCanonicalHome(home.legacy, port));
    if (legacyTarget !== null && await legacyGuardHeld(legacyTarget)) return { acquired: false, code: "EADDRINUSE" };
  }

  return bindGuard(target);
}

// @decision 35625b35 — connect and destroy only; never write to the socket (a pipe squatter can impersonate a client that has written).
export function legacyGuardHeld(target) {
  return new Promise((resolve) => {
    const sock = net.connect(target);
    sock.once("connect", () => { sock.destroy(); resolve(true); });
    sock.once("error", () => resolve(false));
  });
}

function bindGuard(target) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    let settled = false;
    srv.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (err && err.code === "EADDRINUSE") { resolve({ acquired: false, code: "EADDRINUSE" }); return; }
      resolve({ acquired: true, release: noopRelease, code: err?.code, degraded: true });
    });
    srv.listen(target, () => {
      if (settled) return;
      settled = true;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try { srv.close(); } catch { /* best-effort — the OS reclaims it on process exit regardless */ }
      };
      resolve({ acquired: true, release });
    });
  });
}

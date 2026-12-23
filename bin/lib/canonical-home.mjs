// The ONE canonicaliser for a LOOM_HOME path, shared by the launcher start guard (bin/lib/start-guard.mjs)
// and the daemon's single-owner home claim (packages/daemon/src/home-lock.ts). Both derive an OS-released
// guard key from the home, so they must agree on what "the same home" means; a second copy would drift.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

// LOOM_HOME may be spelled differently (a symlink, a relative path, differing case on win32, or — on
// win32 — an 8.3 short name like `LONGNA~1` alongside its long form) across two near-simultaneous
// invocations that are nonetheless targeting the SAME real directory — canonicalize so both resolve to
// the identical guard target. Handles a not-yet-existing home under a symlinked ancestor too — see the
// decision record's "Guard key derivation under a symlinked ancestor" section. Uses `realpathSync.native`
// rather than the plain `realpathSync`: the plain JS-land implementation does NOT expand an 8.3 short
// name (measured: it returns `LONGDI~1` byte-for-byte unchanged), so a short-named and long-named spelling
// of the SAME home would otherwise hash to two different guard keys; the native binding resolves both to
// the identical canonical long path (card d1c87a06).
// @decision 4e026f35
export function foldLoomHome(loomHome) {
  const resolved = path.resolve(loomHome);
  let existing = resolved;
  const remaining = [];
  for (;;) {
    let real;
    try {
      real = fs.realpathSync.native(existing);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        const parent = path.dirname(existing);
        if (parent === existing) break; // reached the filesystem root and even IT doesn't resolve — give up
        remaining.unshift(path.basename(existing));
        existing = parent;
        continue;
      }
      break; // some other error (permission, etc.) — fall back to the plain resolved path below
    }
    const full = remaining.length > 0 ? path.join(real, ...remaining) : real;
    return process.platform === "win32" ? full.toLowerCase() : full;
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// Windows loopback UNC aliases (`\\localhost\C$\…`, `\\127.0.0.1\C$\…`, `\\<this-computer>\C$\…`, `\\<one of this
// machine's own interface addresses>\C$\…`, `\\?\UNC\…`, `\\.\UNC\…`, any spelling of an ipv6-literal ::1) name the SAME
// directory as `c:\…` but realpath.native keeps the UNC form, so the fold alone gives such a spelling its OWN lock/guard
// key. `resolveLoomHome` therefore maps a loopback admin-share UNC spelling to its local drive form — ONLY after confirming
// both name one directory (same ino + same not-yet-existing tail; `dev` is deliberately ignored, a UNC alias reports the
// share's volume serial). It is a CANONICALISER, never an identity key: file identity is a verification here, not the key
// (c8986e40 — measured: a local path reports dev 0n, so an ino-only key could collide across volumes). A local-form home
// is returned byte-identical to before, so every existing pipe/guard name is unchanged.
// @decision 4d5e600a

/**
 * Resolve `loomHome` ONCE and derive everything a caller needs from that single result, so the canonical key, the legacy
 * key and the refusal can never disagree (a transient share error between two walks must not bind the legacy key):
 *   canonical — the key input. Local form, re-folded through foldLoomHome, when a loopback UNC spelling was verified.
 *   legacy    — TRANSITIONAL, probe-only, never bound: the pre-remap UNC string a build WITHOUT the remap would key on;
 *               non-null ONLY when `canonical` was remapped. Delete it, and its probe call sites (home-lock.ts,
 *               start-guard.mjs), once no pre-4d5e600a build can still run against a UNC-spelled home.
 *   refusal   — fail-closed message for a loopback UNC that cannot be mapped to a local drive or whose mapping did not
 *               verify; null for everything else (local paths, REMOTE UNC hosts, non-win32).
 * `seam` is for tests only: `{ identityOf(path), interfaces }` replace the real stat walk / os.networkInterfaces().
 */
export function resolveLoomHome(loomHome, seam = {}) {
  const fold = foldLoomHome(loomHome);
  const plain = { fold, canonical: fold, legacy: null, refusal: null };
  if (process.platform !== "win32") return plain;
  const m = UNC_RE.exec(fold);
  if (!m || !isLoopbackHost(m[1], seam.interfaces)) return plain;
  const admin = /^([a-z])\$$/i.exec(m[2]);
  if (admin) {
    const candidate = `${admin[1].toLowerCase()}:${m[3] || "\\"}`;
    const identityOf = seam.identityOf ?? fileIdentity;
    const a = identityOf(fold);
    const b = identityOf(candidate);
    if (a && b && a.ino === b.ino && a.tail.length === b.tail.length && a.tail.every((s, i) => s === b.tail[i])) {
      return { fold, canonical: foldLoomHome(candidate), legacy: fold, refusal: null };
    }
  }
  return {
    fold, canonical: fold, legacy: null,
    refusal: `LOOM_HOME ${loomHome} is a loopback network-share spelling (${fold}) that cannot be mapped to a local drive path, so it could ` +
      `be started a second time under another spelling. Use the local path instead (e.g. C:\\Users\\<you>\\.loom).`,
  };
}

export function canonicalLoomHome(loomHome) {
  return resolveLoomHome(loomHome).canonical;
}

/** @see resolveLoomHome — `legacy`. */
export function legacyCanonicalLoomHome(loomHome) {
  return resolveLoomHome(loomHome).legacy;
}

/** @see resolveLoomHome — `refusal`. */
export function loopbackUncRefusal(loomHome) {
  return resolveLoomHome(loomHome).refusal;
}

// --- Windows loopback UNC → local drive ---------------------------------------------------------------------
const UNC_RE = /^\\\\(?:[?.]\\UNC\\|(?![?.]\\))([^\\]+)\\([^\\]+)(\\.*)?$/i;

// A canonical string for an IP-literal host (an `ipv6-literal.net` name, a bracketed or bare IPv6, a dotted IPv4), or null.
// An ipv6-literal name maps `-`→`:` and `s`→`%<zone>` (the zone is dropped: it never changes which machine it is), and the
// address is compressed by the URL parser, so `0--1`, `0000--1` and `0-0-0-0-0-0-0-1` all read `[::1]`.
function ipLiteral(host) {
  let h = host.toLowerCase();
  if (h.endsWith(".ipv6-literal.net")) {
    h = h.slice(0, -".ipv6-literal.net".length).split("s")[0].replaceAll("-", ":");
  } else if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1);
  }
  h = h.split("%")[0];
  if (net.isIPv4(h)) return h;
  if (!net.isIPv6(h)) return null;
  try { return new URL(`http://[${h}]`).hostname; } catch { return null; }
}

/** Is `host` this machine? Exported for the hermetic host-classification test; `interfaces` is that test's seam. */
export function isLoopbackHost(host, interfaces = os.networkInterfaces()) {
  const h = host.toLowerCase();
  if (h === "localhost") return true;
  const ip = ipLiteral(h);
  if (ip !== null) {
    if (ip === "[::1]" || /^127\./.test(ip)) return true;
    // This machine's OWN interface addresses (LAN, vEthernet, link-local) name it just as `localhost` does; the identity
    // verify in resolveLoomHome still gates every remap. Read at call time: addresses change.
    for (const list of Object.values(interfaces ?? {})) {
      for (const entry of list ?? []) {
        if (entry && typeof entry.address === "string" && ipLiteral(entry.address) === ip) return true;
      }
    }
    return false;
  }
  const names = [os.hostname(), process.env.COMPUTERNAME].filter(Boolean);
  // A domain-joined machine is also reachable by its DNS name `<host>.<USERDNSDOMAIN>` (exact match only; see the decision record's residuals).
  const domain = process.env.USERDNSDOMAIN;
  if (domain) for (const n of [...names]) names.push(`${n}.${domain}`);
  return names.map((n) => n.toLowerCase()).includes(h);
}

// A Windows UNC spelling (`\\host\share\...`, `\\?\UNC\...`); `\\.\C:` and `\\?\C:` are LOCAL drive spellings.
export function isUncSpelling(p) {
  return process.platform === "win32" && /^\\\\(?:\?\\UNC\\|\.\\UNC\\|\?\\GLOBALROOT\\Device\\Mup\\|(?![?.]\\))/i.test(path.resolve(p));
}

/** Same directory or file, for two {@link fileIdentity} answers: `ino` + tail always; POSIX also `dev`; Windows `dev` only
 *  when both are comparable (equal, or one is 0n, or a UNC spelling is involved). For refusing, never a lock key.
 *  The ONE predicate: the agent-session refusal and the daemon's git-dir ownership check (git/toplevel.ts) use it.
 * @decision c8986e40
 */
export function sameIdentity(a, b) {
  if (a.ino !== b.ino || a.tail.length !== b.tail.length || a.tail.some((s, i) => s !== b.tail[i])) return false;
  if (process.platform !== "win32") return a.dev === b.dev;
  return a.dev === b.dev || a.dev === 0n || b.dev === 0n || a.unc || b.unc;
}

/**
 * FILE identity of `p`: the deepest EXISTING ancestor's `{dev, ino}` plus the not-yet-existing tail segments (so a home
 * that does not exist yet still has an identity). Stat'ing follows links and loopback-UNC aliases, so every spelling of one
 * directory gives the same `ino`. `null` = unresolvable (a stat error other than ENOENT, or nothing resolves).
 * Windows measured: a local path reports `dev` 0n, its `\\localhost\C$\...` alias the SMB share's volume serial, with the SAME `ino`.
 * The ONE walk: resolveLoomHome's remap verify and the agent-session real-home refusal (agent-session-home.mjs) both use it.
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

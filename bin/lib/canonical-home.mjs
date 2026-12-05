// The ONE canonicaliser for a LOOM_HOME path, shared by the launcher start guard (bin/lib/start-guard.mjs)
// and the daemon's single-owner home claim (packages/daemon/src/home-lock.ts). Both derive an OS-released
// guard key from the home, so they must agree on what "the same home" means; a second copy would drift.
import fs from "node:fs";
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
export function canonicalLoomHome(loomHome) {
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

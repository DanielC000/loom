import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/** The line `loom start --detach` prints, exit 0, when another launcher holds the start guard for the same home and port. */
export const GUARD_REFUSAL = "loom: a start for this LOOM_HOME/port is already in progress.";

/** True where the guard is an OS-released primitive: a Windows named pipe or a Linux abstract socket. */
export const guardSupported = () => process.platform === "win32" || process.platform === "linux";

/**
 * The home as the guard keys it: the real path of its deepest existing ancestor with the missing tail re-appended, lower-cased on Windows; any other error
 * than a missing path falls back to the plain resolved path, as the product does.
 */
export function canonicalHome(home) {
  const resolved = path.resolve(home);
  const lower = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const tail = [];
  let existing = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync.native(existing);
      return lower(tail.length > 0 ? path.join(real, ...tail) : real);
    } catch (e) {
      const parent = path.dirname(existing);
      if (e?.code !== "ENOENT" || parent === existing) return lower(resolved);
      tail.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/**
 * The pipe or abstract-socket name the start guard of (home, port) is held on. The name and the key format are pinned on purpose, as a launcher interop contract:
 * a TS launcher and a Rust launcher on one host must exclude each other for the same home and port, so both must hold the same name.
 */
export function guardTarget(home, port) {
  const key = crypto.createHash("sha256").update(`${canonicalHome(home)}::${port}`).digest("hex").slice(0, 20);
  return process.platform === "win32" ? `\\\\.\\pipe\\loom-start-${key}` : `\0loom-start-${key}`;
}

/** Holds the guard of (home, port) the way a launcher does; resolves with a function that releases it. */
export function holdGuard(home, port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(guardTarget(home, port), () => resolve(() => new Promise((r) => srv.close(() => r()))));
  });
}

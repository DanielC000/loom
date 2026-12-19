import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LOOPBACK_SECRET_PATH } from "../paths.js";
import { isTransientFsError, sleepSync, transientFsRetryLimit } from "../write-json-atomic.js";

/** TEST SEAM (same shape as write-json-atomic's): swap the rename so a test can inject transient errors. */
let renameSyncImpl: typeof fs.renameSync = fs.renameSync;
export function __setRenameSyncForTest(fn?: typeof fs.renameSync): void {
  renameSyncImpl = fn ?? fs.renameSync;
}

/**
 * @decision 9ccedbee — never hash this at rest (must stay plaintext-recoverable); the daemon's one call
 * site reads it ONCE at boot, so an on-disk rotation only takes effect on the next boot/restart, not live.
 */
export function getOrCreateLoopbackSecret(secretPath: string = LOOPBACK_SECRET_PATH): string {
  const read = readSecretIfPresent(secretPath);
  if (read.kind === "valid") return read.secret; // untouched: no write, no chmod, byte-identical
  // @decision 1c50ea7d — regenerate a link/malformed key (never refuse: a boot DoS), only via atomic temp+rename.
  if (read.kind !== "absent") {
    // Content-free on purpose: path + reason class only, never the key's bytes.
    console.warn(`[gateway] loopback secret at ${secretPath} is unusable (${read.kind}) — regenerating it.`);
  }
  const secret = randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(secretPath), { recursive: true });
  writeSecretAtomically(secretPath, secret);
  return secret;
}

/** Exactly what the generator writes. */
const SECRET_SHAPE = /^[0-9a-f]{64}$/;
/** Bounded read: a real key is 64 bytes (+ optional trailing whitespace); anything bigger is not one. */
const MAX_SECRET_FILE_BYTES = 256;

type SecretRead =
  | { kind: "valid"; secret: string }
  | { kind: "absent" }
  | { kind: "link" | "not-regular" | "malformed" | "unreadable" };

/** Read the secret via lstat: a link or a non-regular file counts as "no usable key", as does anything
 *  that is not exactly 64 lowercase hex (after trimming trailing whitespace). Never follows a link. */
function readSecretIfPresent(secretPath: string): SecretRead {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(secretPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable" };
  }
  if (st.isSymbolicLink()) return { kind: "link" };
  if (!st.isFile()) return { kind: "not-regular" };
  if (st.size > MAX_SECRET_FILE_BYTES) return { kind: "malformed" };
  let fd: number | undefined;
  try {
    // O_NOFOLLOW is 0 on win32 (undefined constant there): the lstat above is the win32 link check.
    // @decision 4c033db7 — O_NONBLOCK (POSIX only; undefined on win32): a FIFO swapped in after the lstat would otherwise block
    // this open forever (no writer) and hang boot. It has no effect on a regular file, so the read below
    // is unchanged; the fstat isFile check then classifies the FIFO as not-regular -> regenerate.
    fd = fs.openSync(secretPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { kind: "not-regular" };
    // On win32, lstat and fstat bigint give an equal ino but a DIFFERENT dev, so this identity check is
    // skipped there ON PURPOSE. Do not "fix" it: it would flag every valid key as a swapped link.
    if (process.platform !== "win32" && (fst.ino !== st.ino || fst.dev !== st.dev)) return { kind: "link" }; // swapped between lstat and open
    const buf = Buffer.alloc(MAX_SECRET_FILE_BYTES + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > MAX_SECRET_FILE_BYTES) return { kind: "malformed" };
    const raw = buf.toString("utf8", 0, n).trimEnd();
    return SECRET_SHAPE.test(raw) ? { kind: "valid", secret: raw } : { kind: "malformed" };
  } catch {
    return { kind: "unreadable" };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* nothing to do */
      }
    }
  }
}

/** Create-exclusive temp beside the key (same volume, so the rename is atomic) + fsync + rename over it.
 *  rename replaces a link at the target, never follows it. No hard-link no-clobber step: the home lock
 *  excludes a second writer. A junction/dir-symlink at the target (win32 rename refuses to replace one) is
 *  handled by unlinking the LINK ONLY (lstat-confirmed, never recursive) and retrying once. A transient
 *  win32 EPERM/EACCES/EBUSY is retried with the shared bounded backoff. A real
 *  directory or other non-link object makes the rename fail and that error propagates: the one deliberate
 *  refusal (it needs home write access to plant and a human to look at). */
function writeSecretAtomically(secretPath: string, secret: string): void {
  const tmp = `${secretPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeSync(fd, secret);
    try {
      fs.fchmodSync(fd, 0o600); // tighten even if a umask widened the create (best-effort on win32)
    } catch {
      /* win32 chmod is best-effort */
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        renameSyncImpl(tmp, secretPath);
        break;
      } catch (err) {
        // A link at the target comes FIRST (a junction makes win32 rename throw EPERM, which would
        // otherwise look transient): unlink the LINK only, then one more rename.
        let isLink = false;
        try {
          isLink = fs.lstatSync(secretPath).isSymbolicLink();
        } catch {
          /* gone or unreadable: not a link we can remove */
        }
        if (isLink) {
          fs.unlinkSync(secretPath);
          renameSyncImpl(tmp, secretPath);
          break;
        }
        // win32 can transiently throw EPERM/EACCES/EBUSY while an AV/indexer holds the target: back off
        // and retry within the shared bound. A real directory also gives EPERM, so it loops ~1 s, then throws.
        if (attempt >= transientFsRetryLimit() || !isTransientFsError((err as NodeJS.ErrnoException).code ?? "")) throw err;
        sleepSync(Math.min(50, 2 ** attempt));
      }
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* nothing to do */
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* temp may not exist */
    }
    throw err;
  }
  if (process.platform !== "win32") {
    try {
      const dfd = fs.openSync(path.dirname(secretPath), fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(dfd);
      } finally {
        fs.closeSync(dfd);
      }
    } catch {
      /* directory fsync is best-effort */
    }
  }
}

/** Constant-time verify of a presented bearer secret against the real one — timing-safe and
 *  length-guarded (an empty/undefined presented value never compare-passes, even against a corrupt
 *  same-length-by-accident actual value, since `readSecretIfPresent` already rejects empty). */
export function verifyLoopbackSecret(presented: string | undefined, actual: string): boolean {
  if (typeof presented !== "string" || presented.length === 0) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

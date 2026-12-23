/**
 * Bounded, non-following, regular-file-only reads (and one exclusive-create write) for files an AGENT can
 * write — a worker's own worktree, or a file in a shared git dir.
 *
 * WHY THIS EXISTS (card 9a6776fb): `fs.readFileSync(p)` on an agent-writable path has three failure modes,
 * and the first is fatal for the whole daemon:
 *  - A FIFO planted at `p` BLOCKS a synchronous open/read forever. On the event loop that freezes every
 *    project. A sync read cannot be given a deadline, so the only defence is to never issue one: classify
 *    the target as a regular file BEFORE any read.
 *  - A huge (or sparse, multi-GB) file is read whole into memory.
 *  - A symlink/junction is silently followed to wherever the agent pointed it.
 *
 * THE RECIPE (the same one `gateway/loopback-secret.ts` proved, see decision 4c033db7):
 *  1. `lstat`: refuse a link, anything that is not a regular file, and a too-large size.
 *  2. `open` with `O_NOFOLLOW | O_NONBLOCK` (each `0` where the platform has no such flag — win32). A
 *     read-only open of a FIFO with `O_NONBLOCK` returns at once instead of waiting for a writer, so a FIFO
 *     swapped in AFTER the lstat still cannot block the open.
 *  3. `fstat` the SAME fd: it must be a regular file and (POSIX only) the same dev/ino as the lstat. A FIFO
 *     is refused here, before a single read is issued.
 *  4. Read in chunks from that fd and stop as soon as more than `maxBytes` has arrived, so a file that
 *     grows (or lies about its size) is still bounded.
 *
 * WINDOWS RESIDUAL (declared, same as `loopback-secret.ts`): win32 has no `O_NOFOLLOW`, so a link swapped
 * in between the lstat and the open is followed. The fstat regular-file check is believed to refuse a
 * non-regular target there too (a privileged symlink can point at a named pipe; that refusal is UNVERIFIED
 * on win32 — no test here exercises it). The dev/ino identity check is skipped on purpose (lstat and fstat
 * report a different `dev` for the same file), so it cannot flag a swap.
 *
 * Callers choose the failure POLICY for each refusal; this module only classifies. Named for general use:
 * any future reader of an agent-writable file (e.g. a worktree pointer file) should use it too.
 *
 * @decision 9a6776fb
 */
import fs from "node:fs";
import fsp from "node:fs/promises";

/** `O_NOFOLLOW` where the platform has it, else 0 (win32: the constant is absent). */
export const O_NOFOLLOW_IF_POSIX: number = fs.constants.O_NOFOLLOW ?? 0;
/** `O_NONBLOCK` where the platform has it, else 0 (win32: the constant is absent). */
export const O_NONBLOCK_IF_POSIX: number = fs.constants.O_NONBLOCK ?? 0;

/** Why a path was refused. `absent` is the normal "no such file" case; the rest are refusals. */
export type RegularFileRefusal = "absent" | "link" | "not-regular" | "oversize" | "hardlink" | "swapped" | "unreadable";

export interface OpenRegularOptions {
  /** A file larger than this (by lstat or fstat) is refused as `oversize`. */
  maxBytes: number;
  /** Access mode flags, default `O_RDONLY`. Add `O_APPEND` etc. here. */
  access?: number;
  /** Create the file when absent (`O_CREAT`). Only meaningful with a writable `access`. */
  create?: boolean;
  /** Mode for a created file. */
  mode?: number;
  /** Refuse a file with more than one hard link (`nlink > 1`). */
  refuseHardLinks?: boolean;
  /** Follow a symlink to a regular file (read-only callers whose existing behaviour follows links). The
   *  target is still vetted by fstat on the opened fd, so a link to a FIFO is refused as `not-regular`
   *  without blocking. Default false: a link is refused. */
  followLinks?: boolean;
}

export type OpenRegularResult =
  | { ok: true; fd: number; st: fs.Stats }
  | { ok: false; reason: RegularFileRefusal; error?: NodeJS.ErrnoException };

function classifyStat(st: fs.Stats, opts: OpenRegularOptions): RegularFileRefusal | null {
  if (st.isSymbolicLink()) return "link";
  if (!st.isFile()) return "not-regular";
  if (st.size > opts.maxBytes) return "oversize";
  if (opts.refuseHardLinks && st.nlink > 1) return "hardlink";
  return null;
}

/**
 * Open `p` for the access in `opts` ONLY if it is a regular file within the size bound, never blocking and
 * never following a link (see the module doc for the exact sequence). On success the caller owns the fd and
 * MUST close it. Never throws.
 */
export function openRegularNoBlockSync(p: string, opts: OpenRegularOptions): OpenRegularResult {
  let pre: fs.Stats | null = null;
  try {
    pre = opts.followLinks ? fs.statSync(p) : fs.lstatSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      if (!opts.create) return { ok: false, reason: "absent" };
    } else {
      return { ok: false, reason: "unreadable", error: err as NodeJS.ErrnoException };
    }
  }
  if (pre) {
    const refusal = classifyStat(pre, opts);
    if (refusal) return { ok: false, reason: refusal };
  }
  const flags = (opts.access ?? fs.constants.O_RDONLY) | (opts.create ? fs.constants.O_CREAT : 0) | (opts.followLinks ? 0 : O_NOFOLLOW_IF_POSIX) | O_NONBLOCK_IF_POSIX;
  let fd: number;
  try {
    fd = fs.openSync(p, flags, opts.mode);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "absent" };
    if (code === "ELOOP") return { ok: false, reason: "link" };
    if (code === "EISDIR") return { ok: false, reason: "not-regular" };
    return { ok: false, reason: "unreadable", error: err as NodeJS.ErrnoException };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) { fs.closeSync(fd); return { ok: false, reason: "not-regular" }; }
    // dev/ino identity is skipped on win32 ON PURPOSE (see the module doc); do not "fix" it.
    if (pre && process.platform !== "win32" && (st.ino !== pre.ino || st.dev !== pre.dev)) { fs.closeSync(fd); return { ok: false, reason: "swapped" }; }
    if (st.size > opts.maxBytes) { fs.closeSync(fd); return { ok: false, reason: "oversize" }; }
    if (opts.refuseHardLinks && st.nlink > 1) { fs.closeSync(fd); return { ok: false, reason: "hardlink" }; }
    return { ok: true, fd, st };
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* nothing to do */ }
    return { ok: false, reason: "unreadable", error: err as NodeJS.ErrnoException };
  }
}

const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Read up to `maxBytes` from `fd` starting at `position` (positional, so it is independent of — and does not
 * move — the fd's own offset). Returns `null` when MORE than `maxBytes` is available (never a truncated
 * buffer), so a file that grew after the size check is still refused rather than half-read. The fd must
 * already have been vetted by {@link openRegularNoBlockSync}. May throw on an I/O error.
 */
export function readFdBoundedSync(fd: number, maxBytes: number, position = 0): Buffer | null {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total));
    const n = fs.readSync(fd, chunk, 0, chunk.length, position + total);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) return null;
    chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
  }
  return Buffer.concat(chunks, total);
}

export type BoundedReadResult =
  | { ok: true; bytes: Buffer; readonly text: string }
  | { ok: false; reason: RegularFileRefusal; error?: NodeJS.ErrnoException };

function okResult(bytes: Buffer): BoundedReadResult {
  return { ok: true, bytes, get text() { return bytes.toString("utf8"); } };
}

/**
 * Read a whole regular file of at most `maxBytes`, synchronously and without ever blocking or following a
 * link. `reason:"absent"` is the ordinary "no such file"; every other `reason` is a refusal the caller maps
 * to its own policy. Never throws. `followLinks` is for a file only a HUMAN writes — never an agent-writable path.
 */
export function readBoundedRegularFileSync(p: string, maxBytes: number, opts?: { followLinks?: boolean }): BoundedReadResult {
  const opened = openRegularNoBlockSync(p, { maxBytes, followLinks: opts?.followLinks });
  if (!opened.ok) return opened;
  try {
    const bytes = readFdBoundedSync(opened.fd, maxBytes);
    if (bytes === null) return { ok: false, reason: "oversize" };
    return okResult(bytes);
  } catch (err) {
    return { ok: false, reason: "unreadable", error: err as NodeJS.ErrnoException };
  } finally {
    try { fs.closeSync(opened.fd); } catch { /* nothing to do */ }
  }
}

/** Async twin of {@link readBoundedRegularFileSync} (same classification, same recipe over `fs.promises`). */
export async function readBoundedRegularFile(p: string, maxBytes: number): Promise<BoundedReadResult> {
  let pre: fs.Stats;
  try {
    pre = await fsp.lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, reason: "absent" };
    return { ok: false, reason: "unreadable", error: err as NodeJS.ErrnoException };
  }
  const refusal = classifyStat(pre, { maxBytes });
  if (refusal) return { ok: false, reason: refusal };
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(p, fs.constants.O_RDONLY | O_NOFOLLOW_IF_POSIX | O_NONBLOCK_IF_POSIX);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "absent" };
    if (code === "ELOOP") return { ok: false, reason: "link" };
    if (code === "EISDIR") return { ok: false, reason: "not-regular" };
    return { ok: false, reason: "unreadable", error: err as NodeJS.ErrnoException };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { ok: false, reason: "not-regular" };
    if (process.platform !== "win32" && (st.ino !== pre.ino || st.dev !== pre.dev)) return { ok: false, reason: "swapped" };
    if (st.size > maxBytes) return { ok: false, reason: "oversize" };
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return { ok: false, reason: "oversize" };
      chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    return okResult(Buffer.concat(chunks, total));
  } catch (err) {
    return { ok: false, reason: "unreadable", error: err as NodeJS.ErrnoException };
  } finally {
    try { await handle.close(); } catch { /* nothing to do */ }
  }
}

/**
 * Write `data` to a path Loom owns by NAME but an agent could pre-plant (a fixed-name temp file in a
 * worktree). Any stale non-directory entry at the path — a regular file, a symlink, a FIFO — is unlinked
 * first (the LINK/FIFO itself, never its target; a directory is left and the create below fails), then the
 * file is created with `O_CREAT | O_EXCL` (flag `"wx"`), which never opens an existing entry at all, so a FIFO
 * (or a link) planted in the gap between the unlink and the create fails with `EEXIST` instead of blocking
 * a plain `writeFileSync`. Throws on any failure; the caller's own retry/cleanup applies.
 *
 * `exactMode` (optional, card 2da42e7f): apply this exact permission set (not subject to the umask) with
 * `fchmod` on the CREATED fd — never a by-path `chmod`, which would follow a link swapped in after the create.
 * Best-effort (a filesystem that cannot chmod keeps the create mode). Omitted: byte-identical to before.
 */
export function writeNewFileExclusiveSync(p: string, data: string | Buffer, mode = 0o666, exactMode?: number): void {
  try {
    const st = fs.lstatSync(p);
    if (!st.isDirectory()) fs.unlinkSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  // flag "wx" = O_WRONLY | O_CREAT | O_EXCL: it never opens an existing entry (a FIFO or link included).
  if (exactMode === undefined) { fs.writeFileSync(p, data, { flag: "wx", mode }); return; }
  const fd = fs.openSync(p, "wx", mode);
  try {
    try { fs.fchmodSync(fd, exactMode); } catch { /* best effort — e.g. unsupported on this fs */ }
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Copy the directory tree `src` (a trusted, Loom-owned source) into a destination Loom is creating INSIDE a
 * worker-writable directory, creating every entry EXCLUSIVELY. `fs.cpSync` is not safe there: on Node 22 it
 * ends in `copyFileSync`, which opens the destination `O_WRONLY | O_CREAT` following links and without
 * `O_NONBLOCK`, so a FIFO (or a link) planted at a destination path between cpSync's own check and the copy
 * blocks the event loop forever or is written through. Here the root is made with a non-recursive `mkdir`
 * (refuses any existing entry), each subdirectory likewise, and each file with `COPYFILE_EXCL` (`O_EXCL`:
 * never opens an existing entry). A planted entry makes the call THROW (`EEXIST`), never block. Symlinks in
 * the source are recreated as symlinks with the target copied VERBATIM; other entry kinds are skipped.
 * (`cpSync` instead rewrites a relative link target to an absolute path into the SOURCE, so a relative link
 * here resolves inside the destination, not back into the store. No shipped skill carries a symlink.)
 */
export function copyTreeExclusiveSync(src: string, dest: string): void {
  fs.mkdirSync(dest); // NOT recursive: an existing entry (dir, file, FIFO, link) is a refusal
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = `${src}/${e.name}`;
    const d = `${dest}/${e.name}`;
    if (e.isDirectory()) copyTreeExclusiveSync(s, d);
    else if (e.isSymbolicLink()) {
      let isDir = false;
      try { isDir = fs.statSync(s).isDirectory(); } catch { /* dangling: a file-type link */ }
      fs.symlinkSync(fs.readlinkSync(s), d, isDir ? "junction" : "file");
    } else if (e.isFile()) fs.copyFileSync(s, d, fs.constants.COPYFILE_EXCL);
  }
}

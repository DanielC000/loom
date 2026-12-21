/**
 * The ONE way mail code opens a file: lstat first (a regular, non-link file only), then open read-only with
 * O_NONBLOCK and O_NOFOLLOW where the platform has them, then fstat the HANDLE and require that it is the same file
 * the lstat saw (dev + ino) and that it has exactly ONE hard link.
 *
 * - A locally planted FIFO (or device) at a path we expect to be a file would otherwise block `open` forever on a
 *   libuv threadpool thread, and every leaked thread is one fewer for the whole daemon. With O_NONBLOCK a FIFO opens
 *   immediately and is then refused by the fstat.
 * - A HARDLINK is a regular file that lstat and realpath cannot tell from the real thing: a `cur/<name>` that is a
 *   second link to a file outside the account passes both. Thunderbird's own stores are single-link files, so
 *   `nlink > 1` is refused (a refused file reads as "unreadable", never as a call error).
 * - dev + ino equality closes the lstat→open swap of the FILE itself: the thing we read is the thing lstat saw on that path.
 * - It does NOT cover a swap of a directory ABOVE the file between the caller's containment check and the open. That is
 *   what the optional `within` re-check is for, and it is only as good as `within`: the root MUST be the one resolved
 *   BEFORE the swap window (the resolve-time realpath handed down by the caller — store.ts anchors the maildir folder
 *   with `realpath(dir) === dir` and passes that fixed `dir`), never a realpath re-derived from the live path at read
 *   time (a swapped folder would make that "root" the attacker's directory). With a fixed root: closed on Linux (the
 *   handle's own path via /proc), narrowed but NOT closed on Windows/macOS (no handle→path API). See
 *   {@link handleStillInside} for the named residual. An earlier version of the maildir path re-derived the root and
 *   was NOT closed by this check for a swap of the folder (or an `.sbd` above it).
 *
 * READ-ONLY by construction: there is no write flag anywhere in this module.
 *
 * @decision dd0f334b — never read a mail file without going through this function; a hardlink defeats lstat and realpath containment.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { constants as fsConstants } from "node:fs";

/** `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` where the platform has them (POSIX); plain read-only on Windows. */
export const READ_OPEN_FLAGS: number = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * After the open: is the thing the HANDLE is on still inside `within`? This is the check that closes the ANCESTOR-swap
 * window — the caller's containment realpath and this open are two separate path walks, and a directory above the file
 * can be renamed and replaced by a link between them (the dev/ino compare above only proves the handle is the file
 * lstat saw on the SAME path, not that the path is the one that was containment-checked).
 *
 * - Linux: `realpath('/proc/self/fd/<fd>')` names the handle's own file, so the check is on the handle itself — closed.
 * - Elsewhere (Windows, macOS): Node has no handle→path API, so the path is re-resolved AFTER the open and must equal
 *   the path that was opened. That makes the attacker win two swaps with the file open between them rather than one;
 *   it does NOT close the window. NAMED RESIDUAL: on those platforms a local attacker who can rename a directory inside
 *   the Thunderbird profile and plant a junction/symlink there, and who wins a race of microseconds twice, can still
 *   have an outside single-link file read. (A live 25 s race on Windows did not win.)
 */
async function handleStillInside(fh: fs.FileHandle, file: string, within: string): Promise<boolean> {
  if (process.platform === "linux") {
    const real = await fs.realpath(`/proc/self/fd/${fh.fd}`).catch(() => null);
    return real !== null && isInside(within, real);
  }
  const again = await fs.realpath(file).catch(() => null);
  return again !== null && again === file && isInside(within, again);
}

/**
 * Open `file` for reading iff it is a single-link regular file (not a link, FIFO, device or directory). Null otherwise. Never throws.
 * `within` (a realpath'd directory): when given, the opened handle must still be inside it (see {@link handleStillInside}).
 * Every caller that has a containment root MUST pass it.
 */
export async function openRegularFile(file: string, within?: string): Promise<fs.FileHandle | null> {
  const lst = await fs.lstat(file, { bigint: true }).catch(() => null);
  if (!lst || !lst.isFile()) return null;
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(file, READ_OPEN_FLAGS);
    const st = await fh.stat({ bigint: true });
    // (Windows reports dev = 0 for a path lstat but the volume serial for a handle fstat — measured — so dev is only
    // compared when both sides carry one; ino, the NTFS file index, is compared everywhere.)
    const sameDev = lst.dev === 0n || st.dev === 0n || lst.dev === st.dev;
    if (!st.isFile() || st.nlink > 1n || st.ino !== lst.ino || !sameDev) { await fh.close().catch(() => {}); return null; }
    if (within !== undefined && !(await handleStillInside(fh, file, within))) { await fh.close().catch(() => {}); return null; }
    return fh;
  } catch {
    await fh?.close().catch(() => {});
    return null;
  }
}

/**
 * A worktree is removed by moving it into one trash folder and deleting it there, and the time-stamp walk a later
 * try uses. Filesystem only, no git.
 *
 * @decision 5e7ad920 — never delete a worktree where it stands: a delete that stops half-way takes `.git` with it,
 * and nothing can then tell what was written into the folder afterwards.
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

/** Directly below the worktrees root. Every reader that lists that root skips it. */
export const WORKTREE_TRASH_DIR_NAME = ".loom-removing";

/** The only shape Loom gives a trash entry; the trash pass touches nothing else. */
export const WORKTREE_TRASH_ENTRY_RE = /^\d{13}-[0-9a-f]{8}$/;

/** Waits between tries to move a folder: a stopped session's helpers are reaped shortly after its pty exits. */
export const WORKTREE_MOVE_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000];

/** Files visited by {@link filesNewerThan} before it gives up (and its caller keeps the folder). */
export const NEWER_FILES_MAX_ENTRIES = 200_000;

/** Move `worktreePath` into the trash below `worktreesRoot` with ONE rename. A failure changes nothing on disk;
 *  a trash root that is a link, cannot be made or lies on another volume is a failure too. */
export function moveWorktreeToTrash(
  worktreePath: string,
  worktreesRoot: string,
  moveDir: (from: string, to: string) => void = fs.renameSync,
): { ok: true; moved: string } | { ok: false; error: string } {
  const trash = path.join(worktreesRoot, WORKTREE_TRASH_DIR_NAME);
  const moved = path.join(trash, `${Date.now()}-${randomBytes(4).toString("hex")}`);
  try {
    fs.mkdirSync(trash, { recursive: true });
    const st = fs.lstatSync(trash);
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, error: `${trash} is not a plain directory` };
    moveDir(worktreePath, moved);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  // The `.git` link still names the admin record, whose name a later cut of the same card gets again.
  try {
    const link = path.join(moved, ".git");
    if (fs.lstatSync(link).isFile()) fs.unlinkSync(link);
  } catch { /* no link to drop */ }
  return { ok: true, moved };
}

/** The trash entries waiting to be deleted: exact-shape names that are plain directories, never a link. */
export function listWorktreeTrash(worktreesRoot: string): string[] {
  const trash = path.join(worktreesRoot, WORKTREE_TRASH_DIR_NAME);
  try {
    const st = fs.lstatSync(trash);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    return fs.readdirSync(trash, { withFileTypes: true })
      .filter((e) => WORKTREE_TRASH_ENTRY_RE.test(e.name) && e.isDirectory() && !e.isSymbolicLink())
      .map((e) => path.join(trash, e.name));
  } catch {
    return [];
  }
}

/** How many names a look keeps, and a note about a kept folder shows. */
export const NEWER_FILES_NAMED = 10;

/** A file written BEFORE a `Date.now()` mark can be stamped after it (measured on win32: up to 3 ms): one tick of
 *  the Windows timer is allowed for. */
const FILE_STAMP_SLACK_MS = 16;

export interface NewerFiles {
  /** The first names found, at most {@link NEWER_FILES_NAMED}; `total` counts all of them. */
  files: string[];
  total: number;
  /** The walk stopped at a bound: `total` is not the whole answer. */
  truncated: boolean;
}

/**
 * The files and links at or below `start` whose modify, create or change time is after `sinceMs` (relative to
 * `root`). Links are looked at, never followed. A node_modules directory is skipped with `skipNodeModules`;
 * otherwise its files are judged without the change time, which moves when the shared package store links the
 * same file into another worktree. Throws on anything it cannot read.
 */
export async function filesNewerThan(
  root: string,
  start: string,
  sinceMs: number,
  opts: { skipNodeModules: boolean; limit?: number; deadlineMs?: number },
): Promise<NewerFiles> {
  const limit = opts.limit ?? NEWER_FILES_NAMED;
  const deadline = Date.now() + (opts.deadlineMs ?? 60_000);
  const files: string[] = [];
  let total = 0;
  let visited = 0;
  let truncated = false;
  const gone = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT";
  async function visit(p: string, inModules: boolean): Promise<void> {
    if (truncated) return;
    if (++visited > NEWER_FILES_MAX_ENTRIES || Date.now() > deadline) { truncated = true; return; }
    let st: fs.Stats;
    try { st = await fs.promises.lstat(p); } catch (e) { if (gone(e)) return; throw e; }
    if (st.isDirectory()) {
      const isModules = path.basename(p) === "node_modules";
      if (isModules && opts.skipNodeModules) return;
      let names: string[];
      try { names = await fs.promises.readdir(p); } catch (e) { if (gone(e)) return; throw e; }
      for (const name of names) await visit(path.join(p, name), inModules || isModules);
      return;
    }
    // The worktree's own `.git` link file is git's, never somebody's work: it must not keep a folder by itself.
    if (p === path.join(root, ".git")) return;
    const newest = Math.max(st.mtimeMs, st.birthtimeMs, inModules ? 0 : st.ctimeMs);
    if (newest <= sinceMs + (sinceMs > 0 ? FILE_STAMP_SLACK_MS : 0)) return;
    total++;
    if (files.length < limit) files.push(path.relative(root, p).split(path.sep).join("/"));
  }
  await visit(start, false);
  return { files, total, truncated };
}

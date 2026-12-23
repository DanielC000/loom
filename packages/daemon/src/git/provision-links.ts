/**
 * The links an install would write or delete through: a linked `node_modules` anywhere in the worktree, a
 * linked directory that leads out of it, or a root manifest or lockfile that does. Measured with npm 10.9.2,
 * pnpm 10.32.1 and yarn 1.22.22, each exiting 0 (card ba498d47).
 *
 * @decision ba498d47 — one rule for every manager, always: walk the whole worktree, never work out members or
 * read a manager's settings or patterns, and refuse when it cannot be walked in full.
 */
import fs from "node:fs";
import path from "node:path";

/** How many directories the walk may list, and how long the whole check may take, before it gives up. */
export const LINK_WALK_MAX_DIRS = 50_000;
export const LINK_WALK_TIMEOUT_MS = 15_000;
/** Listings in flight at once. They share libuv's thread pool (four by default) with the rest of the daemon. */
const LINK_WALK_PARALLEL = 3;
/** win32 and macOS file systems do not tell `Node_Modules` from `node_modules`. */
const FOLDS_CASE = process.platform !== "linux";
/** What a manager may rewrite beside the manifest: a link among these is written THROUGH. */
const ROOT_FILES = [
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock",
  "pnpm-workspace.yaml", ".yarnrc", ".yarnrc.yml",
];
/** As many link hops as POSIX systems commonly follow before they answer ELOOP. */
const MAX_LINK_HOPS = 40;

const errorCode = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? "unknown error";
const isAbsent = (code: string): boolean => code === "ENOENT" || code === "ENOTDIR";
const folded = (name: string): string => (FOLDS_CASE ? name.toLowerCase() : name);
const segments = (file: string): string[] => file.split(path.sep === "\\" ? /[\\/]+/ : /\/+/).filter(Boolean);

/** Why nothing may be run or removed at `dir`'s `node_modules`: it is a symlink or junction, or it cannot be
 *  checked. Null when it is absent or anything else. Looks at the link itself, never its target. */
export async function linkedNodeModulesReason(dir: string, shown = "node_modules"): Promise<string | null> {
  try {
    const stat = await fs.promises.lstat(path.join(dir, "node_modules"));
    return stat.isSymbolicLink() ? `${shown} is a symlink or junction; it is left in place` : null;
  } catch (err) {
    const code = errorCode(err);
    return isAbsent(code) ? null : `${shown} could not be checked (${code})`;
  }
}

/** Is `target` (links resolved) outside `realRoot`, or inside a `.git`? */
function leadsOut(target: string, realRoot: string): boolean {
  const inside = path.relative(realRoot, target);
  if (path.isAbsolute(inside)) return true;
  return inside.split(path.sep).some((part) => part === ".." || folded(part) === ".git");
}

/** Where a write through the dangling link `file` would land: every link on the way followed, a component at a
 *  time as the system does, and what is not there appended as written. */
async function danglingDestination(file: string): Promise<string> {
  let at = path.parse(file).root;
  const rest = segments(file.slice(at.length));
  let hops = 0;
  while (rest.length > 0) {
    const name = rest.shift()!;
    if (name === ".") continue;
    if (name === "..") { at = path.dirname(at); continue; }
    const next = path.join(at, name);
    let linked = false;
    try {
      linked = (await fs.promises.lstat(next)).isSymbolicLink();
    } catch (err) {
      if (!isAbsent(errorCode(err))) throw err;
    }
    if (!linked) { at = next; continue; }
    if (++hops > MAX_LINK_HOPS) throw Object.assign(new Error("too many links"), { code: "ELOOP" });
    const text = (await fs.promises.readlink(next)).replace(/^\\\\\?\\(?=[a-z]:)/i, "");
    const top = path.parse(text).root;
    if (path.isAbsolute(text)) at = top;
    rest.unshift(...segments(text.slice(top.length)));
  }
  // the part that exists, in the file system's own spelling
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(await fs.promises.realpath(at), ...tail);
    } catch (err) {
      if (!isAbsent(errorCode(err)) || path.dirname(at) === at) throw err;
      tail.unshift(path.basename(at));
      at = path.dirname(at);
    }
  }
}

/** Why one of {@link ROOT_FILES} forbids an install: it is a link whose target, there or not, leads out. */
async function rootFileReason(root: string, realRoot: string): Promise<string | null> {
  for (const name of ROOT_FILES) {
    const file = path.join(root, name);
    try {
      if (!(await fs.promises.lstat(file)).isSymbolicLink()) continue;
      const target = await fs.promises.realpath(file).catch((err: unknown) => {
        if (!isAbsent(errorCode(err))) throw err;
        return danglingDestination(path.join(realRoot, name));
      });
      if (leadsOut(target, realRoot)) return `${name} is a link that leads outside the worktree or into .git`;
    } catch (err) {
      const code = errorCode(err);
      if (!isAbsent(code)) return `${name} could not be checked (${code})`;
    }
  }
  return null;
}

/** What a link the walk met means: `reason` forbids an install; `walk` is a directory it leads to that the
 *  walk would not otherwise list, because it is inside a `node_modules`. */
type LinkVerdict = { reason?: string; walk?: string };

async function judgeLink(link: string, shown: string, realRoot: string): Promise<LinkVerdict> {
  try {
    const target = await fs.promises.realpath(link);
    if (!(await fs.promises.stat(target)).isDirectory()) return {};
    if (leadsOut(target, realRoot)) {
      return { reason: `${shown} is a symlink or junction to a directory outside the worktree or inside .git` };
    }
    const unlisted = path.relative(realRoot, target).split(path.sep).some((part) => folded(part) === "node_modules");
    return unlisted ? { walk: target } : {};
  } catch (err) {
    const code = errorCode(err);
    return isAbsent(code) ? {} : { reason: `${shown} is a link that could not be checked (${code})` };
  }
}

export interface LinkWalkBounds {
  maxDirs?: number;
  timeoutMs?: number;
}

/**
 * Why an install must not run in `root`, or null when the whole tree was seen. In order: the root's own
 * `node_modules`, the root's manifest and lockfiles, then every directory under it, never entering `.git` or a
 * `node_modules` (unless a link leads into one) and never following a link while walking.
 */
export async function linkedInstallReason(root: string, bounds: LinkWalkBounds = {}): Promise<string | null> {
  const maxDirs = bounds.maxDirs ?? LINK_WALK_MAX_DIRS;
  const timeoutMs = bounds.timeoutMs ?? LINK_WALK_TIMEOUT_MS;
  let realRoot = path.resolve(root);
  const queue: string[] = [];
  const reached = new Set<string>(); // directories queued because a link led to them
  let listed = 0;
  let active = 0;
  let over = false;

  const shown = (file: string): string => path.relative(file.startsWith(realRoot + path.sep) ? realRoot : root, file)
    .replaceAll("\\", "/") || ".";

  async function visit(dir: string): Promise<string | null> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      return `${shown(dir)} could not be listed (${errorCode(err)}), so it may hold a linked node_modules`;
    }
    for (const entry of entries) {
      if (over) return null;
      const full = path.join(dir, entry.name);
      const name = folded(entry.name);
      if (name === "node_modules") {
        const reason = await linkedNodeModulesReason(dir, shown(full));
        if (reason) return reason;
      } else if (entry.isSymbolicLink()) {
        const { reason, walk } = await judgeLink(full, shown(full), realRoot);
        if (reason) return reason;
        if (walk && !reached.has(walk)) { reached.add(walk); queue.push(walk); }
      } else if (name !== ".git" && entry.isDirectory()) {
        queue.push(full);
      }
    }
    return null;
  }

  return new Promise((resolve) => {
    const finish = (reason: string | null): void => {
      if (over) return;
      over = true; // nothing further starts; a call already in flight is left to end by itself
      clearTimeout(timer);
      resolve(reason);
    };
    const timer = setTimeout(() => finish(
      `the worktree could not be checked for a linked node_modules within ${timeoutMs}ms (${listed} directories started)`,
    ), timeoutMs);
    const pump = (): void => {
      while (!over && active < LINK_WALK_PARALLEL && queue.length > 0) {
        if (listed >= maxDirs) {
          finish(`the worktree has more than ${maxDirs} directories to check for a linked node_modules (${listed} listed)`);
          return;
        }
        const dir = queue.pop()!;
        listed++;
        active++;
        visit(dir).then(
          (reason) => { active--; if (reason) finish(reason); else pump(); },
          (err) => finish(`${shown(dir)} could not be checked (${errorCode(err)})`),
        );
      }
      if (active === 0 && queue.length === 0) finish(null);
    };
    const atRoot = async (): Promise<string | null> => {
      const own = await linkedNodeModulesReason(root);
      if (own || over) return own;
      realRoot = await fs.promises.realpath(root).catch(() => realRoot);
      return rootFileReason(root, realRoot);
    };
    atRoot().then(
      (reason) => { if (reason) finish(reason); else { queue.push(root); pump(); } },
      (err) => finish(`the worktree could not be checked (${errorCode(err)})`),
    );
  });
}

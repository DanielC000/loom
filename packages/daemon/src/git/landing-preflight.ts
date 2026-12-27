/**
 * What of the owner's stands in the way of a landing, per planned path, looked at before the checkout is
 * touched. git's own two-way checkout refuses most of it, but not all: it writes THROUGH an ignored junction,
 * into a repository of the owner's, and where it does refuse it tells the owner to run commands.
 *
 * @decision cb762c4b — never land past a link, a nested repository or a hidden edit on a planned path, never
 * give a command in the refusal, and never judge two names equal by `toLowerCase`: ask for the file id.
 */
import fs from "node:fs";
import path from "node:path";
import { assertNothingDiffers, formatPaths, hiddenIndexEntries, type RawGit } from "./forward-preflight.js";
import { fileVersions, isVersion, linkId } from "./own-version.js";

interface Entry { path: string; oldMode: string; newMode: string; oldId: string; newId: string }

/** `ignored` = an ignored file; `file` = a file where the landing needs a folder; `marked` = a hidden edit. */
export type OwnerBlockKind = "staged" | "identical" | "ignored" | "file" | "link" | "repository" | "linked-repository" | "in-folder" | "marked";
export interface OwnerBlock { path: string; kind: OwnerBlockKind }

const ABSENT = "000000";
const LINK = "120000";
const GITLINK = "160000";
const UNDECODABLE = "\uFFFD";
const CHUNK = 100;

const lstat = (file: string): fs.BigIntStats | "absent" | "unknown" => {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (e) { const code = (e as NodeJS.ErrnoException).code; return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown"; }
};
/** A pathspec for exactly `p`. */
const literal = (p: string): string => `:(top,literal)${p}`;
const chunks = <T>(all: T[]): T[][] => Array.from({ length: Math.ceil(all.length / CHUNK) }, (_, i) => all.slice(i * CHUNK, (i + 1) * CHUNK));

/**
 * The first thing under `folder` that the landing does not remove; empty folders are nobody's. A folder with a
 * `.git` is named as the repository it is, never a file of its git data.
 */
function firstKept(root: string, folder: string, removed: ReadonlySet<string>): OwnerBlock | undefined {
  let inside: fs.Dirent[];
  try { inside = fs.readdirSync(path.join(root, folder), { withFileTypes: true }); } catch { return { path: folder, kind: "in-folder" }; }
  const git = inside.find((entry) => entry.name.toLowerCase() === ".git");
  if (git) return { path: folder, kind: git.isFile() ? "linked-repository" : "repository" };
  for (const entry of inside) {
    const p = `${folder}/${entry.name}`;
    if (entry.isDirectory()) { const kept = firstKept(root, p, removed); if (kept) return kept; }
    else if (!removed.has(p)) return { path: p, kind: "in-folder" };
  }
  return undefined;
}

/**
 * Everything of the owner's that turning `from` into `to` in the checkout at `root` would run into. `staged`:
 * the paths that already differ from HEAD in the index; git lets one through where it equals the landed content.
 */
export async function findOwnerBlocks(raw: RawGit, root: string, from: string, to: string, staged: ReadonlySet<string> = new Set()): Promise<OwnerBlock[]> {
  const fields = (await raw(["diff", "--raw", "--no-color", "--no-renames", "--no-abbrev", "-z", "--ignore-submodules=none", "--end-of-options", from, to])).split("\0");
  const entries: Entry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldId, newId] = fields[i]!.replace(/^:/, "").split(" ");
    entries.push({ path: fields[i + 1]!, oldMode: oldMode!, newMode: newMode!, oldId: oldId!, newId: newId! });
  }
  if (entries.length === 0) await assertNothingDiffers(raw, from, to);
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const removed = new Set(entries.filter((e) => e.newMode === ABSENT).map((e) => e.path));
  const { assumeUnchanged, skipWorktree } = await hiddenIndexEntries(raw);
  const assumed = new Set(assumeUnchanged);
  const found = new Map<string, OwnerBlockKind>();
  const id = (st: fs.BigIntStats) => `${st.dev}:${st.ino}`;
  let removedIds: Set<string> | undefined;
  /** Is this the file of a path the landing removes, under another spelling (a rename in letter case)? */
  const isRemovedFile = (st: fs.BigIntStats): boolean => {
    removedIds ??= new Set([...removed].flatMap((p) => { const s = lstat(path.join(root, p)); return typeof s === "string" ? [] : [id(s)]; }));
    return removedIds.has(id(st));
  };
  const linkAsTracked = (p: string, e: Entry | undefined): boolean => {
    if (e?.oldMode !== LINK) return false;
    try { return linkId(path.join(root, p), e.oldId) === e.oldId; } catch { return false; }
  };

  /** True when something at or above a folder of `e` settles the path. */
  const parentSettles = (e: Entry): boolean => {
    const parts = e.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const st = lstat(path.join(root, dir));
      if (st === "absent") return true;
      if (st === "unknown") { found.set(dir, "file"); return true; }
      const planned = byPath.get(dir);
      if (st.isSymbolicLink()) {
        // A tracked link that the landing replaces, unchanged on disk, is git's to remove.
        if (!linkAsTracked(dir, planned)) found.set(dir, "link");
        return true;
      }
      if (!st.isDirectory()) {
        // A tracked file that the landing removes is git's to judge (and a hidden edit is looked at as its own path).
        if (!planned || planned.oldMode === ABSENT) found.set(dir, "file");
        return true;
      }
      const git = lstat(path.join(root, dir, ".git"));
      if (git !== "absent" && e.newMode !== ABSENT) {
        found.set(dir, git !== "unknown" && git.isFile() ? "linked-repository" : "repository");
        return true;
      }
    }
    return false;
  };

  const added: Array<{ e: Entry; st: fs.BigIntStats }> = [];
  const hidden: Entry[] = [];
  for (const e of entries) {
    if (staged.has(e.path)) { found.set(e.path, "staged"); continue; }
    if (parentSettles(e) || e.path.includes(UNDECODABLE)) continue;
    const full = path.join(root, e.path);
    const st = lstat(full);
    if (st === "absent") continue;
    if (skipWorktree.has(e.path)) { found.set(e.path, "marked"); continue; }
    if (assumed.has(e.path)) hidden.push(e);
    if (st === "unknown") continue; // git's to refuse
    if (e.newMode === GITLINK) {
      // A bump of a submodule writes nothing into its folder.
      if (e.oldMode === ABSENT && !st.isDirectory()) found.set(e.path, st.isSymbolicLink() ? "link" : "file");
      continue;
    }
    if (st.isSymbolicLink()) {
      if (!linkAsTracked(e.path, e) && !isRemovedFile(st)) found.set(e.path, "link");
      continue;
    }
    if (st.isDirectory()) {
      // A folder becomes a file (or one stands where the file goes): git would remove it.
      if (e.newMode === ABSENT || e.oldMode === GITLINK) continue;
      const git = lstat(path.join(full, ".git"));
      if (git !== "absent") { found.set(e.path, git !== "unknown" && git.isFile() ? "linked-repository" : "repository"); continue; }
      const kept = firstKept(root, e.path, removed);
      if (kept) found.set(kept.path, kept.kind);
      continue;
    }
    if (e.oldMode === ABSENT && !isRemovedFile(st)) added.push({ e, st });
  }

  // An ignored file where one is added, the branch's own bytes included: git refuses over it either way.
  for (const group of chunks(added)) {
    const listed = (await raw(["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...group.map(({ e }) => `:(top,literal,icase)${e.path}`)])).split("\0").filter(Boolean);
    // By file id, since the owner's file may spell the name in another letter case.
    const ignored = new Set(listed.flatMap((p) => { const s = lstat(path.join(root, p)); return typeof s === "string" ? [] : [id(s)]; }));
    for (const { e, st } of group) {
      if (!ignored.has(id(st))) continue;
      // "identical" only for the bytes themselves, never for what a filter or line endings make equal.
      let same = false;
      try { same = (await raw(["hash-object", "--no-filters", "--", e.path])).trim() === e.newId; }
      catch { /* unreadable: the ordinary refusal */ }
      found.set(e.path, same ? "identical" : "ignored");
    }
  }
  // An assume-unchanged file that is not the index's version holds an edit `status` cannot show.
  for (const group of chunks(hidden)) {
    const indexed = new Map((await raw(["ls-files", "-s", "-z", "--", ...group.map((e) => literal(e.path))])).split("\0").filter(Boolean)
      .map((record) => [record.slice(record.indexOf("\t") + 1), record.split(" ")[1]!]));
    const files = group.filter((e) => { const st = lstat(path.join(root, e.path)); return typeof st !== "string" && st.isFile(); });
    const ids = await fileVersions(raw, root, files.map((e) => ({ path: e.path, likeId: indexed.get(e.path) ?? e.oldId })));
    for (const e of files) if (!isVersion(ids.get(e.path)!, indexed.get(e.path) ?? "")) found.set(e.path, "marked");
  }
  return [...found].map(([p, kind]) => ({ path: p, kind }));
}

/** What each kind is and what the owner can do about it. A fact, never a command. */
const SAID: Record<OwnerBlockKind, string> = {
  staged: "the owner has a change staged to a file the landing writes; committing it would land that part of the branch by hand, without its trailers, so tell the owner that; the owner decides what becomes of it",
  identical: "an ignored file of the owner's stands where the landing writes, and its content is identical to the branch's, so nothing is lost if the OWNER moves it out of the main checkout, and the same confirm then works; ask the owner, and do not touch the file yourself",
  ignored: "an ignored file of the owner's stands where the landing writes; the owner may move it out of the checkout",
  file: "a file stands where the landing needs a folder; the owner may move it out of the checkout",
  link: "a link stands in the way; only the link is in the way, what it points at stays",
  repository: "a repository of its own stands where the landing writes; the owner decides what becomes of it",
  "linked-repository": "a folder whose `.git` is a file (a linked worktree or a submodule) stands where the landing writes; never move it by hand, ask the owner",
  "in-folder": "a folder the landing replaces by a file holds something the landing does not remove; the owner may move it out",
  marked: "a tracked file holds a private edit that git does not show (it is marked in the index); keep a copy before anything changes it",
};

/** The refusal for {@link findOwnerBlocks}. */
export function describeOwnerBlocks(blocks: readonly OwnerBlock[]): string {
  const kinds = [...new Set(blocks.map((b) => b.kind))];
  const parts = kinds.map((kind) => `${formatPaths(blocks.filter((b) => b.kind === kind).map((b) => b.path))}: ${SAID[kind]}`);
  return `the canonical checkout holds something of the owner's where this landing writes, so nothing was changed. ${parts.join(". ")}. If the branch should not track such a path, take it out of the branch.`;
}

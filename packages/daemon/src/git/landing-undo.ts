/**
 * The ONE cleanup of the owner's checkout after a failed landing: a squash or fast-forward that stopped
 * half-way, or a commit that failed after it. It works path by path over what the landing writes, from a note
 * taken before; it never deletes and never overwrites. What it takes back is moved aside into
 * `<common git dir>/loom-undone/`, then the index and the file get HEAD's version.
 *
 * @decision cb762c4b — no `reset --merge` and no `--hard` there, never remove or write over a file: move it
 * aside under a new number, take back only a path that was clean before, and name everything else.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askOnceMore, treeDeathUnconfirmed } from "./bounded.js";
import { hiddenIndexEntries, type RawGit } from "./forward-preflight.js";
import { bytesId, fileVersions, isVersion, linkId } from "./own-version.js";
import { RepoQuarantinedError } from "./repo-lock.js";

interface Entry { path: string; oldMode: string; newMode: string; oldId: string; newId: string }
type Kind = "absent" | "below-file" | "below-link" | "empty-folder" | "folder" | "file" | "link" | "unknown";
/** `id` = a file's id as its path's filters give it, `raw` = of its bytes as they are. */
interface Seen { kind: Kind; id?: string; raw?: string; exec?: boolean }
/** `gone` = tracked at HEAD and not on disk (excluded by sparse checkout, or deleted and not staged): it is left so. */
interface Noted extends Seen { clean: boolean; gone?: boolean }

/** What the paths a landing writes looked like just before it. */
export interface LandingNote {
  entries: Entry[];
  before: Map<string, Noted>;
  /** Folders above a planned path where no folder stood: the only ones the cleanup may remove again. */
  noFolder: Set<string>;
  stagedBefore: Set<string>;
  /** Planned paths the index marked skip-worktree: the mark is set again where putting the entry back drops it. */
  skipWorktree: Set<string>;
  /** A name that is not UTF-8 is among the paths: it can be neither looked at nor taken back. */
  unreadableName: boolean;
  /** Whether git counts the executable bit here: never on Windows, and not under `core.fileMode=false`. */
  modeCounts: boolean;
}

export interface UndoResult {
  /** Paths that may still differ because of the landing. */
  left: string[];
  /** What a refusal says about the files; empty when there was nothing to say. */
  said: string;
  /**
   * Its own sentence about a moved file that is not the landing's version. The checkout is then not as it was.
   * @decision cb762c4b — a refusal that carries it never says "untouched" and never asks for a rebase.
   */
  movedAside?: string;
  /** The error of a git write that stopped the cleanup, for the caller to classify. */
  stopped?: unknown;
}

/** What a quarantine keeps and shows about a landing that was cut off: afterwards nothing else says what it wrote. */
export const landingWrites = (note: LandingNote, names: (paths: string[]) => string): string =>
  `the landing writes ${note.entries.length} file(s), and any of them may be left half-written or staged: ${names(note.entries.map((e) => e.path))}`;

/** What a cleanup that stopped tells whoever reads the refusal: how to look, and what follows until then. */
export const STAGED_RESIDUE_ADVICE = "run `git diff --cached` in the canonical checkout to inspect it; later merges on this repo will refuse at the staged-dirt entry check until the owner has dealt with it";

/** What the cleanup needs from the landing that failed. */
export interface UndoContext {
  /** git in the repository's top folder. */
  read: RawGit;
  /** The same, rejecting every exit other than 0: for the reads that decide what is taken back. */
  strict: RawGit;
  /** The repository's top folder. */
  root: string;
  /** A kill-confirmed write at the top folder, with the owner's hooks off through `config`. */
  write: (args: string[], config: string[]) => Promise<unknown>;
  /** Why the checkout may not be touched now (an operation or unmerged files of the owner's), else undefined. */
  openOperation: () => Promise<string | undefined>;
  names: (paths: string[]) => string;
}

const ABSENT = "000000";
const LINK = "120000";
const GITLINK = "160000";
const CHUNK = 100;
const FOLDER = "loom-undone";

/** The folders above `p`, outermost first. */
const above = (p: string): string[] => p.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
const lstat = (file: string): fs.BigIntStats | "absent" | "unknown" => {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (e) { const code = (e as NodeJS.ErrnoException).code; return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown"; }
};
const chunks = <T>(all: T[]): T[][] => Array.from({ length: Math.ceil(all.length / CHUNK) }, (_, i) => all.slice(i * CHUNK, (i + 1) * CHUNK));
const isFolder = (kind: Kind): boolean => kind === "folder" || kind === "empty-folder";
const isGone = (kind: Kind): boolean => kind === "absent" || kind === "below-file" || kind === "below-link";

/** The file identity of `p` as spelled or as the file system finds it under another letter case. */
const fileId = (root: string, p: string): string | undefined => {
  const st = lstat(path.join(root, p));
  return typeof st === "string" ? undefined : `${st.dev}:${st.ino}`;
};

/** What stands at `p` under exactly that name, without reading anything through a link. */
function kindAt(root: string, p: string, entries: readonly Entry[]): Kind {
  for (const dir of above(p)) {
    const st = lstat(path.join(root, dir));
    if (st === "absent") return "absent";
    if (st === "unknown") return "unknown";
    if (st.isSymbolicLink()) return "below-link";
    if (!st.isDirectory()) return "below-file";
  }
  const full = path.join(root, p);
  const st = lstat(full);
  if (st === "absent" || st === "unknown") return st;
  try {
    if (!fs.readdirSync(path.dirname(full)).includes(path.basename(full))) {
      // The same file under another letter case: the other half of a rename, or somebody else's.
      const id = fileId(root, p);
      return entries.some((e) => e.path !== p && fileId(root, e.path) === id) ? "absent" : "unknown";
    }
    if (st.isSymbolicLink()) return "link";
    if (st.isDirectory()) return fs.readdirSync(full).length === 0 ? "empty-folder" : "folder";
    return st.isFile() ? "file" : "unknown";
  } catch { return "unknown"; }
}

/** An id of the repository's that says which hash `e` is in. */
const likeId = (e: Entry): string => (e.newMode === ABSENT ? e.oldId : e.newId);

async function look(raw: RawGit, root: string, all: readonly Entry[], these: readonly Entry[] = all): Promise<Map<string, Seen>> {
  const out = new Map<string, Seen>();
  const files: string[] = [];
  for (const e of these) {
    const kind = kindAt(root, e.path, all);
    out.set(e.path, { kind });
    if (kind === "file") files.push(e.path);
    else if (kind === "link") {
      try { out.set(e.path, { kind, id: linkId(path.join(root, e.path), likeId(e)) }); }
      catch { out.set(e.path, { kind: "unknown" }); }
    }
  }
  const byPath = new Map(these.map((e) => [e.path, e]));
  const ids = await fileVersions(raw, root, files.map((p) => ({ path: p, likeId: likeId(byPath.get(p)!) })));
  for (const p of files) out.set(p, { kind: "file", ...ids.get(p), exec: isExec(root, p) });
  return out;
}

const isExec = (root: string, p: string): boolean => {
  const st = lstat(path.join(root, p));
  return process.platform !== "win32" && typeof st !== "string" && (st.mode & 0o111n) !== 0n;
};

/**
 * `e` right before its move. A file whose bytes are those `seen` had keeps the id git gave it then, so git is
 * asked again only for one that changed since.
 *
 * @decision cb762c4b — never start git once per file here: the cleanup holds the repository's landing lock.
 */
async function lookAgain(raw: RawGit, root: string, all: readonly Entry[], e: Entry, seen: Seen): Promise<Seen> {
  if (seen.kind === "file" && seen.raw !== undefined && kindAt(root, e.path, all) === "file" && await bytesId(path.join(root, e.path), likeId(e)) === seen.raw) {
    return { ...seen, exec: isExec(root, e.path) };
  }
  return (await look(raw, root, all, [e])).get(e.path)!;
}

/** Is `seen` the file or link a tree has as `mode`/`id`? */
function holds(seen: Seen, mode: string, id: string, modeCounts: boolean): boolean {
  if (mode === LINK) return seen.kind === "link" && seen.id === id;
  if (mode === ABSENT || mode === GITLINK || seen.kind !== "file" || !isVersion(seen, id)) return false;
  return !modeCounts || (mode === "100755") === seen.exec;
}

/** Does `folder` hold nothing but files the landing removes, each still as HEAD has it? Stops at the first other entry. */
function onlyRemoved(root: string, folder: string, seen: Map<string, Seen>, entries: Map<string, Entry>, modeCounts: boolean): boolean {
  let inside: string[];
  try { inside = fs.readdirSync(path.join(root, folder)); } catch { return false; }
  return inside.every((name) => {
    const p = `${folder}/${name}`;
    const e = entries.get(p);
    if (e) return e.newMode === ABSENT && holds(seen.get(p)!, e.oldMode, e.oldId, modeCounts);
    const st = lstat(path.join(root, p));
    return typeof st !== "string" && st.isDirectory() && onlyRemoved(root, p, seen, entries, modeCounts);
  });
}

/**
 * Note, just before a landing writes, how every path it would write looks. `from` is HEAD.
 *
 * @decision ba4a3a35 — what is written and the owner's marks are read through `strict`: no answer, no landing.
 */
export async function noteBeforeLanding(raw: RawGit, root: string, from: string, to: string, stagedBefore: ReadonlySet<string>, strict: RawGit): Promise<LandingNote> {
  const fields = (await strict(["diff", "--raw", "--no-color", "--no-renames", "--no-abbrev", "-z", "--ignore-submodules=none", "--end-of-options", from, to])).split("\0");
  const entries: Entry[] = [];
  let unreadableName = false;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldId, newId] = fields[i]!.replace(/^:/, "").split(" ");
    if (fields[i + 1]!.includes("\uFFFD")) { unreadableName = true; continue; }
    entries.push({ path: fields[i + 1]!, oldMode: oldMode!, newMode: newMode!, oldId: oldId!, newId: newId! });
  }
  const byPath = new Map(entries.map((e) => [e.path, e]));
  // Silence here reads "modes count", which only leaves more in place.
  const modeCounts = process.platform !== "win32" && (await raw(["config", "--type=bool", "--default=true", "--get", "core.filemode"])).trim() !== "false";
  const seen = await look(raw, root, entries);
  const before = new Map<string, Noted>();
  for (const e of entries) {
    const s = seen.get(e.path)!;
    let clean: boolean;
    if (s.kind === "absent") clean = e.oldMode === ABSENT;
    else if (s.kind === "empty-folder") clean = e.oldMode === ABSENT || e.oldMode === GITLINK;
    else if (s.kind === "folder") clean = e.oldMode === GITLINK || (e.oldMode === ABSENT && onlyRemoved(root, e.path, seen, byPath, modeCounts));
    else if (s.kind === "below-file" || s.kind === "below-link") {
      // Below a file or link that the landing replaces, and that is itself as HEAD has it.
      clean = e.oldMode === ABSENT && above(e.path).some((dir) => { const b = byPath.get(dir); return !!b && holds(seen.get(dir)!, b.oldMode, b.oldId, modeCounts); });
    } else clean = holds(s, e.oldMode, e.oldId, modeCounts);
    const gone = s.kind === "absent" && e.oldMode !== ABSENT;
    before.set(e.path, { ...s, clean: (clean || gone) && !stagedBefore.has(e.path), ...(gone ? { gone } : {}) });
  }
  const noFolder = new Set(entries.flatMap((e) => above(e.path)).filter((dir) => { const st = lstat(path.join(root, dir)); return st === "absent" || (st !== "unknown" && !st.isDirectory()); }));
  const marked = (await hiddenIndexEntries(strict)).skipWorktree;
  const skipWorktree = new Set(entries.map((e) => e.path).filter((p) => marked.has(p)));
  return { entries, before, noFolder, stagedBefore: new Set(stagedBefore), skipWorktree, unreadableName, modeCounts };
}

const unchanged = (was: Seen, now: Seen): boolean =>
  isFolder(was.kind) ? isFolder(now.kind)
    : isGone(was.kind) ? isGone(now.kind)
      : was.kind === now.kind && was.id === now.id && was.raw === now.raw && was.exec === now.exec;

/** Staged paths, against HEAD. */
const stagedNow = async (raw: RawGit): Promise<Set<string>> =>
  new Set((await raw(["diff", "--cached", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", "--end-of-options", "HEAD"])).split("\0").filter(Boolean));

/** A folder of this cleanup's own under the common git dir; throws when either level is not a real folder. */
async function newUndoFolder(strict: RawGit, root: string): Promise<{ dir: string; shown: string }> {
  const answer = (await strict(["rev-parse", "--git-common-dir"])).trim();
  const common = path.resolve(root, answer);
  // @decision ba4a3a35 — an empty answer resolves to the checkout itself: nothing is moved into the owner's tree.
  if (answer === "" || common === path.resolve(root)) throw new Error("git gave no answer to where its folder is");
  const holder = path.join(common, FOLDER);
  const real = (folder: string) => { const st = lstat(folder); if (typeof st === "string" || !st.isDirectory()) throw new Error(`${path.basename(folder)} in the git folder is not a plain folder`); };
  if (lstat(holder) === "absent") fs.mkdirSync(holder);
  real(holder);
  const dir = fs.mkdtempSync(path.join(holder, "u-"));
  real(dir);
  return { dir, shown: `${FOLDER}/${path.basename(dir)}` };
}

/**
 * Take the failed landing's writes back out. `afterSquash` = git's squash had finished, so every clean-before
 * planned path that differs from HEAD goes back, whoever changed it since (a hook, mostly); otherwise only the
 * landed content does. Judged by the disk throughout, not by exit codes.
 */
export async function takeBackLanding(ctx: UndoContext, note: LandingNote, afterSquash: boolean): Promise<UndoResult> {
  const { read: raw, root } = ctx;
  // Before the first move, so a list that cannot be read may throw.
  const staged = await stagedNow(ctx.strict);
  // @decision ba4a3a35 — after the first write no unread list throws out of here: ask once more, finish what can be
  // finished, say what could not be told, and always return `stopped` and the moved files.
  const stagedLater = (): Promise<Set<string> | undefined> => askOnceMore(() => stagedNow(ctx.strict)).catch(() => undefined);
  let untold: string | undefined;
  const planned = new Set(note.entries.map((e) => e.path));
  const foreign = [...staged].filter((p) => !planned.has(p) && !note.stagedBefore.has(p));
  if (foreign.length > 0) {
    return { left: foreign, said: `not cleaned: the canonical checkout has staged content the landing did not put there, so nothing was taken back: ${ctx.names(foreign)}` };
  }

  const now = await look(raw, root, note.entries);
  const landed = (e: Entry, s: Seen): boolean =>
    e.newMode === ABSENT ? isGone(s.kind) || isFolder(s.kind)
      // A rename in letter case only can leave the new content under the old name.
      || note.entries.some((a) => a.oldMode === ABSENT && holds(s, a.newMode, a.newId, note.modeCounts) && fileId(root, a.path) === fileId(root, e.path))
      : e.newMode === GITLINK ? isFolder(s.kind) : holds(s, e.newMode, e.newId, note.modeCounts);
  const wanted = note.entries.filter((e) => {
    const was = note.before.get(e.path)!;
    const s = now.get(e.path)!;
    if (!was.clean) return false;
    if (unchanged(was, s)) return staged.has(e.path);
    return afterSquash || landed(e, s);
  }).sort((a, b) => Number(b.oldMode === ABSENT) - Number(a.oldMode === ABSENT));

  const moved: string[] = [];
  const notTheLandings: string[] = [];
  const stuck: string[] = [];
  let shown = "";
  let opened: string | undefined;
  let stopped: unknown;
  /** A quarantine or a child that may still run: nothing more is written. */
  const fatal = (error: unknown) => error instanceof RepoQuarantinedError || treeDeathUnconfirmed(error);
  if (wanted.length > 0) {
    // @decision cb762c4b — the empty hooks folder the writes below need is made BEFORE the first move: a
    // missing or full temp folder must leave every file where it is, never moved aside and not put back.
    let hooksOff: string;
    const nothingTaken = (what: string, error: unknown): UndoResult => ({ left: wanted.map((w) => w.path), said: `nothing was taken back, because no ${what} could be made (${(error as Error).message}): ${ctx.names(wanted.map((w) => w.path))}` });
    // Resolved: git reads a relative path from the repository, Node from the daemon's own folder.
    try { hooksOff = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), "loom-nohooks-")); }
    catch (error) { return nothingTaken("temporary folder", error); }
    const dropHooksFolder = () => { try { fs.rmdirSync(hooksOff); } catch { /* the temp folder's own cleanup */ } };
    // Move aside what stands there. Each file is looked at again right before its own move.
    let undo: { dir: string; shown: string } | undefined;
    let number = 0;
    for (const e of wanted) {
      const was = note.before.get(e.path)!;
      const s = await lookAgain(raw, root, note.entries, e, now.get(e.path)!);
      if ((s.kind !== "file" && s.kind !== "link") || unchanged(was, s) || e.oldMode === GITLINK || e.newMode === GITLINK) continue;
      if (!afterSquash && !landed(e, s)) continue;
      try { undo ??= await newUndoFolder(ctx.strict, root); }
      catch (error) { dropHooksFolder(); return nothingTaken("folder to move the files into", error); }
      shown = undo.shown;
      const name = String(++number).padStart(4, "0");
      fs.appendFileSync(path.join(undo.dir, "list.txt"), `${name}\t${e.path}\t${s.id ?? "?"}\n`);
      const target = path.join(undo.dir, name);
      try { fs.renameSync(path.join(root, e.path), target); }
      catch { stuck.push(e.path); continue; }
      moved.push(e.path);
      let isLandings = false;
      try {
        const bytes = s.kind === "link" ? undefined : await bytesId(target, e.newId);
        // The same bytes as just before the move have the id they had then.
        const ids = s.kind === "link" ? { id: linkId(target, e.newId) }
          : bytes !== undefined && bytes === s.raw ? { id: s.id, raw: bytes }
          : { id: (await raw(["hash-object", `--path=${e.path}`, "--", target])).trim(), raw: bytes };
        isLandings = e.newMode !== ABSENT && isVersion(ids, e.newId);
      } catch { /* cannot tell: say it may be somebody's */ }
      if (!isLandings) notTheLandings.push(e.path);
    }
    // Folders the landing made, so that what HEAD has there fits again.
    for (const dir of [...note.noFolder].sort((a, b) => b.length - a.length)) {
      try { if (lstat(path.join(root, dir)) !== "absent" && kindAt(root, dir, note.entries) === "empty-folder") fs.rmdirSync(path.join(root, dir)); }
      catch { /* not empty, or in use */ }
    }
    for (const e of note.entries) {
      if (e.newMode === GITLINK && e.oldMode === ABSENT && kindAt(root, e.path, note.entries) === "empty-folder" && note.before.get(e.path)!.kind === "absent") {
        try { fs.rmdirSync(path.join(root, e.path)); } catch { /* left, and named below */ }
      }
    }

    const config = ["-c", `core.hooksPath=${hooksOff}`];
    const literal = (p: string) => `:(top,literal)${p}`;
    try {
      // Looked at again here: the moves above take a while, and an operation the owner opened meanwhile has
      // its own use for the index.
      opened = await ctx.openOperation();
      for (const group of opened === undefined ? chunks(wanted.filter((e) => staged.has(e.path))) : []) {
        try { await ctx.write(["reset", "-q", "HEAD", "--", ...group.map((e) => literal(e.path))], config); }
        catch (error) { stopped = error; if (fatal(error)) break; }
      }
      if (opened === undefined && !fatal(stopped)) {
        // Putting an entry back can drop its skip-worktree mark.
        for (const group of chunks(wanted.filter((e) => e.oldMode !== ABSENT && note.skipWorktree.has(e.path)).map((e) => e.path))) {
          try { await ctx.write(["update-index", "--skip-worktree", "--", ...group], config); }
          catch (error) { stopped = error; if (fatal(error)) break; }
        }
      }
      // Only from an index that is HEAD's again, or the landed content would be written back. Unread, it is taken to
      // be HEAD's only where no write failed.
      const still = opened === undefined && !fatal(stopped) ? await stagedLater() : undefined;
      if (opened === undefined && !fatal(stopped) && still === undefined) {
        untold = stopped === undefined ? "what is still staged could not be read; the files were put back from the index" : "what is still staged could not be read, so no file was put back";
      }
      if (opened === undefined && !fatal(stopped) && (still !== undefined || stopped === undefined)) {
        // Nothing is put where nothing was: an excluded or deleted file stays absent.
        const restore = wanted.filter((e) => e.oldMode !== ABSENT && !note.before.get(e.path)!.gone && !still?.has(e.path) && !stuck.includes(e.path)
          && ["absent", "below-file"].includes(kindAt(root, e.path, note.entries))).map((e) => e.path);
        for (const group of chunks(restore)) {
          // Without `-f` git refuses over a file that appeared meanwhile, and runs no hook. The disk says
          // below whether it worked.
          try { await ctx.write(["checkout-index", "--", ...group], config); }
          catch (error) { if (fatal(error)) { stopped = error; break; } }
        }
        for (const e of wanted) {
          if (note.before.get(e.path)!.kind === "empty-folder" && kindAt(root, e.path, note.entries) === "absent") fs.mkdirSync(path.join(root, e.path), { recursive: true });
        }
      }
    } finally {
      dropHooksFolder();
    }
  }

  const after = await look(raw, root, note.entries);
  const stillStaged = await stagedLater();
  const left = note.entries.filter((e) => {
    const was = note.before.get(e.path)!;
    const now = after.get(e.path)!;
    // A clean file that holds HEAD's version again is put back, whatever its line endings were before.
    const differs = !unchanged(was, now) && !(was.clean && holds(now, e.oldMode, e.oldId, note.modeCounts));
    return differs || (stillStaged ? stillStaged.has(e.path) && !note.stagedBefore.has(e.path) : wanted.includes(e));
  }).map((e) => e.path);

  const said: string[] = [];
  if (untold !== undefined) said.push(untold);
  if (stillStaged === undefined) said.push("what is staged afterwards could not be read, so every path taken back counts as left");
  if (opened !== undefined) said.push(`the index was not put back and nothing was restored: ${opened}`);
  if (moved.length > 0) {
    said.push(`${moved.length} file(s) were moved aside, not deleted, into ${shown} in the repository's git folder (list.txt there names them); a program that still has one open writes on into the moved copy`);
  }
  if (notTheLandings.length > 0) {
    said.push(`not the landing's version, so yours or changed by a hook${afterSquash ? " (a hook is the likely cause)" : ""}, and among the moved files: ${ctx.names(notTheLandings)}`);
  }
  if (stuck.length > 0) said.push(`could not be moved (in use, or on another drive): ${ctx.names(stuck)}`);
  if (left.length > 0) said.push(`left by this landing or changed since, Loom cannot tell: ${ctx.names(left)}`);
  if (note.unreadableName) said.push("a file name that is not UTF-8 is among the paths: Loom can neither check it nor take it back");
  if (said.length === 0 && wanted.length > 0) said.push("what git had already written was put back");
  const movedAside = notTheLandings.length === 0 ? undefined
    : `a file that may be the owner's was moved aside: ${ctx.names(notTheLandings)}, now in ${shown} in the repository's git folder. Tell the owner.`;
  return { left, said: said.join("; "), ...(movedAside ? { movedAside } : {}), ...(stopped === undefined ? {} : { stopped }) };
}

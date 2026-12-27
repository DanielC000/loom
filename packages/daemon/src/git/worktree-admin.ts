/**
 * What Loom reads of a linked worktree's git folder to know whether it cut the worktree sparse. Every file here is
 * worker-writable.
 *
 * @decision f6e67afa — never follow what a worktree's `.git` names before it is checked, never read bare.
 */
import fs from "node:fs";
import path from "node:path";
import { openRegularNoBlockSync, readBoundedRegularFileSync } from "../fs-bounded-read.js";
import { defaultTrustedMainRoot, parseGitdirPointerValue } from "./bounded.js";
import { readGitPointerFileSync, resolveGitDirsSync } from "./repo-lock.js";
import { askedMarkers, counted, plainlyOrdinary, type Answer, type Back, type Began, type Entry, type Led, type Names, type Picture } from "./review-verdict.js";

/** A file in the worktree's own git folder that says Loom cut it sparse. It goes when the full tree is back. */
export const SPARSE_MARKER = "loom-review-sparse";
/** A sparse-checkout file holds the patterns and one line per reviewed file put back; past this it is not read. */
export const SPARSE_FILE_MAX_BYTES = 1024 * 1024;

const caseFold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
const stripEol = (s: string): string => s.replace(/[\r\n]+$/, "");
const firstLine = (e: unknown): string => String((e as Error)?.message ?? e).split(/\r?\n/, 1)[0]!.slice(0, 300);
const isAbsent = (e: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");

/** `lstat`, so a link is never followed; null only when nothing is there. */
export function lstatOrNull(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); }
  catch (e) {
    if (isAbsent(e)) return null;
    throw e;
  }
}

/**
 * `<common git folder>/worktrees` of the canonical repository, read from disk. null means COULD NOT TELL (a failed
 * look, a refused pointer, a repository bound to a subfolder with no pin), never "there are none".
 */
export function adminRootOnDisk(repoPath: string): string | null {
  const dirs = resolveGitDirsSync(defaultTrustedMainRoot(repoPath));
  return dirs ? path.join(dirs.commonDir, "worktrees") : null;
}

/** The marker's whole text from the cut until a restore first writes its note. */
export const FRESH_CUT = "cut\n";
const RESTORING = "restoring\n";
/** The note lists the files a restore was writing: tens of thousands of long paths fit. */
const RESTORE_NOTE_MAX_BYTES = 16 * 1024 * 1024;

/** The read of the marker, or of the note beside it, itself failed: it may answer the next time. */
export class MarkerReadFailed extends Error {}

/**
 * What the marker says of an earlier restore: null, there was none (only the exact text of a fresh cut says so);
 * the files it was writing; or `"unfinished"` for any other text (empty, zero-filled, cut off), which names no
 * files. Throws when unreadable.
 */
export function restoreNote(marker: string): string[] | "unfinished" | null {
  const read = readBoundedRegularFileSync(marker, RESTORE_NOTE_MAX_BYTES);
  if (!read.ok) {
    const Kind = read.reason === "unreadable" || read.reason === "swapped" || read.reason === "absent" ? MarkerReadFailed : Error;
    throw new Kind(`Loom's marker file cannot be read (${read.reason})`);
  }
  if (read.text === FRESH_CUT) return null;
  if (read.text.startsWith(RESTORING)) {
    try {
      const listed: unknown = JSON.parse(read.text.slice(RESTORING.length));
      if (Array.isArray(listed)) return listed.filter((f): f is string => typeof f === "string");
    } catch { /* cut off */ }
  }
  return "unfinished";
}

/**
 * Does the marker say a restore began? Reads only the bytes it compares. `seen`: the marker was found there; where it
 * could not be looked for and the open finds nothing, there is none, and that is "no".
 */
function restoreBegan(marker: string, seen: boolean): Began {
  try {
    const opened = openRegularNoBlockSync(marker, { maxBytes: RESTORE_NOTE_MAX_BYTES });
    if (!opened.ok) return opened.reason === "absent" && !seen ? "no" : { unread: `Loom's marker file cannot be read (${opened.reason})` };
    try {
      const head = Buffer.alloc(FRESH_CUT.length + 1);
      let got = 0;
      for (let n = -1; n !== 0 && got < head.length; got += n) n = fs.readSync(opened.fd, head, got, head.length - got, got);
      return head.toString("utf8", 0, got) !== FRESH_CUT ? "yes" : "no";
    } finally {
      fs.closeSync(opened.fd);
    }
  } catch (e) {
    return { unread: `Loom's marker file cannot be read (${firstLine(e)})` };
  }
}

/**
 * Written beside the marker, flushed, and renamed over it: never half a note, and no link at the marker is written
 * through. false, with nothing written: the note would be too large to be read back.
 */
export function writeRestoreNote(marker: string, files: string[]): boolean {
  const text = `${RESTORING}${JSON.stringify(files)}`;
  if (Buffer.byteLength(text) > RESTORE_NOTE_MAX_BYTES) return false;
  const next = `${marker}.next`;
  try { fs.rmSync(next, { force: true }); }
  catch (e) { throw new MarkerReadFailed(`Loom's note beside its marker cannot be replaced (${firstLine(e)})`); }
  const fd = fs.openSync(next, "wx");
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(next, marker);
  return true;
}

/**
 * An entry's back-pointer, the `.git` file it names. "silent": it was read, or is not there, and says nothing (no text,
 * a control character as a power loss leaves, another kind of file). "failed": the read itself failed. A relative one
 * is relative to the git folder itself. Compared as text only: the value is never resolved on disk.
 */
function backPointer(entry: string): Back {
  const read = readGitPointerFileSync(path.join(entry, "gitdir"));
  if (!read.ok) return { read: read.reason === "unreadable" || read.reason === "swapped" ? "failed" : "silent" };
  const text = stripEol(read.text);
  // eslint-disable-next-line no-control-regex
  if (text === "" || /[\u0000-\u001f\u007f]/.test(text)) return { read: "silent" };
  return { read: "ok", target: path.resolve(entry, text) };
}

/** `realpath`; null: nothing is there. */
function realOrNull(p: string): string | null {
  try { return fs.realpathSync.native(p); }
  catch (e) {
    if (isAbsent(e)) return null;
    throw e;
  }
}

/**
 * Where a linked worktree's `.git` file leads: accepted only when it is one of THIS repository's worktree git folders.
 * A UNC value is refused before anything looks at it.
 */
function readLed(repoPath: string, worktreePath: string, root: string): Led {
  const no = (why: string): Led => ({ kind: "no", why });
  const unknown = (why: string): Led => ({ kind: "unknown", why: `its .git file could not be read (${why})` });
  try {
    const read = readGitPointerFileSync(path.join(worktreePath, ".git"));
    // "absent": it was there a moment ago (`takePicture` saw it), so this says nothing.
    if (!read.ok) return ["unreadable", "swapped", "absent"].includes(read.reason) ? unknown(read.reason) : no(`its .git file was refused (${read.reason})`);
    const text = stripEol(read.text);
    if (!text.startsWith("gitdir: ")) return no("its .git file names no git folder");
    const main = defaultTrustedMainRoot(repoPath);
    let uncRoot = main, unresolved: string | null = null;
    try { uncRoot = fs.realpathSync.native(main); } catch (e) { unresolved = firstLine(e); }
    const value = text.slice("gitdir: ".length);
    const parsed = parseGitdirPointerValue(value, worktreePath, uncRoot);
    // On a mapped drive only the main checkout's real path shows that a share's pointer is ours: without it, a refusal
    // for being on a share says nothing. Every other refusal is about the value itself.
    if (!parsed.ok) return unresolved !== null && / UNC path /.test(` ${parsed.why} `) ? unknown(unresolved) : no(`the git folder its .git file names ${parsed.why}`);
    const notOurs = "its .git file names a folder that is not one of this repository's worktree git folders";
    // The parent first, so that nothing at or below a folder elsewhere is looked at. `realpath` of that parent does
    // follow a link in it, to a share too (record 9300bb11 names the same residual).
    const parent = realOrNull(path.dirname(parsed.resolved));
    const ours = parent === null ? null : realOrNull(root);
    if (parent === null || ours === null || caseFold(parent) !== caseFold(ours)) return no(notOurs);
    const at = lstatOrNull(parsed.resolved);
    if (at === null) return { kind: "no", why: notOurs, missing: path.basename(parsed.resolved) };
    return at.isDirectory() ? { kind: "entry", gitDir: parsed.resolved } : no(notOurs);
  } catch (e) {
    return unknown(firstLine(e));
  }
}

/** The git folder a linked worktree's `.git` file names; throws with the reason where there is none. */
export function linkedGitDir(repoPath: string, worktreePath: string, root: string): string {
  const led = readLed(repoPath, worktreePath, root);
  if (led.kind !== "entry") throw new Error(led.why);
  return led.gitDir;
}

/** Is `<git folder>/info` something other than a plain folder, so that nothing below it may be opened? */
export function infoIsNotAFolder(gitDir: string): boolean {
  const info = lstatOrNull(path.join(gitDir, "info"));
  return info !== null && !info.isDirectory();
}

/**
 * The one picture a judgement is made of: each fact is read once, and only here. Never throws: what cannot be told says
 * so in its own field. Nothing outside the repository's git folder is read but the folder's own `.git`, its parent's
 * real path, and an `lstat` of a folder right beside it that an entry names. Where no entry is marked, nothing of the
 * folder is read (`notice` asks for it all the same: a sparse checkout without a marker is told too).
 *
 * @decision f6e67afa — one judgement reads the disk once: never re-read a fact of this picture to decide on it.
 */
export function takePicture(repoPath: string, worktreePath: string, root: string, opts: { notice?: boolean } = {}): Picture {
  const picture: Picture = { root, worktreePath, entries: [], dotGit: "file", led: null, gone: "no", began: new Map() };
  let found: Array<{ path: string; marked: Answer }>;
  try {
    found = !lstatOrNull(root)?.isDirectory() ? [] : fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const entry = path.join(root, d.name);
        let marked: Answer;
        try { marked = lstatOrNull(path.join(entry, SPARSE_MARKER)) !== null ? "yes" : "no"; }
        catch { marked = "unknown"; }
        return { path: entry, marked };
      });
  } catch (e) {
    return { ...picture, unlisted: firstLine(e) };
  }

  // git writes the real path; Loom may spell its own through a link or a short name. Only the PARENT is resolved: the
  // folder itself is the worker's. Where it cannot be resolved, a same-named folder is "could not tell".
  let parent: { real: string | null } | undefined;
  const realParent = (): string | null => {
    if (!parent) {
      try { parent = { real: fs.realpathSync.native(path.dirname(worktreePath)) }; }
      catch { parent = { real: null }; }
    }
    return parent.real;
  };
  const is = (target: string, folder: string): boolean => caseFold(target) === caseFold(path.resolve(folder, ".git"));
  const names = (back: Back): Names => {
    if (back.read !== "ok") return back.read;
    if (is(back.target, worktreePath)) return "yes";
    // @decision f6e67afa — the name before the parent: another name is "no" with no real path, or a parent that never
    // resolves makes every other worktree of the repository "uncompared" and refuses ordinary folders for good.
    const named = path.join(path.basename(path.resolve(worktreePath)), ".git");
    if (caseFold(path.join(path.basename(path.dirname(back.target)), path.basename(back.target))) !== caseFold(named)) return "no";
    const real = realParent();
    if (real === null) return "uncompared";
    return is(back.target, path.join(real, path.basename(worktreePath))) ? "yes" : "no";
  };
  const read = new Map<string, Entry>();
  const entryOf = (e: { path: string; marked: Answer }): Entry => {
    let got = read.get(e.path);
    if (!got) {
      const back = backPointer(e.path);
      read.set(e.path, (got = { ...e, back, names: names(back) }));
    }
    return got;
  };
  // In the listing's order, whatever was read first.
  const inOrder = (): Entry[] => found.flatMap((e) => read.get(e.path) ?? []);
  for (const e of found) if (e.marked !== "no") entryOf(e);
  picture.entries = inOrder();
  if (counted(picture).length === 0 && !opts.notice) return picture;

  try {
    const link = lstatOrNull(path.join(worktreePath, ".git"));
    picture.dotGit = link === null ? "none" : link.isDirectory() ? "directory" : "file";
    if (picture.dotGit === "file") picture.led = readLed(repoPath, worktreePath, root);
  } catch (e) {
    picture.dotGit = "unknown";
    picture.led = { kind: "unknown", why: `its .git file could not be read (${firstLine(e)})` };
  }
  // The picture takes some milliseconds, and a spawn beside it cuts and prunes entries. `.git` naming an entry the
  // listing did not have, or one that had it and is gone, is two moments in one picture: it says nothing.
  const listedAs = (name: string) => found.find((e) => caseFold(path.basename(e.path)) === caseFold(name));
  const at = picture.led;
  if ((at?.kind === "entry" && !listedAs(path.basename(at.gitDir))) || (at?.kind === "no" && at.missing !== undefined && listedAs(at.missing))) {
    picture.led = { kind: "unknown", why: "what its .git file names changed while Loom looked" };
  }
  const { led } = picture;
  const ledOf = led?.kind === "entry" ? listedAs(path.basename(led.gitDir)) : undefined;
  if (ledOf) entryOf(ledOf);
  picture.entries = inOrder();

  if (counted(picture).length > 0 && !plainlyOrdinary(picture)) {
    for (const e of found) entryOf(e);
    picture.entries = inOrder();
    const own = ledOf ? entryOf(ledOf) : undefined;
    if (own?.names === "no" && own.back.read === "ok") picture.gone = goneBeside(own.back.target, worktreePath, realParent);
  }
  const seen = (entry: string): boolean => read.get(entry)?.marked === "yes";
  for (const entry of askedMarkers(picture)) picture.began.set(entry, restoreBegan(path.join(entry, SPARSE_MARKER), seen(entry)));

  if (opts.notice && led?.kind === "entry") {
    try { picture.sparseFile = infoIsNotAFolder(led.gitDir) || lstatOrNull(path.join(led.gitDir, "info", "sparse-checkout")) ? "yes" : "no"; }
    catch (e) { picture.sparseFile = "unknown"; picture.sparseFileWhy = firstLine(e); }
  }
  return picture;
}

/**
 * Is the folder a back-pointer names gone? Only right beside `worktreePath` is it looked at, and only by `lstat`: the
 * value is a worker's to write. Elsewhere, or anything but ENOENT, it counts as standing.
 */
function goneBeside(target: string, worktreePath: string, realParent: () => string | null): Answer {
  const folder = path.basename(target) === ".git" ? path.dirname(target) : target;
  const beside = (p: string): boolean => caseFold(p) === caseFold(path.dirname(folder));
  if (!beside(path.dirname(worktreePath))) {
    const real = realParent();
    if (real === null) return "unknown";
    if (!beside(real)) return "no";
  }
  try { fs.lstatSync(folder); return "no"; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? "yes" : "unknown"; }
}

/** The `!` patterns of the folder's sparse-checkout file, as written there; [] when it cannot be read safely. */
export function sparsePatterns(gitDir: string): string[] {
  if (infoIsNotAFolder(gitDir)) return [];
  const read = readBoundedRegularFileSync(path.join(gitDir, "info", "sparse-checkout"), SPARSE_FILE_MAX_BYTES);
  return read.ok ? read.text.split(/\r?\n/).filter((l) => l.startsWith("!")).map((l) => l.slice(1)) : [];
}

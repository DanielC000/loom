/**
 * Loom's own copy of the tracked edits a re-cut is about to discard, in the project's work dir. It reads files with
 * `fs` (no filter, hook or line-end conversion runs) and staged blobs as bytes. A copy is complete when it holds
 * `manifest.json` and no {@link INCOMPLETE_MARK}; only a complete one is ever named or counted.
 *
 * @decision 4c31cc0a — anything that cannot be copied and read back throws, and the caller must not reset. Nothing
 * here deletes a complete copy.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { O_NOFOLLOW_IF_POSIX, O_NONBLOCK_IF_POSIX } from "../fs-bounded-read.js";
import type { StatusEntry, RawGit } from "./forward-preflight.js";
import { showName } from "./reuse-look.js";

export const RECUT_COPY_MAX_BYTES = 100 * 1024 * 1024;
export const RECUT_COPY_MAX_FILES = 2_000;
export const RECUT_COPIES_PER_CARD = 20;
export const RECUT_COPY_TIMEOUT_MS = 120_000;
export const RECUT_COPIES_DIR = "recut-copies";
export const INCOMPLETE_MARK = "INCOMPLETE";

const GITLINK_MODE = "160000";
/** A copy folder's name as {@link saveRecutCopy} makes it: the UTC time, then `mkdtemp`'s six characters. */
const COPY_NAME = /^\d{8}T\d{9}Z-[A-Za-z0-9]{6}$/;
const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;

export interface RecutCopyLimits { bytes: number; files: number; copies: number; timeoutMs: number }

export const RECUT_COPY_LIMITS: RecutCopyLimits = {
  bytes: RECUT_COPY_MAX_BYTES, files: RECUT_COPY_MAX_FILES, copies: RECUT_COPIES_PER_CARD, timeoutMs: RECUT_COPY_TIMEOUT_MS,
};

export interface RecutCopyPlace {
  /** The projects work root; every folder below it must be a real one. */
  root: string;
  projectId: string;
  cardKey: string;
}

export interface RecutCopyInput extends RecutCopyPlace {
  worktreePath: string;
  branch: string;
  head: string;
  mainSha: string;
  /** Every path the reset would revert. */
  paths: readonly string[];
  /** `git status --porcelain -z`, tracked entries, read now. */
  readStatus: () => Promise<readonly StatusEntry[]>;
  raw: RawGit;
  /** The bytes of these blobs, in this order; rejects when they are longer than `maxBytes` together. */
  readBlobs: (shas: readonly string[], maxBytes: number) => Promise<Buffer[]>;
  limits?: RecutCopyLimits;
}

/** The card's complete copies: how many, and the folder they stand in side by side. */
export interface RecutCopies { count: number; folder: string }

export interface SavedRecutCopy {
  dir: string;
  /** Throws unless the status, the index and every copied path are as they were when the copy was read back. */
  unchanged: () => Promise<void>;
}

/**
 * What a worker and a manager are told about the copies: folders only, never what is in them.
 *
 * @decision 4c31cc0a — never call one copy the newest: an equal older one is named again instead of a new one.
 */
export function recutCopiesText(copies: RecutCopies | undefined, thisStart?: string): string {
  if (thisStart === undefined && copies === undefined) return "";
  const many = copies && copies.count > 1;
  const lead = thisStart
    ? `Loom saved what this reset discarded in \`${thisStart}\`.` + (many ? ` This card has ${copies.count} saved copies, side by side in \`${copies.folder}\`.` : "")
    : `Loom has ${copies!.count} saved ${many ? "copies" : "copy"} of this card's uncommitted edits, made before re-cuts, in \`${copies!.folder}\`.` +
      (many ? " The last edits may be in any of them: a copy equal to an earlier one is not made again." : "");
  return `${lead} In a copy, \`files/\` holds what was on disk and \`manifest.json\` lists every path. Look and compare; never copy a file back blindly, main has moved on.`;
}

interface IndexEntry { path: string; mode: string; sha: string; stage: string }
interface Saved { path: string; status: string; kind: "file" | "deleted" | "submodule"; mode?: string; sha256?: string; index: IndexEntry[] }

const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

async function lstatOrNull(p: string): Promise<fs.Stats | null> {
  try { return await fs.promises.lstat(p); }
  catch (e) {
    if (codeOf(e) === "ENOENT") return null;
    throw e;
  }
}

/**
 * The parts of a git path, refused unless this platform reads each as one folder or file name. Every read in the
 * worktree and every write below a copy goes through here.
 */
function safeParts(name: string): string[] {
  const parts = name.split("/");
  const bad = (p: string): boolean => p === "" || p === "." || p === ".." || (process.platform === "win32" && /[\\:]/.test(p));
  if (name.includes("\uFFFD") || parts.some(bad)) throw new Error(`the name ${showName(name, true)} cannot be read as it is on disk`);
  return parts;
}

/** Where `name` stands below `dir`; never at or above it. */
function below(dir: string, name: string): string {
  const target = path.resolve(dir, ...safeParts(name));
  if (!target.startsWith(path.resolve(dir) + path.sep)) throw new Error(`the name ${showName(name, true)} leads out of the copy`);
  return target;
}

/** The card's folder of copies, or undefined when `create` is false and there is none. Throws on a link or a file. */
async function cardDir(place: RecutCopyPlace, create: boolean): Promise<string | undefined> {
  let dir = place.root;
  if (create) await fs.promises.mkdir(dir, { recursive: true });
  for (const name of [place.projectId, RECUT_COPIES_DIR, place.cardKey]) {
    dir = path.join(dir, name);
    if (create) {
      try { await fs.promises.mkdir(dir); }
      catch (e) { if (codeOf(e) !== "EEXIST") throw e; }
    }
    const st = await lstatOrNull(dir);
    if (st === null) return undefined;
    // A link here (a junction reads as one) would put the copy, and what it holds, wherever the link points.
    if (!st.isDirectory()) throw new Error(`${dir} is not a real folder`);
  }
  return dir;
}

/**
 * Oldest first. The folder is writable by workers, and its names go into prompts: only a name of Loom's own form
 * counts.
 */
async function completeCopies(dir: string): Promise<string[]> {
  const complete: string[] = [];
  for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !COPY_NAME.test(entry.name)) continue;
    const at = path.join(dir, entry.name);
    if ((await lstatOrNull(path.join(at, "manifest.json")))?.isFile() && (await lstatOrNull(path.join(at, INCOMPLETE_MARK))) === null) complete.push(at);
  }
  return complete.sort();
}

/** The complete copies this card's starts left. Never throws: undefined also when they cannot be listed. */
export async function listRecutCopies(place: RecutCopyPlace): Promise<RecutCopies | undefined> {
  try {
    const dir = await cardDir(place, false);
    const all = dir ? await completeCopies(dir) : [];
    return all.length > 0 ? { count: all.length, folder: dir! } : undefined;
  } catch {
    return undefined;
  }
}

/** The bytes of an ordinary file; a link, FIFO or anything else is refused before it is read. */
async function readOrdinary(file: string, maxBytes: number): Promise<Buffer> {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | O_NOFOLLOW_IF_POSIX | O_NONBLOCK_IF_POSIX);
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error(`${showName(file)} is not an ordinary file`);
    if (st.size > maxBytes) throw new Error(`${showName(file)} grew past the size limit`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** The one way a file is written below a copy. */
async function writeNew(dir: string, name: string, body: Buffer | string): Promise<void> {
  const file = below(dir, name);
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const handle = await fs.promises.open(file, "wx", 0o600);
  try {
    await handle.writeFile(body);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * What stands at a tracked path: nothing followed. A parent that is not a folder is refused, except a file at one of
 * `replaced` (a folder the worker turned into that file): then nothing is there.
 */
async function onDisk(dir: string, name: string, replaced?: ReadonlySet<string>): Promise<fs.Stats | null> {
  const parts = safeParts(name);
  let at = dir;
  for (let i = 0; i < parts.length - 1; i++) {
    at = path.join(at, parts[i]!);
    const st = await lstatOrNull(at);
    if (st === null) return null;
    if (st.isDirectory()) continue;
    const prefix = parts.slice(0, i + 1).join("/");
    if (st.isFile() && replaced?.has(prefix)) return null;
    throw new Error(`${showName(prefix, true)} stands where a folder belongs`);
  }
  return lstatOrNull(path.join(at, parts[parts.length - 1]!));
}

/** Every name below `dir` is listed exactly as written: Windows merges `A` with `a`. */
async function assertOwnNames(dir: string, files: readonly string[]): Promise<void> {
  const listed = new Map<string, Set<string>>();
  for (const file of files) {
    let at = dir;
    for (const part of file.split("/")) {
      let names = listed.get(at);
      if (!names) listed.set(at, names = new Set(await fs.promises.readdir(at)));
      if (!names.has(part)) throw new Error(`${showName(file, true)} cannot be written under its own name here`);
      at = path.join(at, part);
    }
  }
}

const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

async function indexOf(raw: RawGit, wanted: ReadonlySet<string>): Promise<IndexEntry[]> {
  const entries: IndexEntry[] = [];
  for (const rec of (await raw(["ls-files", "-s", "-z"])).split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const name = rec.slice(tab + 1);
    if (!wanted.has(name)) continue;
    const [mode, sha, stage] = rec.slice(0, tab).split(" ");
    entries.push({ path: name, mode: mode!, sha: sha!, stage: stage! });
  }
  return entries;
}

/** Every object HEAD's tree names. The branch keeps HEAD, so these need no copy. */
async function heldByHead(raw: RawGit): Promise<Set<string>> {
  const held = new Set<string>();
  for (const rec of (await raw(["ls-tree", "-r", "-z", "--full-tree", "HEAD"])).split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab > 0) held.add(rec.slice(0, tab).split(" ")[2]!);
  }
  return held;
}

const blobId = (body: Buffer, like: string): string =>
  createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${body.length}\0`).update(body).digest("hex");

const sha256 = (body: Buffer): string => createHash("sha256").update(body).digest("hex");

/** Where a staged blob goes inside the copy. */
const stagedName = (e: IndexEntry): string => `${e.stage === "0" ? "index" : `stage${e.stage}`}/${e.path}`;

const fingerprint = (status: readonly StatusEntry[], index: readonly IndexEntry[]): string =>
  JSON.stringify([status.filter((e) => !e.untracked).map((e) => [e.status, e.path, e.oldPath ?? ""]), index.map((e) => [e.path, e.mode, e.sha, e.stage])]);

const statMark = (st: fs.Stats | null): string => (st === null ? "" : st.isDirectory() ? "folder" : `${st.isFile()} ${st.size} ${st.mtimeMs} ${st.ctimeMs} ${st.ino}`);

/** Does the copy at `dir` hold exactly this? Read back, not taken from its manifest; anything unreadable is no. */
async function holds(dir: string, saved: readonly Saved[], files: ReadonlyMap<string, Buffer>, maxBytes: number): Promise<boolean> {
  try {
    const manifest = JSON.parse((await readOrdinary(path.join(dir, "manifest.json"), MANIFEST_MAX_BYTES)).toString("utf8")) as { paths?: unknown };
    if (JSON.stringify(manifest.paths) !== JSON.stringify(saved)) return false;
    for (const [name, body] of files) {
      if (!(await onDisk(dir, name))?.isFile() || !(await readOrdinary(below(dir, name), maxBytes)).equals(body)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Write the copy (or take one that holds the same) and read it back against the disk. Throws, saying why. */
export async function saveRecutCopy(input: RecutCopyInput): Promise<SavedRecutCopy> {
  const limits = input.limits ?? RECUT_COPY_LIMITS;
  const deadline = Date.now() + limits.timeoutMs;
  const tooLong = () => new Error(`the copy took longer than ${limits.timeoutMs / 1000} seconds`);
  const inTime = () => {
    if (Date.now() > deadline) throw tooLong();
  };
  let timer: NodeJS.Timeout | undefined;
  // A file system that never answers cannot be cancelled; the copy it leaves stays marked incomplete.
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(tooLong()), limits.timeoutMs);
  });
  try {
    return await Promise.race([copy(input, limits, inTime), expiry]);
  } finally {
    clearTimeout(timer);
  }
}

async function copy(input: RecutCopyInput, limits: RecutCopyLimits, inTime: () => void): Promise<SavedRecutCopy> {
  const { worktreePath, paths, raw } = input;
  if (paths.length > limits.files) throw new Error(`${paths.length} files would be discarded, over the limit of ${limits.files} files in one copy`);
  for (const name of paths) safeParts(name);
  const wanted = new Set(paths);
  const status = await input.readStatus();
  const index = await indexOf(raw, wanted);

  const codes = new Map<string, string>();
  const gone = new Set<string>();
  for (const e of status) {
    if (e.untracked) continue;
    codes.set(e.path, e.status);
    if (e.status.includes("D")) gone.add(e.path);
    if (e.oldPath) { codes.set(e.oldPath, e.status); gone.add(e.oldPath); }
  }
  const look = (name: string) => onDisk(worktreePath, name, gone.has(name) ? wanted : undefined);

  const saved: Saved[] = [];
  let total = 0;
  const overBytes = () => new Error(`the files to save are ${mb(total)} or more, over the limit of ${mb(limits.bytes)} in one copy`);
  for (const name of paths) {
    inTime();
    const staged = index.filter((e) => e.path === name);
    const st = await look(name);
    const entry: Saved = { path: name, status: codes.get(name) ?? "", kind: "file", index: staged };
    if (st === null) {
      if (!gone.has(name)) throw new Error(`${showName(name, true)} was not found, though git does not report it deleted`);
      entry.kind = "deleted";
    } else if (st.isFile()) {
      total += st.size;
      entry.mode = (st.mode & 0o777).toString(8);
    } else if (st.isDirectory() && staged.some((e) => e.mode === GITLINK_MODE)) {
      entry.kind = "submodule";
    } else if (st.isDirectory() && gone.has(name)) {
      // Git reports the file deleted. What the folder holds is the re-cut's in-the-way check's to judge, not a copy's.
      entry.kind = "deleted";
    } else {
      throw new Error(`${showName(name, true)} is not an ordinary file (${st.isSymbolicLink() ? "a link" : st.isDirectory() ? "a folder" : "a special file"})`);
    }
    saved.push(entry);
  }
  if (total > limits.bytes) throw overBytes();

  // Everything to be written, by its name in the copy.
  const files = new Map<string, Buffer>();
  const held = await heldByHead(raw);
  const wantedBlobs: { name: string; sha: string }[] = [];
  for (const entry of saved) {
    inTime();
    let disk: Buffer | undefined;
    if (entry.kind === "file") {
      disk = await readOrdinary(below(worktreePath, entry.path), limits.bytes);
      entry.sha256 = sha256(disk);
      files.set(`files/${entry.path}`, disk);
    }
    // `git add -N` has no staged content: its index entry names the empty blob.
    if (entry.status === " A") continue;
    for (const e of entry.index) {
      if (e.mode === GITLINK_MODE || held.has(e.sha) || (disk && blobId(disk, e.sha) === e.sha)) continue;
      wantedBlobs.push({ name: stagedName(e), sha: e.sha });
    }
  }
  if (wantedBlobs.length > 0) {
    const bodies = await input.readBlobs(wantedBlobs.map((b) => b.sha), limits.bytes);
    wantedBlobs.forEach((b, i) => {
      const body = bodies[i]!;
      total += body.length;
      if (total > limits.bytes) throw overBytes();
      files.set(b.name, body);
    });
  }

  const parent = (await cardDir(input, true))!;
  const earlier = await completeCopies(parent);
  // Any of them, newest first: names that differ only in case alternate between two contents at every start.
  let reused: string | undefined;
  for (const candidate of [...earlier].reverse()) {
    inTime();
    if (await holds(candidate, saved, files, limits.bytes)) { reused = candidate; break; }
  }
  if (reused === undefined && earlier.length >= limits.copies) {
    throw new Error(`this card already has ${earlier.length} copies, the limit is ${limits.copies}; they are in ${parent}`);
  }
  const dir = reused ?? await fs.promises.mkdtemp(path.join(parent, `${new Date().toISOString().replace(/[-:.]/g, "")}-`));
  try {
    if (reused === undefined) {
      await writeNew(dir, INCOMPLETE_MARK, "This copy was not finished. Do not rely on it.\n");
      for (const [name, body] of files) {
        inTime();
        await writeNew(dir, name, body);
      }
      await assertOwnNames(dir, [...files.keys()]);
      const manifest = {
        madeAt: new Date().toISOString(), branch: input.branch, head: input.head, resetTo: input.mainSha,
        howToRead: "files/ holds what was on disk, index/ and stage1..3/ what was staged and differs from it. A staged id with no file there is in HEAD (`git cat-file -p <sha>`). A path without a file in files/ was deleted or is a submodule.",
        paths: saved,
      };
      await writeNew(dir, "manifest.json.tmp", `${JSON.stringify(manifest, null, 2)}\n`);
      await fs.promises.rename(path.join(dir, "manifest.json.tmp"), path.join(dir, "manifest.json"));
    }

    // Read everything back, against the disk as it is now: a file saved meanwhile stops the reset.
    const changed = () => new Error("the worktree changed while it was being copied");
    const marks = new Map<string, string>();
    const before = fingerprint(status, index);
    if (fingerprint(await input.readStatus(), await indexOf(raw, wanted)) !== before) throw changed();
    for (const entry of saved) {
      inTime();
      const st = await look(entry.path);
      marks.set(entry.path, statMark(st));
      if (entry.kind === "deleted") {
        if (st !== null && !st.isDirectory()) throw changed();
      } else if (entry.kind === "file") {
        if (!st?.isFile()) throw changed();
        const now = await readOrdinary(below(worktreePath, entry.path), limits.bytes);
        const copied = await readOrdinary(below(dir, `files/${entry.path}`), limits.bytes);
        if (!now.equals(copied)) throw changed();
      }
    }
    for (const b of wantedBlobs) {
      inTime();
      if (blobId(await readOrdinary(below(dir, b.name), limits.bytes), b.sha) !== b.sha) throw new Error(`${showName(b.name, true)} did not read back as it was written`);
    }
    inTime();
    if (reused === undefined) await fs.promises.unlink(path.join(dir, INCOMPLETE_MARK));
    const unchanged = async (): Promise<void> => {
      if (fingerprint(await input.readStatus(), await indexOf(raw, wanted)) !== before) throw changed();
      for (const entry of saved) if (statMark(await look(entry.path)) !== marks.get(entry.path)) throw changed();
    };
    return { dir, unchanged };
  } catch (e) {
    // Only a folder made just now. If it will not go, its mark says what it is.
    if (reused === undefined) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

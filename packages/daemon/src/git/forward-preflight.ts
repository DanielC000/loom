/**
 * The read-only checks that must pass before Loom changes a worker's worktree by merging main into it, or by
 * re-cutting it (`reset --hard`). Nothing here writes to the worktree or its index.
 *
 * @decision 6e50f704 — `git merge` and `reset --hard` destroy uncommitted, ignored and nested-repo content
 * without saying so: never call either on a worker's worktree without these checks.
 */
import fs from "node:fs";
import path from "node:path";
import { GitUnansweredError } from "./bounded.js";
import { DOCTRINE_REWRITTEN_PLACES } from "../pty/claude-doctrine.js";
import { neutraliseOneLineText, sliceByCodePoints } from "../sessions/current-plan.js";
import { bashNames, COPY_HOW, holdsUnseen, MAX_COPIED, MOVE_HOW, SHELL_NAME_FACT, showUnseen } from "./shell-name.js";

/** A bounded `git` call in ONE directory: resolves stdout, rejects on a git error. */
export type RawGit = (args: string[]) => Promise<string>;

export type InTheWayKind = "link" | "nested-repo" | "ignored-file" | "ignored-directory" | "untracked" | "modified" | "unreadable" | "empty-folder" | "odd-name" | "marked";
export interface InTheWay { path: string; kind: InTheWayKind }

/** What a write does to one path: its mode before (`000000` = not tracked) and after (`000000` = removed). */
export interface PlannedChange { path: string; oldMode: string; newMode: string; newSha?: string }

const ABSENT_MODE = "000000";
const LINK_MODE = "120000";
const GITLINK_MODE = "160000";
/** Cap on the entries looked at inside one directory that is in the way; over it the directory counts as occupied. */
const DIRECTORY_SCAN_MAX_ENTRIES = 10_000;
/** What a byte that is not UTF-8 is decoded to: such a name cannot be looked up again. */
const UNDECODABLE = "\uFFFD";
/** Said wherever we ask someone to restore, discard or delete a file in a worktree. */
export const LINK_CHECK_FACT =
  "Before you restore, discard or delete a file, check that neither it nor a folder above it is a link: a link itself is removed, never what it points at. " +
  "Also check that no folder stands where the file belongs: restoring the file deletes everything in that folder, so move the folder away first.";
/**
 * The only merge of main a text names: by the sha that was looked at, never a branch name that can move on.
 * @decision 6e50f704 — without the flag git guesses directory renames and writes at paths nobody looked at.
 */
export const handMerge = (sha: string): string =>
  `\`git -c merge.directoryRenames=false merge ${sha}\` (merge exactly this commit; if main has moved on, Loom brings the rest later)`;
/** A file added with `git add -N` cannot be committed once removed, so "commit or remove it" alone repeats for ever. */
export const INTENT_TO_ADD_FACT =
  "A file that was only marked to be added (`git add -N`) and is not wanted: move it out, then `git --literal-pathspecs rm --cached -- '<name>'`, in Git Bash, not PowerShell (touches only the index).";
/** Paths looked at between two turns of the event loop. */
const SCAN_YIELD_EVERY = 200;
/** Paths named in one refusal or notice, and the characters kept of each. */
export const BLOCK_MAX_PATHS = 20;
const BLOCK_MAX_PATH_CHARS = 160;

/** `diff --raw -z` output as changes. */
function parseRawDiff(out: string): PlannedChange[] {
  const fields = out.split("\0");
  const changes: PlannedChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, , newSha] = fields[i]!.replace(/^:/, "").split(" ");
    changes.push({ path: fields[i + 1]!, oldMode: oldMode!, newMode: newMode!, newSha });
  }
  return changes;
}

// `--ignore-submodules=none` is load-bearing: `diff.ignoreSubmodules` or a `.gitmodules` entry would leave a
// submodule change, and what it overwrites, out of the list.
const RAW_DIFF = ["diff", "--raw", "--no-color", "--no-renames", "--no-abbrev", "-z", "--ignore-submodules=none"];

/**
 * A diff that listed nothing must be between equal trees.
 *
 * @decision ba4a3a35 — an empty list between trees that differ is no answer, never "writes nothing".
 */
export async function assertNothingDiffers(raw: RawGit, from: string, to: string): Promise<void> {
  const tree = async (rev: string) => (await raw(["rev-parse", "--verify", "--end-of-options", `${rev}^{tree}`])).trim();
  const [a, b] = [await tree(from), await tree(to)];
  if (!a || a !== b) throw new GitUnansweredError("what turning one tree into the other writes");
}

/** What turning tree `from` into tree `to` writes. */
export async function plannedChanges(raw: RawGit, from: string, to: string): Promise<PlannedChange[]> {
  const changes = parseRawDiff(await raw([...RAW_DIFF, "--end-of-options", from, to]));
  if (changes.length === 0) await assertNothingDiffers(raw, from, to);
  return changes;
}

/** One `status --porcelain -z` entry, as far as {@link resetChanges} needs it. */
export interface StatusEntry { status: string; path: string; oldPath?: string; untracked: boolean }

/**
 * Every path `reset --hard <to>` writes, removes or restores: where the index differs from `to`, and every
 * tracked path `status` reports as changed on disk (restored whether or not main moved).
 */
export async function resetChanges(raw: RawGit, to: string, status: readonly StatusEntry[]): Promise<PlannedChange[]> {
  const changes = parseRawDiff(await raw([...RAW_DIFF, "--cached", "-R", "--end-of-options", to]));
  const listed = new Set(changes.map((c) => c.path));
  const onDisk = status.filter((e) => !e.untracked && e.status[1] !== " ")
    .flatMap((e) => (e.oldPath ? [e.oldPath, e.path] : [e.path])).filter((p) => !listed.has(p));
  if (onDisk.length === 0) return changes;
  const modes = await indexModes(raw);
  for (const p of new Set(onDisk)) {
    const mode = modes.get(p) ?? ABSENT_MODE;
    changes.push({ path: p, oldMode: mode, newMode: mode });
  }
  return changes;
}

/**
 * What git says it ignores in {@link DOCTRINE_REWRITTEN_PLACES}; a folder ends in `/` and covers what is below it.
 *
 * @decision 6e50f704 — nothing there is Loom's to lose unless git positively calls it ignored: `status` and
 * `ls-files` are both silent inside an uninitialised submodule's folder. A read that fails means no write.
 */
export async function ignoredInLoomPlaces(raw: RawGit): Promise<string[]> {
  return (await raw(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", ...DOCTRINE_REWRITTEN_PLACES])).split("\0").filter(Boolean);
}

/**
 * Submodules (index column blank, so nothing staged) whose folder `reset --hard` leaves as it is: edits and
 * commits inside them survive it.
 */
export async function submodulesKeptByReset(raw: RawGit): Promise<Set<string>> {
  return submodulesWithUnstaged(raw, () => true);
}

/** Index flags that make `git status` lie about a file: assume-unchanged (lowercase tag) and skip-worktree. */
export async function hiddenIndexEntries(raw: RawGit): Promise<{ assumeUnchanged: string[]; skipWorktree: Set<string> }> {
  const assumeUnchanged: string[] = [];
  const skipWorktree = new Set<string>();
  for (const rec of (await raw(["ls-files", "-v", "-z"])).split("\0")) {
    if (rec.length < 3) continue;
    const tag = rec[0]!;
    const file = rec.slice(2);
    if (tag === "S" || tag === "s") skipWorktree.add(file);
    if (tag !== tag.toUpperCase()) assumeUnchanged.push(file);
  }
  return { assumeUnchanged, skipWorktree };
}

/**
 * Submodules whose only change is INSIDE them (modified or untracked content): the recorded commit is the same
 * and nothing is staged. A merge leaves such content alone unless it writes at the submodule's path.
 */
export async function submodulesChangedInside(raw: RawGit): Promise<Set<string>> {
  return submodulesWithUnstaged(raw, (commitMoved) => !commitMoved);
}

/** The submodules with nothing staged that `status` reports, filtered by whether the checked-out commit moved. */
async function submodulesWithUnstaged(raw: RawGit, want: (commitMoved: boolean) => boolean): Promise<Set<string>> {
  const fields = (await raw(["status", "--porcelain=v2", "-z", "--untracked-files=normal", "--ignore-submodules=none"])).split("\0");
  const out = new Set<string>();
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i]!;
    if (rec.startsWith("2 ")) { i++; continue; } // a rename is staged, and carries its old path as one more field
    if (!rec.startsWith("1 ")) continue;
    // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>; <sub> is `S<c><m><u>` for a submodule, c = commit moved.
    const parts = rec.split(" ");
    if (parts[1]?.[0] === "." && parts[2]?.[0] === "S" && want(parts[2][1] !== ".")) out.add(parts.slice(8).join(" "));
  }
  return out;
}

const lstat = (p: string): fs.Stats | null | "unknown" => {
  try { return fs.lstatSync(p); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : "unknown";
  }
};

type FolderKind = "nested-repo" | "ignored-directory" | "untracked" | "unreadable";

/**
 * Could `name` be the file whose name reads as `pattern`, where each run of U+FFFD stands for any characters,
 * none included? Everything else is literal.
 *
 * @decision 6e50f704 — do not imitate git's conversion of such a byte (it differs per byte and system), and keep
 * this linear: a backtracking pattern over several runs stalls the daemon for minutes.
 */
export function fitsUnreadableName(name: string, pattern: string): boolean {
  const literal = pattern.split(/\uFFFD+/);
  if (literal.length === 1) return name === pattern;
  const first = literal[0]!;
  const last = literal[literal.length - 1]!;
  const end = name.length - last.length;
  let at = first.length;
  if (at > end || !name.startsWith(first) || !name.endsWith(last)) return false;
  for (let i = 1; i < literal.length - 1; i++) {
    const found = name.indexOf(literal[i]!, at);
    if (found < 0 || found + literal[i]!.length > end) return false;
    at = found + literal[i]!.length;
  }
  return true;
}

/**
 * What the index holds, for a look that lists only what no commit holds. A marked entry is not held: an edit to it
 * shows in no status.
 */
export interface HeldEntries {
  /** The index's mode per tracked path. */
  modes: ReadonlyMap<string, string>;
  /** Assume-unchanged or skip-worktree. */
  marked: ReadonlySet<string>;
  /** Tracked paths `status` reports as changed. */
  reported: ReadonlySet<string>;
}

/** How the index holds what stands at `p` (a file, or a link); `name` is the path as git knows it. */
type HeldLookup = (p: string, isLink: boolean) => { how: "held" | "marked" | "no"; name: string };

/**
 * A tracked file is held however it was changed: that is visible work. A link is held only while `status` vouches
 * for it.
 *
 * @decision 6e50f704 — compared as the file system compares names: a tracked file spelled another way on disk or
 * by main is the same file, and listing it takes it off the branch. Two spellings that are two files on disk (a
 * case-sensitive folder) stay two.
 */
function heldLookup(held: HeldEntries | undefined, fold: (p: string) => string, root: string): HeldLookup {
  if (!held) return (p) => ({ how: "no", name: p });
  const spelled = new Map<string, string[]>();
  for (const p of new Set([...held.modes.keys(), ...held.marked])) {
    const key = fold(p);
    spelled.set(key, [...(spelled.get(key) ?? []), p]);
  }
  const fileId = (p: string): string | null => {
    const st = fs.lstatSync(path.join(root, p), { bigint: true, throwIfNoEntry: false });
    return st ? `${st.dev}:${st.ino}` : null;
  };
  const nameInIndex = (p: string): string | undefined => {
    const names = spelled.get(fold(p));
    if (!names) return undefined;
    if (names.includes(p)) return p;
    const here = fileId(p);
    return here === null ? undefined : names.find((name) => fileId(name) === here);
  };
  return (p, isLink) => {
    const name = nameInIndex(p);
    if (name === undefined) return { how: "no", name: p };
    if (held.marked.has(name)) return { how: "marked", name };
    const mode = held.modes.get(name);
    return { how: !isLink || (mode === LINK_MODE && !held.reported.has(name)) ? "held" : "no", name: p };
  };
}

/** The folders above `p` inside `rel`, outermost first. */
const foldersBetween = (rel: string, p: string): string[] => {
  const parts = p.slice(rel.length + 1).split("/");
  return parts.slice(0, -1).map((_, i) => `${rel}/${parts.slice(0, i + 1).join("/")}`);
};

/**
 * What a directory holds besides paths the write removes anyway: the links in it by name, and what else is there.
 * Never follows a link. With `held`, content the index holds is left out, and once the folder holds any such entry
 * the rest is named path by path in `entries` (a folder that holds none of it, as one).
 *
 * @decision 6e50f704 — a folder is judged by its content: every file must be ignored for it to count as ignored.
 * One untracked file makes it "untracked"; one that cannot be looked at, or too many, "unreadable".
 * @decision 6e50f704 — never name a folder for moving while something in it is held: that takes committed work
 * off the branch.
 */
async function directoryContent(
  root: string, rel: string, removed: ReadonlySet<string>, untracked: (p: string) => boolean,
  /** Given by the look alone. */
  heldAt?: HeldLookup,
): Promise<{ links: string[]; rest: FolderKind | null; entries: InTheWay[]; holds: boolean }> {
  const queue = [rel];
  const links: string[] = [];
  const loose: { path: string; kind: InTheWayKind }[] = [];
  /** Folders below `rel` that must not be named as one: they hold a held or marked entry, or a repository. */
  const keep = new Set<string>();
  let holds = false;
  const holding = (p: string): void => { holds = true; for (const folder of foldersBetween(rel, p)) keep.add(folder); };
  const whole = (rest: FolderKind | null) => ({ links, rest, entries: [] as InTheWay[], holds });
  let seen = 0;
  while (queue.length > 0) {
    const dir = queue.pop()!;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(path.join(root, dir), { withFileTypes: true }); }
    catch { return whole("unreadable"); }
    if (entries.some((e) => e.name === ".git")) {
      if (!heldAt || dir === rel) return whole("nested-repo");
      loose.push({ path: dir, kind: "nested-repo" });
      holding(dir);
      continue;
    }
    for (const e of entries) {
      if (++seen > DIRECTORY_SCAN_MAX_ENTRIES) return whole("unreadable");
      const child = `${dir}/${e.name}`;
      // A name that is not UTF-8 cannot be matched against what git listed: its folder is what can be named.
      if (e.name.includes(UNDECODABLE)) loose.push({ path: dir, kind: "unreadable" });
      else if (e.isDirectory()) queue.push(child);
      else {
        const { how, name } = heldAt?.(child, e.isSymbolicLink()) ?? { how: "no", name: child };
        if (how === "marked") { loose.push({ path: name, kind: "marked" }); holding(child); }
        else if (how === "held") holding(child);
        else if (removed.has(child)) continue;
        else if (e.isSymbolicLink()) links.push(child);
        else loose.push({ path: child, kind: !e.isFile() ? "unreadable" : untracked(child) ? "untracked" : "ignored-file" });
      }
    }
  }
  const worst = (a: FolderKind | null, kind: InTheWayKind): FolderKind =>
    a === "unreadable" || kind === "unreadable" ? "unreadable" : a === "untracked" || kind === "untracked" ? "untracked" : "ignored-directory";
  if (!holds) return whole(loose.reduce<FolderKind | null>((a, l) => worst(a, l.kind), null));
  const named = new Map<string, InTheWayKind>();
  for (const l of loose) {
    const folder = l.kind === "marked" || l.kind === "nested-repo" ? undefined : [...foldersBetween(rel, l.path), l.path].find((p) => p !== l.path && !keep.has(p));
    if (folder) named.set(folder, worst((named.get(folder) as FolderKind | undefined) ?? null, l.kind));
    else named.set(l.path, l.kind);
  }
  return { links, rest: null, entries: [...named].map(([p, kind]) => ({ path: p, kind })).sort((a, b) => (a.path < b.path ? -1 : 1)), holds };
}

export interface InTheWayInput {
  worktreePath: string;
  changes: readonly PlannedChange[];
  /** What `status` reported. The one source for "changed" and "untracked" (NOT ignored; a directory ends in `/`). */
  status: readonly StatusEntry[];
  /** {@link ignoredInLoomPlaces}. */
  ignored: readonly string[];
  /** The index flags that stop `status` from reporting a change ({@link hiddenIndexEntries}). */
  hidden: { assumeUnchanged: readonly string[]; skipWorktree: ReadonlySet<string> };
  /** Refuse any tracked path `status` reports as changed. A re-cut passes false: it discards and names those. */
  refuseModified: boolean;
  /** A path Loom itself writes, whose loss costs nothing (it is re-written at the next spawn). Never asked about a nested repo or a link. */
  loomOwned: (p: string, kind: InTheWayKind) => boolean;
  /** Given by the look alone: list only what no commit holds. A preflight or a re-cut really removes the rest. */
  held?: HeldEntries;
}

/** `dir` = a real folder; the rest stop the walk down a path. */
type ParentKind = "dir" | "nested-repo" | "missing" | "file" | "link" | "unknown";

/**
 * Everything on disk that writing `changes` would overwrite or delete and that no commit holds: an ignored or
 * untracked file, a directory with content, a nested repository, a change to a tracked file, or a junction or
 * symlink (what lies behind it may be outside the worktree).
 */
export async function findInTheWay(input: InTheWayInput): Promise<InTheWay[]> {
  const { worktreePath, changes, status, ignored, hidden, refuseModified, loomOwned, held } = input;
  const { skipWorktree } = hidden;
  // @decision a9af877c — only a path the index holds counts as removed: a draft the branch took out of git, at a path
  // main deleted, is otherwise skipped, and the merge then deletes it for what main puts there.
  const removed = new Set(changes.filter((c) => c.newMode === ABSENT_MODE && c.oldMode !== ABSENT_MODE).map((c) => c.path));
  const reported = new Set(status.filter((e) => !e.untracked).flatMap((e) => (e.oldPath ? [e.oldPath, e.path] : [e.path])));
  const untracked = status.filter((e) => e.untracked).map((e) => e.path);
  // @decision 6e50f704 — a tracked symlink is exempt only while `status` can vouch for it: the index mode says
  // nothing about what is on disk now, and a junction put there is emptied by the write, outside the worktree.
  const assumed = new Set(hidden.assumeUnchanged);
  const changedLink = (p: string): boolean => reported.has(p) || skipWorktree.has(p) || assumed.has(p);
  const untouchedLinks = new Set(changes.filter((c) => c.oldMode === LINK_MODE && !changedLink(c.path)).map((c) => c.path));
  // A case-only rename on a case-folding filesystem: the "new" path resolves to the old, tracked file.
  const folds = process.platform === "win32" || process.platform === "darwin";
  const removedFolded = folds ? new Set([...removed].map((p) => p.toLowerCase())) : null;
  const fold = (p: string): string => (folds ? p.toLowerCase() : p);
  const untrackedExact = new Set(untracked.map(fold));
  const untrackedDirs = [...untrackedExact].filter((u) => u.endsWith("/"));
  const untrackedKind = (p: string): boolean => untrackedExact.has(fold(p)) || untrackedDirs.some((u) => fold(p).startsWith(u));
  const heldAt = heldLookup(held, fold, worktreePath);
  const found = new Map<string, InTheWayKind>();
  const add =(p: string, kind: InTheWayKind): void => {
    if (kind !== "nested-repo" && kind !== "link" && kind !== "modified" && kind !== "unreadable" && kind !== "odd-name" && kind !== "marked" && loomOwned(p, kind)) return;
    found.set(p, kind);
  };
  const ignoredExact = new Set(ignored.map(fold));
  const ignoredDirs = [...ignoredExact].filter((i) => i.endsWith("/"));
  const places = DOCTRINE_REWRITTEN_PLACES.map(fold);
  const tracked = new Set(changes.filter((c) => c.oldMode !== ABSENT_MODE).map((c) => fold(c.path)));
  /** A folder where the index holds a file, a link or a submodule: `status` says nothing about what is in it. */
  const silent = (p: string): boolean => fold(p).split("/").slice(0, -1).some((_, i, parts) => tracked.has(parts.slice(0, i + 1).join("/")));
  const fileKind = (p: string): InTheWayKind => {
    const f = fold(p);
    // In Loom's places git's silence is never "ignored".
    if (places.some((place) => f === place || f.startsWith(`${place}/`))) {
      return ignoredExact.has(f) || ignoredDirs.some((i) => f.startsWith(i)) ? "ignored-file" : "untracked";
    }
    return untrackedKind(p) || silent(p) ? "untracked" : "ignored-file";
  };
  const parents = new Map<string, ParentKind>();
  const parentKind = (prefix: string): ParentKind => {
    let kind = parents.get(prefix);
    if (kind) return kind;
    const st = lstat(path.join(worktreePath, prefix));
    if (st === null) kind = "missing";
    else if (st === "unknown") kind = "unknown";
    else if (st.isSymbolicLink()) kind = "link";
    else if (!st.isDirectory()) kind = "file";
    else kind = lstat(path.join(worktreePath, prefix, ".git")) === null ? "dir" : "nested-repo";
    parents.set(prefix, kind);
    return kind;
  };
  const linkAbove = (p: string): boolean => p.split("/").slice(0, -1).some((_, i, parts) => parentKind(parts.slice(0, i + 1).join("/")) === "link");
  /** True when a parent of `p` settles it: what git would do there is already decided or reported. */
  const stoppedByParent = (p: string, removal: boolean): boolean => {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const kind = parentKind(prefix);
      if (kind === "dir") continue;
      if (kind === "nested-repo") {
        if (removal) continue;
        // Writing inside a nested repository (a vendored submodule) changes a tree that repository holds.
        add(prefix, "nested-repo");
      } else if (kind === "link") {
        // Deleting through a link deletes whatever it points at, so a removal is checked too.
        const { how, name } = heldAt(prefix, true);
        if (how === "marked") add(name, "marked");
        else if (how === "no" && !(untouchedLinks.has(prefix) && removed.has(prefix))) add(prefix, "link");
      } else if (kind !== "missing" && !removed.has(prefix)) {
        // A parent that is a file would be replaced by a directory. An lstat that answers neither way is never
        // "an ignored file": a confirm would overwrite it.
        const { how, name } = kind === "unknown" ? { how: "no", name: prefix } : heldAt(prefix, false);
        if (how === "marked") add(name, "marked");
        else if (how === "no") add(prefix, kind === "unknown" ? "unreadable" : fileKind(prefix));
      }
      return true;
    }
    return false;
  };

  /**
   * Whether something already stands where the added `p`, whose name cannot be shown exactly, would be written.
   * Where the file system converts no names (Linux), git writes the byte itself, and only a name that cannot be
   * read either can be that file.
   */
  const addedOddName = async (p: string, removal: boolean): Promise<void> => {
    const parts = p.split("/");
    const at = parts.findIndex((part) => part.includes(UNDECODABLE));
    const folder = parts.slice(0, at).join("/");
    if (stoppedByParent(folder ? `${folder}/x` : "x", removal)) return;
    // Raw AND normalised: a byte git turns into a letter may sit before a combining mark, which NFC then merges.
    const forms = [fold, (name: string): string => fold(name.normalize("NFC"))];
    const wanted = forms.map((form) => form(parts[at]!));
    const fits = (name: string): boolean => name.includes(UNDECODABLE) || (folds && forms.some((form, i) => fitsUnreadableName(form(name), wanted[i]!)));
    try {
      const names = await fs.promises.readdir(path.join(worktreePath, folder), { withFileTypes: true });
      if (names.some((e) => fits(e.name))) add(p, "odd-name");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") add(p, "unreadable");
    }
  };

  let scanned = 0;
  for (const change of changes) {
    if (++scanned % SCAN_YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const p = change.path;
    const tracked = change.oldMode !== ABSENT_MODE;
    const removal = change.newMode === ABSENT_MODE;
    // A name that is not UTF-8 cannot be looked up. A tracked one `status` vouches for passes like any other; a
    // new one is in the way of anything in its folder that could be what git writes for it.
    if (p.includes(UNDECODABLE)) {
      if (tracked) { if (changedLink(p)) add(p, "odd-name"); }
      else await addedOddName(p, removal);
      continue;
    }
    // @decision 6e50f704 — the disk is looked at before "restore it" is ever said: `git restore` deletes a folder
    // standing where the index has a file, so that path is judged by the folder's content.
    const before = tracked && change.oldMode !== GITLINK_MODE ? lstat(path.join(worktreePath, p)) : null;
    const folderThere = before !== null && before !== "unknown" && before.isDirectory();
    // A changed symlink is left to the link check below, and so is anything behind a link: "restore it" would
    // write through a junction.
    if (refuseModified && tracked && change.oldMode !== LINK_MODE && reported.has(p) && !folderThere && !linkAbove(p)) { add(p, "modified"); continue; }
    if (stoppedByParent(p, removal)) continue;
    const st = lstat(path.join(worktreePath, p));
    if (st === null) continue;
    // A regular file where the symlink was is an ordinary edit, unless the entry is hidden from `status`.
    if (change.oldMode === LINK_MODE && st !== "unknown" && st.isFile()) {
      if (skipWorktree.has(p) || assumed.has(p) || (refuseModified && reported.has(p))) add(p, "modified");
      continue;
    }
    // Anything else that is not a folder (scanned below) at a changed tracked symlink is refused.
    if (change.oldMode === LINK_MODE && changedLink(p) && (st === "unknown" || !st.isDirectory())) { add(p, "link"); continue; }
    if (st !== "unknown" && st.isSymbolicLink()) {
      if (change.oldMode !== LINK_MODE) add(p, "link");
      continue;
    }
    if (st !== "unknown" && st.isDirectory()) {
      // git keeps the directory of a gitlink.
      if (change.newMode === GITLINK_MODE || (removal && change.oldMode === GITLINK_MODE)) continue;
      const { links, rest, entries, holds } = await directoryContent(worktreePath, p, removed, (child) => fileKind(child) !== "ignored-file", held ? heldAt : undefined);
      for (const link of links) add(link, "link");
      for (const entry of entries) add(entry.path, entry.kind);
      if (rest) add(p, rest);
      else if (links.length === 0 && entries.length === 0 && !holds && folderThere && changedLink(p)) add(p, "empty-folder");
      continue;
    }
    if (removal || tracked) {
      if (skipWorktree.has(p)) add(p, "modified");
      continue;
    }
    if (removedFolded?.has(p.toLowerCase())) continue;
    // A tracked file under another spelling of the name main adds.
    const spelled = st === "unknown" ? { how: "no" as const, name: p } : heldAt(p, false);
    if (spelled.how === "marked") add(spelled.name, "marked");
    if (spelled.how !== "no") continue;
    add(p,st === "unknown" || !st.isFile() ? "unreadable" : fileKind(p));
  }
  return [...found].map(([p, kind]) => ({ path: p, kind }));
}

/**
 * What stands on disk at or above tracked `paths` in place of the file the index holds: a folder, a file or link
 * where a parent folder was, a nested repository. Asked about hidden entries (where "restore" would delete it) and,
 * before a real merge, about every path `status` reports. `modes` is the index's mode per path.
 *
 * @decision 6e50f704 — a merge whose checkout step fails resets the worktree and brings back only tracked edits:
 * ask about EVERY reported path, not only those main writes, and never exempt one as Loom's own.
 */
export async function findAtTracked(
  input: Pick<InTheWayInput, "worktreePath" | "status" | "ignored" | "hidden" | "held"> & { paths: readonly string[]; modes: ReadonlyMap<string, string> },
): Promise<InTheWay[]> {
  const changes = input.paths.map((p) => {
    const mode = input.modes.get(p) ?? "100644";
    return { path: p, oldMode: mode, newMode: mode };
  });
  const found = await findInTheWay({ ...input, changes, refuseModified: false, loomOwned: () => false });
  return found.filter((f) => f.kind !== "modified");
}

/**
 * The paths that are on disk under `root`. Anything but a clear "not there" counts as there, and so does a name
 * that cannot be looked up.
 */
export async function presentOnDisk(root: string, paths: Iterable<string>): Promise<string[]> {
  const present: string[] = [];
  let looked = 0;
  for (const p of paths) {
    if (++looked % SCAN_YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    if (p.includes(UNDECODABLE)) { present.push(p); continue; }
    try {
      await fs.promises.lstat(path.join(root, p));
      present.push(p);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") present.push(p);
    }
  }
  return present;
}

/** `ls-files -s -z` as path → mode. */
export async function indexModes(raw: RawGit): Promise<Map<string, string>> {
  const modes = new Map<string, string>();
  for (const rec of (await raw(["ls-files", "-s", "-z"])).split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab > 0) modes.set(rec.slice(tab + 1), rec.slice(0, rec.indexOf(" ")));
  }
  return modes;
}

/** Why a worktree was left as it was. `paths` are raw git paths: render them with {@link formatPaths}. */
export type ForwardBlock =
  | { cause: "uncommitted"; paths: string[]; advice?: string }
  | { cause: "assume-unchanged"; paths: string[]; advice?: string }
  | { cause: "in-the-way"; paths: string[]; kinds: InTheWayKind[] }
  | { cause: "skip-worktree"; paths: string[] }
  | { cause: "submodule-changes"; paths: string[]; advice?: string }
  | { cause: "half-merged"; paths: string[]; fromMain: string[] }
  | { cause: "left-unknown"; paths: string[]; detail: string }
  | { cause: "not-aborted"; paths: string[]; detail: string }
  | { cause: "other-branch"; paths: string[] }
  | { cause: "unchecked"; paths: string[]; detail: string }
  /** The re-cut's reset was not run: the note that would outlive a stop inside it could not be written. */
  | { cause: "unmarked"; paths: string[]; detail: string; at?: string }
  /** The re-cut's reset was not run: there is no verified copy of the edits it would discard. */
  | { cause: "uncopied"; paths: string[]; detail: string }
  /**
   * Something changed between the checks and the re-cut's reset. `copy`: the saved edits. `after` absent: nothing was
   * written. `discarded`: the edits were discarded and the branch stayed. `unrepaired`: index and files are not its own.
   */
  | { cause: "moved"; paths: string[]; detail: string; copy?: string; after?: "discarded" | "unrepaired" };

/** Worktree paths as one bounded line of untrusted text. */
export function formatPaths(paths: readonly string[], max = BLOCK_MAX_PATHS): string {
  const list = (names: readonly string[]): string => names.slice(0, max).map((p) => {
    const flat = neutraliseOneLineText(showUnseen(p)).replace(/`/g, "'");
    return `\`${flat.length > BLOCK_MAX_PATH_CHARS ? `${sliceByCodePoints(flat, BLOCK_MAX_PATH_CHARS)}…` : flat}\``;
  }).join(", ") + (names.length > max ? ` and ${names.length - max} more` : "");
  // Names with a character that cannot be seen come last, counted apart: they never use up the others' places.
  const unseen = paths.filter(holdsUnseen);
  if (unseen.length === 0) return list(paths);
  const seen = paths.filter((p) => !holdsUnseen(p));
  return `${seen.length > 0 ? `${list(seen)}, and ` : ""}${unseen.length} with a character that cannot be seen: ${list(unseen)}`;
}

/** A git or fs error message as one bounded line of untrusted text. */
const formatDetail = (detail: string): string => sliceByCodePoints(neutraliseOneLineText(detail), BLOCK_MAX_PATH_CHARS);

/**
 * A fact, never a step, about a repository folder whose `.git` is a file.
 *
 * @decision 6e50f704 — never advise moving or removing such a folder: a commit that is nowhere else is lost.
 */
export const LINKED_REPOSITORY_FACT =
  "its `.git` is a file: commits in it exist only in this worktree, and moving the folder or removing the worktree loses them";

/** What to do about content in the way, by kind: a tracked file is restored, a link removed, the rest moved. */
function inTheWayRemedy(kinds: readonly InTheWayKind[]): string {
  const parts: string[] = [];
  if (kinds.includes("modified")) parts.push(`Restore each tracked file with git (\`git --literal-pathspecs restore -- '<path>'\`; for a hidden edit first \`git update-index --no-skip-worktree -- '<path>'\`), after copying any edit you want to keep. ${LINK_CHECK_FACT}`);
  if (kinds.includes("link")) parts.push("Remove each link itself, never what it points at (that may be outside the worktree), and a link inside a folder before you move that folder; for a tracked symlink, then `git --literal-pathspecs checkout -- '<path>'`, after copying any edit you want to keep (if the path is marked skip-worktree or assume-unchanged, clear the mark with `git update-index` first, or the checkout fails).");
  if (kinds.includes("nested-repo")) parts.push("Do not move or remove a nested repository whose `.git` is a file: its commits exist only in this worktree. Leave it and call worker_report with status blocked, naming it.");
  if (kinds.includes("empty-folder")) parts.push("Remove the empty folder that stands where a tracked file belongs (`rmdir -- '<path>'`; empty folders inside it have to go first, innermost first, each with `rmdir`), then look again.");
  if (kinds.includes("odd-name")) parts.push("A name that is not valid UTF-8 cannot be shown exactly (\uFFFD stands for what cannot be shown): in the folder listed, look for a file or folder whose name fits the visible part, move it out by hand, or call worker_report with status blocked. If git tracks the file that fits, do not move it: call worker_report with status blocked and name both.");
  const moves = kinds.some((k) => k !== "modified" && k !== "link" && k !== "empty-folder" && k !== "odd-name");
  if (moves) parts.push("MOVE each one out of the worktree (a merge by hand overwrites an ignored file or a nested repository too).");
  // A link and a restored file both ask for a copy of an edit, and may ask for a folder to be moved away.
  const edits = kinds.includes("modified") || kinds.includes("link");
  if (moves || edits) parts.push(MOVE_HOW);
  if (edits) parts.push(COPY_HOW);
  return parts.join(" ");
}

/** A commit on the branch is never reset, so this gets the card out whatever stopped the copy. */
export const UNCOPIED_REMEDY =
  "Keep them on the branch instead. The commits go to a branch that may land, so if a file must not be in it (a password), first " +
  "copy it out by hand and restore it (`git restore --staged --worktree -- '<path>'`). If the reason names something that is not an " +
  "ordinary file, move that out of the worktree first. Then, in that worktree, in Git Bash, run " +
  // Two commits: one that only `add -u`s would replace a staged version with the file on disk.
  "`(git diff --cached --quiet || git commit -q -m \"chore: keep the staged edits of an earlier attempt\") && git add -u && " +
  "(git diff --cached --quiet || git commit -q -m \"chore: keep the edits of an earlier attempt\")` " +
  "and start the card again; Loom never resets a branch with a commit of its own. " +
  "If git refuses (a hook, unmerged files), change nothing more and report blocked, saying so (a worker: with worker_report).";

/** The re-cut's own block. Its remedy reaches the worker too, who cannot start a card: it reports blocked. */
function describeMoved(b: Extract<ForwardBlock, { cause: "moved" }>): { why: string; remedy: string } {
  const detail = sliceByCodePoints(neutraliseOneLineText(b.detail), 400);
  const report = "Change nothing in that worktree. A worker: call worker_report with status blocked, saying this.";
  // The folder first in each: it is what must not be cut.
  if (b.after === "unrepaired") {
    return {
      why: `${b.copy ? `Loom saved the edits in ${b.copy}. ` : ""}The branch could not be moved, and its index and files could not be put back, so they no longer match the branch (${detail})`,
      remedy: `Commit nothing and restore nothing: a commit now could undo main's changes or the branch's own. ${report} A manager settles it by hand.`,
    };
  }
  if (b.after === "discarded") {
    return {
      why: `Loom had discarded the uncommitted edits, saved in ${b.copy}, when the branch could not be moved: index and files are back at its own commit (${detail})`,
      remedy: `Never copy a file back blindly. ${report} Loom looks again at the next start.`,
    };
  }
  return {
    why: `${b.copy ? `Loom saved a copy of the edits in ${b.copy}; ` : ""}nothing was discarded and the edits still stand in the worktree, because something changed in it before the reset could run (${detail})`,
    remedy: `${report} Loom looks again at the next start, once nothing else is writing there.`,
  };
}

/** One sentence saying why main was not merged, and one saying what to do. */
export function describeForwardBlock(b: ForwardBlock): { why: string; remedy: string } {
  // `why` shows names cut and re-quoted: these are the ones to type.
  const typed = `${SHELL_NAME_FACT}${bashNames(b.paths)}`;
  switch (b.cause) {
    case "uncommitted":
      return { why: `it has uncommitted changes: ${formatPaths(b.paths)}`, remedy: b.advice ?? `Commit them or remove them. ${typed} ${INTENT_TO_ADD_FACT} ${LINK_CHECK_FACT} ${MOVE_HOW}` };
    case "assume-unchanged":
      return {
        why: `these files are marked assume-unchanged, so git cannot see whether they were edited: ${formatPaths(b.paths)}`,
        remedy: b.advice ?? `Copy any edit you want to keep, then run \`git update-index --no-assume-unchanged -- '<path>'\` on each and commit or discard it by name (\`git --literal-pathspecs\`, \`--\` before the name). ${typed} ${LINK_CHECK_FACT} ${COPY_HOW} ${MOVE_HOW}`,
      };
    case "in-the-way":
      return {
        why: `merging main could overwrite or delete content no commit holds (${[...new Set(b.kinds)].join(", ")}): ${formatPaths(b.paths)}`,
        remedy: `${inTheWayRemedy(b.kinds)} ${typed}`,
      };
    case "skip-worktree":
      return {
        why: `these files are marked skip-worktree and are on disk, so a reset would revert any edit in them: ${formatPaths(b.paths)}`,
        remedy: `Copy any edit you want to keep, then run \`git update-index --no-skip-worktree -- '<path>'\` on each and \`git --literal-pathspecs restore -- '<path>'\`. ${typed} ${LINK_CHECK_FACT} ${COPY_HOW} ${MOVE_HOW}`,
      };
    case "submodule-changes":
      return {
        why: `main writes where there are changes inside a submodule, which a plain status may hide: ${formatPaths(b.paths)}`,
        remedy: b.advice ?? "Leave them as they are and call worker_report with status blocked, naming these paths.",
      };
    case "half-merged":
      return {
        why: `git stopped part-way and left these: ${formatPaths(b.paths, MAX_COPIED)}` + (b.fromMain.length > 0 ? `; these are main's files, not the worker's work: ${formatPaths(b.fromMain, MAX_COPIED)}` : ""),
        remedy: `Look at \`git status\`, discard main's files by name, and do not commit them as your own work. ` +
          (b.paths.length > MAX_COPIED || b.fromMain.length > MAX_COPIED ? "Not all are shown: discard only the names shown; for the rest report blocked. " : "") +
          `${SHELL_NAME_FACT}${bashNames(b.fromMain, MAX_COPIED)} ${LINK_CHECK_FACT} ${MOVE_HOW}`,
      };
    case "left-unknown":
      return {
        why: `what the failed merge left in it could not be read (${formatDetail(b.detail)}), so it may hold main's files that are not the worker's work`,
        remedy: "Run `git status` and compare each change with main before committing anything.",
      };
    case "not-aborted":
      return {
        why: `whether files are staged that the merge did not bring could not be read (${formatDetail(b.detail)}), and \`git merge --abort\` would delete them`,
        remedy: `Do not abort it. Copy every changed tracked file out of the worktree and report it blocked, saying what you copied and where. ${COPY_HOW}`,
      };
    case "unchecked":
      return { why: `what it would overwrite could not be read: ${formatDetail(b.detail)}`, remedy: "Check `git status --ignored` before merging main by hand, and merge it by full sha with `-c merge.directoryRenames=false`." };
    case "unmarked":
      return {
        why: `Loom could not record in the worktree's git dir that it was about to reset (${formatDetail(b.detail)}), so it did not`,
        remedy: "Change nothing in that worktree. A worker: call worker_report with status blocked, saying this. Loom looks again at the next start.",
      };
    case "uncopied":
      return {
        // Longer than other details: it ends in the limit's numbers and the folder.
        why: `Loom could not save a copy of the uncommitted changes the reset would discard: ${sliceByCodePoints(neutraliseOneLineText(b.detail), 600)}`,
        remedy: UNCOPIED_REMEDY,
      };
    case "moved":
      return describeMoved(b);
    case "other-branch":
      return { why: "the worktree's HEAD is not the worker's own branch", remedy: "Check the worker's branch out again in the worktree." };
  }
}

/** What this git can do: `preview` = `merge-tree --write-tree` (2.38), `ort` = that merge strategy (2.33). */
export interface MergeSupport { preview: boolean; ort: boolean }

let supportCache: MergeSupport | undefined;
let warnedNoPreview = false;
/**
 * `cache` keeps a FULL answer for the process. An older git is asked again every time, so an upgrade takes effect
 * without a restart. An unreadable version line counts as current for that call only and is never kept:
 * `merge-tree` itself then decides.
 */
export async function mergeSupport(raw: RawGit, cache: boolean): Promise<MergeSupport> {
  if (cache && supportCache) return supportCache;
  const version = (await raw(["version"])).trim();
  const m = /(\d+)\.(\d+)/.exec(version);
  const atLeast = (minor: number) => !m || Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= minor);
  const result = { preview: atLeast(38), ort: atLeast(33) };
  if (cache && m && result.preview) supportCache = result;
  if (!result.preview && !warnedNoPreview) {
    warnedNoPreview = true;
    console.warn(`[union-merge] ${neutraliseOneLineText(version)} is older than 2.38: Loom cannot preview a merge, so it checks every path main changed and overwrites no ignored file`);
  }
  return result;
}

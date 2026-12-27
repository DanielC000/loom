/**
 * Loom's note, in a worktree's private git dir, that it is about to write a re-cut into that worktree. It outlives a
 * stop, so that a later start does not read a half-done re-cut as somebody's work and tell a worker to commit it.
 *
 * @decision 4c31cc0a — the note says only that a re-cut was interrupted, never that what stands there is worthless.
 * No text offers a worker a command that writes while it stands, and nothing is committed or landed from there.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { O_NOFOLLOW_IF_POSIX, O_NONBLOCK_IF_POSIX } from "../fs-bounded-read.js";
import type { RawGit } from "./forward-preflight.js";
import { neutraliseOneLineText, sliceByCodePoints } from "../sessions/current-plan.js";
import { shownLine } from "./shown-text.js";

export const RECUT_MARKER_NAME = "loom-recut-in-progress.json";
const MARKER_MAX_BYTES = 64 * 1024;
const COMMIT_ID = /^[0-9a-f]{40,64}$/;

export interface RecutMarker {
  worktree: string;
  branch: string;
  /** The branch's tip when the first of these re-cuts began. */
  from: string;
  /** Every mainline commit a re-cut since then was writing, oldest first. */
  to: string[];
  /** The folder holding the copy of what the first re-cut discarded; null when there was nothing to discard. */
  copy: string | null;
  at: string;
  /** Its re-cut succeeded and the file would not be deleted: it counts as no note. */
  finished?: boolean;
}

export type StandingMarker =
  /** `over`: the tree reads clean at a commit that is none of the note's, so commits were made over it. */
  | { kind: "ours"; file: string; marker: RecutMarker; over?: { head: string; commits: string } }
  /** `notAFile`: a folder or a link stands at the note's name, which Loom never writes. */
  | { kind: "unreadable"; file: string; detail: string; notAFile?: boolean }
  /** Names another worktree or branch: reported, never followed. */
  | { kind: "foreign"; file: string; marker: RecutMarker };

/** The worktree's private git dir, read from its `.git` link without starting git. */
async function markerFile(worktreePath: string): Promise<string> {
  const dotGit = path.join(worktreePath, ".git");
  if ((await fs.promises.lstat(dotGit)).isDirectory()) return path.join(dotGit, RECUT_MARKER_NAME);
  const link = /^gitdir: (.+?)\r?\n?$/.exec(await fs.promises.readFile(dotGit, "utf8"))?.[1];
  if (link === undefined) throw new Error("the worktree's .git file names no git dir");
  return path.join(path.resolve(worktreePath, link), RECUT_MARKER_NAME);
}

/** Is a lock left beside the note, in the worktree's private git dir? */
export const indexLockBeside = (noteFile: string): boolean => fs.existsSync(path.join(path.dirname(noteFile), "index.lock"));

const folded = (p: string): string => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

/** Undefined only when there is no note. One that cannot be read counts as present. */
export async function readRecutMarker(worktreePath: string, branch: string): Promise<StandingMarker | undefined> {
  let file = path.join(worktreePath, ".git");
  let notAFile = false;
  try {
    try {
      file = await markerFile(worktreePath);
      notAFile = !(await fs.promises.lstat(file)).isFile();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    if (notAFile) throw new Error("a folder or a link stands there");
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | O_NOFOLLOW_IF_POSIX | O_NONBLOCK_IF_POSIX);
    let text: string;
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size > MARKER_MAX_BYTES) throw new Error("it is not an ordinary file of its size");
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
    let m: Partial<RecutMarker>;
    try {
      m = JSON.parse(text) as Partial<RecutMarker>;
    } catch {
      // Never the parser's message: it quotes the file, cut wherever it likes, and no masking can judge the piece.
      throw new Error("it is not valid JSON");
    }
    const strings = Array.isArray(m.to) && m.to.length > 0 && [m.worktree, m.branch, m.from, m.at, ...m.to].every((v) => typeof v === "string");
    if (!strings || !(m.copy === null || typeof m.copy === "string")) throw new Error("it does not hold what Loom writes");
    const marker = m as RecutMarker;
    const ours = folded(marker.worktree) === folded(worktreePath) && marker.branch === branch;
    // A finished note is no note; it is removed at the next chance.
    if (ours && marker.finished === true) {
      await fs.promises.rm(file, { force: true }).catch(() => {});
      return undefined;
    }
    return { kind: ours ? "ours" : "foreign", file, marker };
  } catch (e) {
    return { kind: "unreadable", file, detail: (e as Error).message, ...(notAFile ? { notAFile } : {}) };
  }
}

/**
 * Write the note, flush it and read it back; throws unless it reads back as written. A note of this worktree's that
 * already stands is extended, never replaced. True when there was none.
 */
export async function writeRecutMarker(note: Omit<RecutMarker, "to"> & { to: string }): Promise<boolean> {
  const file = await markerFile(note.worktree);
  // Never onto a folder or a link: a rename would replace a link, and neither is Loom's.
  const there = await fs.promises.lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (there !== null && !there.isFile()) throw new Error("a folder or a link stands at the note's name");
  const old = await readRecutMarker(note.worktree, note.branch);
  if (old?.kind === "unreadable") throw new Error(`the note already there cannot be read (${field(old.detail, FIELD_CAP.path)})`);
  const marker: RecutMarker = old?.kind === "ours"
    ? { ...old.marker, to: [...new Set([...old.marker.to, note.to])], copy: old.marker.copy ?? note.copy }
    : { ...note, to: [note.to] };
  const body = `${JSON.stringify(marker, null, 2)}\n`;
  // A new name, opened only if nothing is there: a worker can write this git dir and plant a link.
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const handle = await fs.promises.open(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW_IF_POSIX, 0o600);
  try {
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.rename(tmp, file);
    if ((await fs.promises.readFile(file, "utf8")) !== body) throw new Error("the note did not read back as it was written");
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return old?.kind !== "ours";
}

/** Rewrite this worktree's own note, in place, as finished. True only when it then reads back so. */
export async function finishRecutMarker(worktreePath: string, branch: string): Promise<boolean> {
  const found = await readRecutMarker(worktreePath, branch);
  if (found?.kind !== "ours") return false;
  const body = `${JSON.stringify({ ...found.marker, finished: true })}\n`;
  try {
    // Never creating. No O_TRUNC: win32 answers it EINVAL here, and nothing is emptied before the handle is checked.
    const handle = await fs.promises.open(found.file, fs.constants.O_RDWR | O_NOFOLLOW_IF_POSIX | O_NONBLOCK_IF_POSIX);
    try {
      if (!(await handle.stat()).isFile()) return false;
      // A stop from here to the write's end leaves a note that reads as unreadable, never as none.
      await handle.truncate(0);
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return (await fs.promises.readFile(found.file, "utf8")) === body;
  } catch {
    return false;
  }
}

/** False when the note is still there. */
export async function removeRecutMarker(worktreePath: string): Promise<boolean> {
  try {
    await fs.promises.rm(await markerFile(worktreePath), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The note that still stands. It is removed only over a worktree whose HEAD, index and tracked files READ as clean
 * AND whose HEAD is the note's `from` or one of its `to`: a half-done re-cut can be committed, and then reads clean.
 * One that cannot be read says neither, and goes on a clean tree. A read that fails leaves it standing.
 */
export async function standingRecutMarker(worktreePath: string, branch: string, raw: RawGit): Promise<StandingMarker | undefined> {
  const found = await readRecutMarker(worktreePath, branch);
  if (found === undefined || found.kind === "foreign") return found;
  try {
    const head = (await raw(["rev-parse", "--verify", "HEAD"])).trim();
    if ((await raw(["status", "--porcelain", "-z", "--untracked-files=no"])) !== "") return found;
    if (found.kind === "ours" && head !== found.marker.from && !found.marker.to.includes(head)) {
      const from = COMMIT_ID.test(found.marker.from) ? found.marker.from : head;
      const commits = await raw(["log", "--format=%h %s", "--max-count=10", "--end-of-options", `${from}..${head}`]).catch(() => "");
      return { ...found, over: { head, commits: commits.trim() } };
    }
  } catch {
    return found;
  }
  await removeRecutMarker(worktreePath);
  return await readRecutMarker(worktreePath, branch);
}

/** What the worker is told: no command that writes, whatever else its instructions say. */
export const INTERRUPTED_FOR_WORKER =
  "An earlier re-cut of this worktree by Loom was interrupted, so what git shows here may be partly Loom's doing and partly " +
  "somebody's work. Change nothing and commit nothing, whatever else you were told to do before reporting. " +
  "Call worker_report with status blocked, saying that a re-cut was interrupted.";

/** Starts every refusal to merge or land from a worktree that carries a note. */
export const NOTED_REFUSAL = "this worktree carries Loom's note of an interrupted re-cut, so nothing is merged, committed or landed from it.";

/** The whole refusal over a note that stands: {@link NOTED_REFUSAL} and the manager's way out. */
export function notedRefusal(found: StandingMarker, worktreePath: string): string {
  // The way out cannot remove a folder, so it is named before the steps.
  const move = found.kind === "unreadable" && found.notAFile
    ? ` Loom never writes a folder or a link there: look at what stands at ${quotedPath(found.file)} and move it away by hand.`
    : "";
  return `${NOTED_REFUSAL}${move} ${interruptedForManager(found, worktreePath)}`;
}

/**
 * What the first write of a re-cut could change: HEAD, the index, and the size and times of every path it writes or
 * that differs from HEAD. Undefined when any of it cannot be read, which never compares equal.
 *
 * A status letter alone is not enough: an edited file overwritten with main's content still reads as modified.
 */
export async function recutFingerprint(worktreePath: string, to: string, raw: RawGit): Promise<string | undefined> {
  try {
    const head = await raw(["rev-parse", "--verify", "HEAD"]);
    const index = await raw(["ls-files", "-s", "-z"]);
    const status = await raw(["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"]);
    const writes = await raw(["diff", "--name-only", "-z", "--no-renames", "--end-of-options", "HEAD", to]);
    const names = new Set([...status.split("\0").filter(Boolean).map((rec) => rec.slice(3)), ...writes.split("\0").filter(Boolean)]);
    const marks: string[] = [];
    for (const name of [...names].sort()) {
      try {
        const st = await fs.promises.lstat(path.join(worktreePath, name));
        marks.push(`${name}\0${st.mode} ${st.size} ${st.mtimeMs} ${st.ctimeMs} ${st.ino}`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        marks.push(`${name}\0gone`);
      }
    }
    return JSON.stringify([head, index, status, marks]);
  } catch {
    return undefined;
  }
}

const line = (s: string): string => neutraliseOneLineText(s).replace(/`/g, "'");

/** The most shown of each field of a note: more than a real one holds. A path may be as long as any system takes. */
const FIELD_CAP = { path: 4096, branch: 300, commit: 100, commits: 600 };

/** A text a worker can write, as one line of a message: masked, bounded, and one that was cut says so. The line breaks
 *  are joined between the two masks: joined in front of them, they take what says that a secret is one. */
function oneLine(value: string, cap: number): string {
  return shownLine(value, cap, (masked) => masked.replace(/[\r\n]+/g, " "));
}

/** A value in quotes, so that prose in it does not read as Loom's own. A quote inside becomes `'`. */
const quoted = (shown: string): string => `"${shown.replace(/"/g, "'")}"`;

/** Loom's word behind a value that was cut, outside the quotes. */
const cutNote = (value: string, cap: number): string => (value.length > cap ? `… (cut, it holds ${value.length} characters)` : "");

/** One field of the note for a message: the note is a file a worker can write. */
const field = (value: string, cap: number): string => `${quoted(oneLine(value, cap).replace(/`/g, "'"))}${cutNote(value, cap)}`;

/** A path that came from a file a worker can write, for a message. An ordinary one stands between the quotes byte for
 *  byte, so that a person finds the file. */
export const quotedPath = (file: string): string => `${quoted(oneLine(file, FIELD_CAP.path))}${cutNote(file, FIELD_CAP.path)}`;

/** The command that removes the note, or null where the finished command would not be read as it is written.
 *
 * @decision 9a7fe016 — judge the command as it is printed, after {@link bashPath}: its `/` for `\` takes away the
 * backslash that stood in front of a `[loom:`. */
function removeCommand(file: string): string | null {
  const command = `rm -f -- ${bashPath(file)}`;
  // A backtick ends the quoted command early.
  const asItIs = !file.includes("`") && oneLine(file, FIELD_CAP.path) === file && shownLine(command, command.length) === command;
  return asItIs ? command : null;
}

/** What is said of a note that names another worktree or branch. */
export function foreignNoteText(file: string, marker: RecutMarker): string {
  return `${quotedPath(file)} named another worktree or branch (${field(marker.worktree, FIELD_CAP.path)}, ${field(marker.branch, FIELD_CAP.branch)}), so Loom did not follow it.`;
}

/** The commits of a note, each one masked, then joined and bounded. */
function joined(commits: string[], cap: number): string {
  const all = commits.map((commit) => field(commit, cap)).join(", then ");
  if (all.length <= cap) return all;
  const head = sliceByCodePoints(all, cap);
  // a quote the cut left open is closed
  return `${head}${head.split('"').length % 2 === 0 ? '"' : ""}… (cut, it holds ${commits.length} commits)`;
}

/** The most commits of a note that a way out names in its commands. */
const NAMED_COMMITS_MAX = 16;

/** A path as one single-quoted word for Git Bash. */
const bashPath = (p: string): string => `'${(process.platform === "win32" ? p.replaceAll("\\", "/") : p).replaceAll("'", "'\\''")}'`;

const OPEN_OPERATION_CHECK =
  'for f in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG rebase-merge rebase-apply; do p="$(git rev-parse --git-path $f)"; if [ -e "$p" ]; then echo "open: $f"; fi; done';

/**
 * Any output: the index holds, at some path, what none of `refs` holds there, so somebody staged it. A ref git cannot
 * read prints git's own error, which stops the steps too.
 */
const stagedCheck = (refs: readonly string[]): string =>
  `for r in ${refs.join(" ")}; do git diff --cached --no-renames --name-only $r --; done | LC_ALL=C sort | uniq -c | awk '$1==${refs.length}'`;

/** Names as lines: a line break inside one becomes \001, printed as `<newline>`. No awk is asked to split on NUL. */
const AS_LINES = "| tr '\\n\\0' '\\001\\n'";

/**
 * Ignored files standing where HEAD tracks a file or a folder, or below a tracked file: a reset overwrites them.
 * Names are compared with their case folded, on every system, and printed as they are on disk.
 */
const IGNORED_CHECK =
  "LC_ALL=C.UTF-8 awk 'function say(s){gsub(/\\001/,\"<newline>\",s); print s} {k=tolower($0); n=split(k,a,\"/\"); p=a[1]} " +
  "NR==FNR{t[k]=1; for(i=2;i<=n;i++){d[p]=1; p=p\"/\"a[i]}; next} " +
  "{if(k in d){say($0); next} for(i=1;i<=n;i++){if(i>1)p=p\"/\"a[i]; if(p in t){say($0); next}}}' " +
  `<(git ls-tree -r -z --name-only HEAD ${AS_LINES}) <(git ls-files -z -o -i --exclude-standard ${AS_LINES})`;

/** The manager's way out. */
export function interruptedForManager(found: StandingMarker, worktreePath: string): string {
  const note = found.kind === "unreadable" ? undefined : found.marker;
  const over = found.kind === "ours" ? found.over : undefined;
  const remove = removeCommand(found.file);
  const what = note === undefined
    ? `Loom's note of an interrupted re-cut at ${quotedPath(found.file)} cannot be read (${field(found.kind === "unreadable" ? found.detail : "", FIELD_CAP.path)}).`
    // Each commit is masked by itself: joined first, the next one hides how the one before it ended.
    : `A re-cut was interrupted: branch ${field(note.branch, FIELD_CAP.branch)}, from ${field(note.from, FIELD_CAP.commit)} to ${joined(note.to, FIELD_CAP.commits)}, first at ${field(note.at, FIELD_CAP.commit)}; ` +
      (note.copy ? `the edits it discarded are saved in ${field(note.copy, FIELD_CAP.path)}.` : "it had no edits to save.");
  const made = over
    ? ` Commits were made over the interrupted re-cut, and HEAD is now ${line(over.head)}` +
      (over.commits ? ` (${quoted(shownLine(over.commits, 800, (masked) => masked.split(/\r?\n/).join("; ")).replace(/`/g, "'"))})` : "") +
      ": look whether they take back something of main, or of this branch's own earlier work, before anything lands."
    : "";
  // A name no earlier way out has used: nothing saved before is ever written over.
  const folder = `recut-way-out-${new Date().toISOString().replace(/[-:.]/g, "")}-${randomBytes(3).toString("hex")}`;
  const known = note !== undefined && note.to.length <= NAMED_COMMITS_MAX && [note.from, ...note.to].every((c) => COMMIT_ID.test(c));
  const check = known ? stagedCheck([...new Set([note.from, ...note.to, "HEAD"])]) : "git diff --cached --name-only HEAD --";
  // With no commit to name there is no command: a placeholder in one would be read by the shell.
  const look = known
    ? `look at what this branch differs from main by: \`git diff --stat ${note.to[note.to.length - 1]!} HEAD --\``
    : "compare HEAD with the tip of main, and see what this branch differs from it by (no command is given: the note names no commit to use)";
  return `${what}${made} The worktree is ${worktreePath}. The worker is told only to commit nothing and report blocked. ` +
    "What stands there may be somebody's work: do not treat it as worthless. Way out, in that worktree, in Git Bash, " +
    "each step only after the one before ran as said: " +
    "(1) make sure that nobody is working in that worktree (no session, no editor, no git process), and keep it so until (9); " +
    `then look for an open merge or rebase: \`${OPEN_OPERATION_CHECK}\`. ANY output means STOP and settle it by hand; ` +
    `(2) check what is staged: \`${check}\`. ANY output names a file whose staged version is in none of these commits, so ` +
    "somebody staged it and a reset would lose it: then run nothing of (3) to (8), and go to the last paragraph; " +
    `(3) look for ignored files a reset would overwrite: \`${IGNORED_CHECK}\`. Move each one it names out of the worktree, ` +
    "into a folder of your own, and run it again until it prints nothing; " +
    "(4) remove the index lock only if one is left over: `rm -f -- \"$(git rev-parse --git-path index.lock)\"`; " +
    "(5) copy everything that differs from HEAD into a new folder and compare it: " +
    `\`set -o pipefail; d="$LOOM_PROJECT_WORK_DIR"/${folder} && mkdir -- "$d" && ` +
    "git -c core.safecrlf=false diff --binary HEAD > \"$d\".patch && git -c core.safecrlf=false diff --cached --binary HEAD > \"$d\".staged.patch && " +
    "{ git -c core.safecrlf=false diff --name-only -z --no-renames --diff-filter=d --ignore-submodules=all HEAD; git ls-files -z --others --exclude-standard; } > \"$d\".names && " +
    // `-R` and `diff -r`: an untracked nested repository is listed as a folder, and is copied whole.
    "xargs -0 -r cp -RP --parents -t \"$d\"/ -- < \"$d\".names && xargs -0 -r -I{} diff -r -q --no-dereference -- {} \"$d\"/{} < \"$d\".names`; " +
    "(6) only when (5) ran without a message: `git reset --hard HEAD`; " +
    `(7) ${look}; ` +
    // A path that may not be shown gets no command: one would have to hold it as it is.
    (remove !== null
      ? `(8) then remove the note: \`${remove}\`; `
      : "(8) then remove the note by hand: it is the file named above, and no command is given, since its path would not stand in one as it is; ") +
    "(9) start the card again (if that start names files in the way, do what it says).\n\n" +
    "If (2) printed anything: run (5), which only reads, then write the staged versions out as files with " +
    `\`d="$LOOM_PROJECT_WORK_DIR"/${folder} && git diff --cached --name-only -z --no-renames --diff-filter=d HEAD -- | ` +
    "git checkout-index -z --stdin --prefix=\"$d\".staged/`, and STOP: reset nothing and leave the note. For each file (2) " +
    "named, the folder of (5) holds what was on disk, and the same path below that folder's name with .staged added holds " +
    "what had been staged, up to line ends and filters; the exact content is in the file ending .staged.patch, or git " +
    "cat-file -p :<path> prints it. A file staged as removed has no staged file. A conflicted entry cannot be written out " +
    "(it is called unmerged, and the command fails): stop there and settle it by hand.";
}

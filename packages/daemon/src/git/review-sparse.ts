/**
 * The cut of a REVIEW worktree that leaves some tracked files off disk (a repo's `reviewWorktreeExclude`).
 *
 * Order: `worktree add --no-checkout` under git's own `initializing` lock, `sparse-checkout set`, `checkout`, a
 * check, then `unlock`. The unlock is the commit point: a daemon that dies before it leaves a `locked
 * initializing` record, which every reuse path already refuses (card 009976a4).
 *
 * @decision f6e67afa — the cut is all or nothing: never leave a half-made folder usable, never reuse one.
 */
import fs from "node:fs";
import path from "node:path";
import { canonicalFailureMessage, CanonicalGitRefusal, CanonicalGitWorktreeIdentityRefusal, describeGitFailure, GitOutputTooLargeError, killableCanonicalRaw, treeDeathConfirmed, treeDeathUnconfirmed, WithTimeoutExpiry } from "./bounded.js";
import { shownLine, shownOutputLine } from "./shown-text.js";
import { advise, AGAIN, BEGUN, classify, cutOffAdvice, earlierWrite,identityRefused, ledEntry, MAY_HAVE_BEGUN, type Wrote } from "./review-verdict.js";
import { adminRootOnDisk, FRESH_CUT, linkedGitDir, lstatOrNull, MarkerReadFailed, restoreNote,SPARSE_MARKER, sparsePatterns, takePicture, writeRestoreNote } from "./worktree-admin.js";

/** The lock reason git itself stamps on a `worktree add` in flight. */
const INITIALIZING = "initializing";
/** More changed files than this under the excluded paths: cut the full tree instead. */
export const REVIEW_SPARSE_MAX_KEPT = 2000;

export interface ReviewSparseInfo {
  /** The repo's own patterns, as configured. */
  patterns: string[];
  /** How many tracked files are not on disk; null: it could not be counted. */
  leftOut: number | null;
  /** Files the reviewed branch adds or changes that the patterns cover: put back on disk. */
  kept: number;
}

export type ReviewSparseResult =
  | { ok: true; info: ReviewSparseInfo }
  /** `branchMade`: the fresh branch exists, so the full cut attaches to it instead of creating it. */
  | { ok: false; why: string; branchMade: boolean };

export interface ReviewSparseInput {
  repoPath: string;
  worktreePath: string;
  branch: string;
  /** The reviewed tip the fresh branch starts at. */
  forkFrom: string;
  /** The canonical HEAD, for "what does the reviewed branch change". */
  mainSha: string;
  patterns: string[];
  refTimeoutMs: number;
  checkoutTimeoutMs: number;
  gitFactory?: Parameters<typeof killableCanonicalRaw>[4];
  /** Records the new folder's identity: called before the first git call in it. */
  pin: () => void;
  /** The half-made folder could not be removed: retry or move it. Returns what was done, for the error. */
  onRemoveFailed: () => Promise<string>;
}

type GitFactory = ReviewSparseInput["gitFactory"];

const cEnv = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: "C", LANGUAGE: "C" });

/** A git call run IN a worktree of `repoPath`. */
const gitIn = (repoPath: string, worktreePath: string, gitFactory: GitFactory) =>
  (args: string[], label: string, ms: number): Promise<string> =>
    killableCanonicalRaw(worktreePath, args, ms, label, gitFactory, cEnv(), undefined, repoPath);

/**
 * `<common git folder>/worktrees` as git names it: asked only when it cannot be read from disk. Throws when git
 * cannot tell either.
 *
 * @decision f6e67afa — "could not tell" is never "no folder is marked".
 */
async function adminRootFromGit(repoPath: string, ms: number, gitFactory: GitFactory): Promise<string> {
  // A read-only question; a repository bound to a subfolder has no `.git` of its own, which only this mode passes.
  const out = await killableCanonicalRaw(repoPath, ["rev-parse", "--git-common-dir"], ms, "git rev-parse --git-common-dir", gitFactory, cEnv(), undefined, repoPath, undefined, undefined, { commondirCheck: "advisory-read" });
  const answer = out.replace(/\r?\n$/, "");
  if (answer === "") throw new SilentGit("git named no git folder");
  // git's answer is relative to the REAL folder. Not `--path-format`: an older git prints an unknown option as a line.
  return path.join(path.resolve(fs.realpathSync.native(repoPath), answer), "worktrees");
}

/** Every index entry of the folder, and those git keeps off disk (`S`, or `s` when also assumed unchanged). */
async function listIndex(git: ReturnType<typeof gitIn>, ms: number): Promise<{ total: number; skipped: string[] }> {
  const records = (await git(["ls-files", "-v", "-z"], "git ls-files (skip marks)", ms)).split("\0").filter(Boolean);
  // @decision ba4a3a35 — no record is no answer, never "no file is left out": a sparse folder's marker stays.
  if (records.length === 0) throw new SilentGit("git listed no file");
  return { total: records.length, skipped: records.filter((r) => r.startsWith("S ") || r.startsWith("s ")).map((r) => r.slice(2)) };
}

export type NotOnDisk =
  /** `count` tracked files are not in the folder. */
  | { state: "missing"; count: number; patterns: string[]; unfinished?: boolean }
  /** The folder could not be asked: files may be missing. `unfinished`: a restore also began here and did not end;
   *  "may": it may have, or that could not be told. */
  | { state: "unknown"; kind: "unfinished" | "no-answer" | "mixed"; why: string; unfinished?: boolean | "may" };

const UNFINISHED = "an earlier restore did not finish, so files may be cut off; `git status` names them";
/** A manager's way to have the folder asked again: the spawn or recycle that brought the text has succeeded. */
const LOOK_AGAIN = "Look again with the next recycle. If it stays: ";

/** A warning needs only one reason: a marker that says, may say or cannot say that a restore began. */
function cannotTell(why: string, kind: "unfinished" | "no-answer" | "mixed", wrote: Wrote): NotOnDisk {
  const also = wrote !== "no" && kind !== "unfinished";
  const sentence = wrote === "yes" ? BEGUN : wrote === "may" ? MAY_HAVE_BEGUN : null;
  const said = also && sentence && !why.includes(sentence) ? `${why.replace(/\.+$/, "")}. ${sentence}` : why;
  return { state: "unknown", kind, why: said, ...(also ? { unfinished: wrote === "yes" ? true : "may" as const } : {}) };
}

/** git answered nothing at all, where an answer was due. */
class SilentGit extends Error {}

/**
 * git was asked and gave no answer: a time limit, a git that could not start, or one that said nothing. Anything
 * else repeats on another try: a refusal of Loom's own, a quarantine, an error git did print.
 */
function gaveNoAnswer(e: unknown): boolean {
  if (e instanceof GitOutputTooLargeError) return false;
  if (e instanceof WithTimeoutExpiry || e instanceof SilentGit || treeDeathConfirmed(e) || treeDeathUnconfirmed(e)) return true;
  const { syscall, message, gitExitCode } = e as { syscall?: unknown; message?: string; gitExitCode?: unknown };
  if (typeof syscall === "string" && syscall.startsWith("spawn")) return true;
  // Loom's own texts: a git that ended just after its time limit, or one that left with a code and printed nothing.
  if (/^git [^\n]* exceeded \d+ms \(git child killed\)$/.test(message ?? "")) return true;
  return gitExitCode !== undefined && /^git [^\n]* exited with code (-?\d+|null)$/.test(message ?? "");
}

/** A refusal's reason that says a pointer was really found where none belongs. */
const POINTER_FOUND = /carries its own "commondir"|commondir (is "|resolves to )/;
/** A refusal's reason that says a read failed. */
const READ_FAILED = /cannot be read|could not be read|no readable|cannot be lstat-ed|could not lstat|cannot be opened/;

/**
 * Why git could not be asked, for a manager. A refusal of Loom's own is passed on with its remedy, its text uncut; the
 * one about a planted pointer only where a pointer was found.
 */
function reasonOf(e: unknown, mayHaveWritten: boolean): string {
  if (!(e instanceof CanonicalGitRefusal)) return firstLine(e);
  // The templates end the reason with their own full stop.
  const read = e.message.split(/\r?\n/, 1)[0]!.replace(/\.+$/, "");
  // Masked before the line is taken out: the `@` that makes an address one may stand on the next.
  const text = shownLine(e.message, Number.POSITIVE_INFINITY).replace(/\.+$/, "");
  const got = { ...describeGitFailure(e), text };
  const noPointer = !got.workTree && !got.identityMismatch && !got.pinMismatch && !POINTER_FOUND.test(read);
  // Something that could not be read may be read the next time: that is never "do not retry".
  const said = noPointer && READ_FAILED.test(read) ? `${AGAIN}refused, nothing changed: ${text}. The Platform Lead or the owner has to look.`
    : noPointer && got.commondirRedirect ? `refused, nothing changed: ${text}. Do not retry: the Platform Lead or the owner has to look.`
    : canonicalFailureMessage(got, text);
  // "nothing changed" speaks of that one call; beside an earlier write it would read as said of the folder.
  return mayHaveWritten ? said.replace(/,? nothing changed/, "") : said;
}

/**
 * What an EXISTING folder lacks, asked of the folder itself; null when nothing. A folder that was never given a
 * sparse-checkout file is not asked. `patterns` are as the file has them: worker-writable. Never throws.
 */
export async function readNotOnDisk(input: Parameters<typeof askFolder>[0]): Promise<NotOnDisk | null> {
  const got = await askFolder(input);
  // The reason goes to a manager and the log: a path or a name in it is a worker's to choose.
  return got?.state === "unknown" ? { ...got, why: shownOutputLine(got.why) } : got;
}

async function askFolder(input: { repoPath: string; worktreePath: string; refTimeoutMs: number; gitFactory?: GitFactory }): Promise<NotOnDisk | null> {
  const { repoPath, worktreePath, refTimeoutMs, gitFactory } = input;
  let entry: string | null = null;
  let wrote: Wrote = "no";
  try {
    // A `.git` directory rules nothing out here: a marked entry may name this folder whatever its `.git` is.
    const root = adminRootOnDisk(repoPath) ?? await adminRootFromGit(repoPath, refTimeoutMs, gitFactory);
    const picture = takePicture(repoPath, worktreePath, root, { notice: true });
    const verdict = classify(picture);
    const earlier = earlierWrite(picture);
    if (verdict.kind === "refused") {
      const why = advise(picture, verdict.state, earlier.wrote, verdict.again).text.replace(AGAIN, LOOK_AGAIN);
      return cannotTell(earlier.unread ? `${why} ${earlier.unread}.` : why, "mixed", earlier.wrote);
    }
    const { led } = picture;
    if (verdict.kind === "cut") {
      // Whether a restore was cut off cannot be told, whatever git lists.
      if (earlier.unread) return cannotTell(earlier.unread, "mixed", earlier.wrote);
      wrote = earlier.wrote;
      entry = verdict.gitDir;
    } else {
      // A sparse checkout with no marker (the person's own, or a removed marker) is told too.
      if (led?.kind !== "entry") return led ? cannotTell(led.why, "mixed", "no") : null;
      if (picture.sparseFile === "no") return null;
      if (picture.sparseFile === "unknown") return cannotTell(`its git entry could not be looked into (${picture.sparseFileWhy}); look again with the next recycle`, "mixed", "no");
      // Another folder's entry answers nothing about this one, and plain git in the folder still works.
      const names = ledEntry(picture)?.names;
      if (names !== "yes") {
        return cannotTell(names === "uncompared" ? "its git entry could not be compared with this folder's path; look again with the next recycle"
          : names === "failed" ? "its git entry's back-pointer could not be read; look again with the next recycle"
          : "its git entry does not name this folder", "mixed", "no");
      }
      entry = led.gitDir;
    }
    const { skipped } = await listIndex(gitIn(repoPath, worktreePath, gitFactory), refTimeoutMs);
    const unfinished = wrote === "yes";
    if (skipped.length === 0) {
      // Nothing left out, but a restore that did not finish can have left files cut off.
      return unfinished ? cannotTell(UNFINISHED, "unfinished", "yes") : null;
    }
    return { state: "missing", count: skipped.length, patterns: sparsePatterns(entry), ...(unfinished ? { unfinished } : {}) };
  } catch (e) {
    if (e instanceof CanonicalGitWorktreeIdentityRefusal) return cannotTell(identityRefused(worktreePath, entry, wrote), "mixed", wrote);
    return cannotTell(reasonOf(e, wrote !== "no").replace(AGAIN, LOOK_AGAIN), gaveNoAnswer(e) ? "no-answer" : "mixed", wrote);
  }
}

export interface RestoreFullTreeInput {
  repoPath: string;
  worktreePath: string;
  refTimeoutMs: number;
  /** The bound for writing the files back, from the number of tracked files. */
  checkoutTimeoutMs: (fileCount: number) => number;
  gitFactory?: GitFactory;
}

/**
 * `why`: for a manager, with what a person does. `reason`: the same without any step, for the worker in the folder.
 * `wrote`: git was told to write the folder's files, in this run or an earlier one.
 */
type Restored = { ok: true } | { ok: false; why: string; reason: string; wrote?: boolean };

const restoring = new Map<string, Promise<Restored>>();

/**
 * Put every tracked file back into a folder Loom cut sparse, and check that none is missing. A folder without the
 * marker is left alone, with no git call, and in a repository that holds no marker at all the folder's own files are
 * not even read. Calls for one folder share one run.
 *
 * @decision f6e67afa — no implementing worker, gate or landing uses a sparse review folder.
 */
export function restoreFullTree(input: RestoreFullTreeInput): Promise<Restored> {
  const running = restoring.get(input.worktreePath);
  if (running) return running;
  const run = restoreOnce(input)
    // One exit for every reason: what a write leaves to say, and a path or a file name is a worker's to choose.
    .then((r) => {
      if (r.ok) return r;
      const said = (text: string): string => shownOutputLine(r.wrote && !text.includes(BEGUN) ? `${text} ${BEGUN}` : text);
      return { ...r, why: said(r.why), reason: said(r.reason) };
    })
    .finally(() => restoring.delete(input.worktreePath));
  restoring.set(input.worktreePath, run);
  return run;
}

async function restoreOnce(input: RestoreFullTreeInput): Promise<Restored> {
  const { repoPath, worktreePath, refTimeoutMs, checkoutTimeoutMs, gitFactory } = input;
  // Set once git has answered in the folder's own entry: only then can a refusal say how a person finishes by hand.
  let byHandFor: string | null = null;
  let entry: string | null = null;
  let wrote = false;
  let earlierRun: Wrote = "no";
  const byHand = (file: string): string =>
    `To finish it by hand: run \`git sparse-checkout disable\` in ${worktreePath}, look at \`git status\` there, then delete ${file}`;
  try {
    // Where the disk cannot tell, git is asked once; if it cannot tell either, this throws and the folder is refused.
    const root = adminRootOnDisk(repoPath) ?? await adminRootFromGit(repoPath, refTimeoutMs, gitFactory);
    const picture = takePicture(repoPath, worktreePath, root);
    const verdict = classify(picture);
    if (verdict.kind === "none") return { ok: true };
    const earlier = earlierWrite(picture);
    earlierRun = earlier.wrote;
    wrote = earlierRun === "yes";
    if (verdict.kind === "refused") {
      const why = advise(picture, verdict.state, earlier.wrote, verdict.again).text;
      const reason = earlier.wrote === "may" ? `${verdict.state}. ${MAY_HAVE_BEGUN}` : verdict.state;
      return { ok: false, why: earlier.unread ? `${why} ${earlier.unread}.` : why, reason: earlier.unread ? `${reason.replace(/\.$/, "")}. ${earlier.unread}` : reason, wrote };
    }
    const { gitDir } = verdict;
    const marker = path.join(gitDir, SPARSE_MARKER);
    entry = gitDir;
    const git = gitIn(repoPath, worktreePath, gitFactory);
    const before = await listIndex(git, refTimeoutMs);
    byHandFor = marker;
    // Noted before git writes: a run that is ended half way can leave a cut-off file, which git then reads as an edit.
    const note = restoreNote(marker);
    const listed = note === "unfinished" || note === null ? [] : note;
    const missing = [...new Set([...listed, ...before.skipped])];
    // A marker that already says "unfinished" is kept: a list written over it would say which files, and none are known.
    if (note !== "unfinished" && !writeRestoreNote(marker, missing)) {
      const reason = `the list of ${missing.length} file(s) to be written is too large to note`;
      return { ok: false, why: `${reason}. ${byHand(marker)}`, reason, wrote };
    }
    wrote = true;
    try {
      await git(["sparse-checkout", "disable"], "git sparse-checkout disable", checkoutTimeoutMs(before.total));
    } catch (e) {
      const lock = path.join(gitDir, "index.lock");
      // A refusal of Loom's own goes out as it is: no lock is to be deleted and nothing retried.
      if (e instanceof CanonicalGitRefusal || !lstatOrNull(lock)) throw e;
      // git wrote between the two: a NEW picture.
      const after = takePicture(repoPath, worktreePath, root);
      const now = classify(after);
      const state = now.kind === "refused" ? now.state : "a git that was ended left its lock";
      const said = advise(after, state, "yes", now.kind === "refused" && now.again);
      const reason = `${firstLine(e)}, and its index.lock is still there`;
      // Where nothing is to be changed, no step stands beside it.
      if (said.mixed) return { ok: false, why: `${firstLine(e)}. ${said.text}`, reason, wrote };
      // @decision f6e67afa — the ONE git file a refusal says to delete: a stale lock, as git itself advises.
      return { ok: false, why: `${firstLine(e)}. Only if no git runs in that folder any more (stop its worker first): delete ${lock} and retry. If that does not help: ${said.text}`, reason, wrote };
    }
    const after = await listIndex(git, refTimeoutMs);
    // git looks at the files itself: the daemon opens no path the index names.
    const deleted = new Set((await git(["ls-files", "--deleted", "-z"], "git ls-files (deleted)", refTimeoutMs)).split("\0"));
    const gone = before.skipped.filter((f) => deleted.has(f));
    if (after.skipped.length > 0 || gone.length > 0) {
      const reason = `${Math.max(after.skipped.length, gone.length)} tracked file(s) are still not on disk`;
      return { ok: false, why: `${reason}. ${byHand(marker)}`, reason, wrote };
    }
    // @decision f6e67afa — after an interrupted restore a formerly missing file that reads as changed may be cut off.
    if (note !== null) {
      const changed = new Set((await git(["ls-files", "--modified", "-z"], "git ls-files (modified)", checkoutTimeoutMs(before.total))).split("\0").filter(Boolean));
      // With no list, every changed file is suspect.
      const suspect = note === "unfinished" ? [...changed] : missing.filter((f) => changed.has(f));
      if (suspect.length > 0) {
        const named = suspect.slice(0, 10).map((f) => JSON.stringify(f)).join(", ");
        const reason = `an earlier restore did not finish, and ${suspect.length} file(s) it may have been writing read as changed: ${named}${suspect.length > 10 ? ", …" : ""}`;
        return { ok: false, why: `${reason}. Check them (\`git diff\`), and restore or commit what is wanted; to keep a change uncommitted, delete ${marker}`, reason, wrote };
      }
    }
    fs.unlinkSync(marker);
    return { ok: true };
  } catch (e) {
    if (e instanceof CanonicalGitWorktreeIdentityRefusal) {
      return { ok: false, why: identityRefused(worktreePath, entry, wrote ? "yes" : earlierRun), reason: "its git data no longer matches the identity Loom recorded when it cut it", wrote };
    }
    // A marker seen and not read, whatever stopped here: said as the kickoff says it. After a write BEGUN is added.
    const may = (text: string): string => (!wrote && earlierRun === "may" ? `${text.replace(/\.+$/, "")}. ${MAY_HAVE_BEGUN}` : text);
    // Nor where the note could not be read: what a person would finish rests on what it says.
    if (e instanceof MarkerReadFailed) return { ok: false, wrote, why: may(`${e.message}. Try again once. If it stays: a person has to look at that file.`), reason: may(e.message) };
    // No step by hand after a refusal of Loom's own: it would run git where Loom will not.
    const byItself = byHandFor === null || e instanceof CanonicalGitRefusal;
    const said = reasonOf(e, wrote || earlierRun !== "no");
    return { ok: false, wrote, why: may(byItself ? said : `${said}. If a retry does not help: ${byHand(byHandFor!)}`), reason: may(firstLine(e)) };
  }
}

/**
 * For a folder that reads dirty: what to say instead of "commit or discard" where a marker says, or may say, that a
 * restore began; else null. Writes nothing. Never throws: where git's folder cannot even be named, nothing is claimed.
 */
export async function readCutOff(input: { repoPath: string; worktreePath: string; refTimeoutMs: number; gitFactory?: GitFactory }): Promise<string | null> {
  const { repoPath, worktreePath, refTimeoutMs, gitFactory } = input;
  try {
    const root = adminRootOnDisk(repoPath) ?? await adminRootFromGit(repoPath, refTimeoutMs, gitFactory);
    const picture = takePicture(repoPath, worktreePath, root);
    const { wrote } = earlierWrite(picture);
    return wrote === "yes" || wrote === "may" ? shownOutputLine(cutOffAdvice(picture, wrote)) : null;
  } catch {
    return null;
  }
}

/** A tracked path as one literal line of a sparse-checkout file (gitignore syntax). */
export function sparseIncludeLine(file: string): string {
  return `/${file.replace(/[\\*?[\]]/g, "\\$&").replace(/ $/, "\\ ")}`;
}

/** git's or the file system's first line, masked before it is cut: it goes to an answer, a kickoff and the log. */
const firstLine = (e: unknown): string => shownLine(String((e as CanonicalGitRefusal)?.message ?? e), 300);
const onDisk = (root: string, file: string): boolean => {
  try { fs.lstatSync(path.join(root, file)); return true; } catch { return false; }
};
/** 40,000 lstat calls in one go held the daemon's thread for 500 ms (measured, win32): 4,000 are about 50 ms. */
const LSTATS_AT_ONCE = 4000;
async function notOnDiskOf(root: string, files: string[]): Promise<string[]> {
  const absent: string[] = [];
  for (let from = 0; from < files.length; from += LSTATS_AT_ONCE) {
    if (from > 0) await new Promise((resume) => setImmediate(resume));
    absent.push(...files.slice(from, from + LSTATS_AT_ONCE).filter((f) => !onDisk(root, f)));
  }
  return absent;
}

/**
 * Cut `worktreePath` sparse. MUST run inside the canonical lock (the lock sweep and every other add rely on it).
 * On `ok:false` nothing is left at `worktreePath`. Throws when that cannot be guaranteed (a git child that may
 * still be writing, or a folder that could not be removed): the spawn fails with the cut's own reason.
 */
export async function cutSparseReviewWorktree(input: ReviewSparseInput): Promise<ReviewSparseResult> {
  const { repoPath, worktreePath, branch, forkFrom, patterns, refTimeoutMs, checkoutTimeoutMs, gitFactory } = input;
  const main = (args: string[], label: string, ms = refTimeoutMs): Promise<string> =>
    killableCanonicalRaw(repoPath, args, ms, label, gitFactory, cEnv());
  const run = gitIn(repoPath, worktreePath, gitFactory);
  const inTree = (args: string[], label: string, ms = refTimeoutMs): Promise<string> => run(args, label, ms);
  try {
    await main(["-c", "worktree.useRelativePaths=false", "worktree", "add", "--no-checkout", "--lock", "--reason", INITIALIZING, worktreePath, "-b", branch, forkFrom], "git worktree add (review, no checkout)", checkoutTimeoutMs);
    input.pin();
    // Written before the first file is left out, so no sparse folder of Loom's is ever without it.
    const root = adminRootOnDisk(repoPath) ?? await adminRootFromGit(repoPath, refTimeoutMs, gitFactory);
    fs.writeFileSync(path.join(linkedGitDir(repoPath, worktreePath, root), SPARSE_MARKER), FRESH_CUT, { flag: "wx" });
    await inTree(["sparse-checkout", "set", "--no-cone", "/*", ...patterns.map((p) => `!${p}`)], "git sparse-checkout set");
    await inTree(["checkout", branch, "--"], "git checkout (review)", checkoutTimeoutMs);

    // Every file the reviewed branch adds or changes is on disk, whatever the patterns say.
    const changed = (await inTree(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=d", "--end-of-options", `${input.mainSha}...HEAD`, "--"], "git diff (reviewed files)")).split("\0").filter(Boolean);
    // No change at all: the reviewed commit is already on the checkout's HEAD, so what the review is of cannot be told.
    if (changed.length === 0 && (await inTree(["diff", "--name-only", "-z", "--no-renames", "--end-of-options", `${input.mainSha}...HEAD`, "--"], "git diff (reviewed changes)")) === "") {
      throw new Error("the reviewed commit changes nothing against the checkout's HEAD, so which files the review needs cannot be told");
    }
    const missing = await notOnDiskOf(worktreePath, changed);
    if (missing.length > 0) {
      if (missing.length > REVIEW_SPARSE_MAX_KEPT) throw new Error(`the reviewed branch changes ${missing.length} files under the excluded paths (limit ${REVIEW_SPARSE_MAX_KEPT})`);
      if (missing.some((f) => /[\r\n]/.test(f))) throw new Error("a reviewed file name holds a line feed");
      const file = path.resolve(worktreePath, (await inTree(["rev-parse", "--git-path", "info/sparse-checkout"], "git rev-parse --git-path")).replace(/\r?\n$/, ""));
      fs.appendFileSync(file, `${missing.map(sparseIncludeLine).join("\n")}\n`);
      await inTree(["sparse-checkout", "reapply"], "git sparse-checkout reapply", checkoutTimeoutMs);
      // Every one of them: a gitlink has no file, but its folder is there after a checkout.
      const still = await notOnDiskOf(worktreePath, missing);
      if (still.length > 0) throw new Error(`${still.length} reviewed file(s) are still not on disk`);
    }
    const status = await inTree(["status", "--porcelain", "-z", "--untracked-files=normal"], "git status (review cut)", checkoutTimeoutMs);
    if (status !== "") throw new Error("the new worktree does not read clean");
    // Information only: a count that cannot be had (a slow or huge listing) never fails a finished cut.
    let leftOut: number | null = null;
    try {
      leftOut = (await inTree(["ls-files", "-v", "-z"], "git ls-files (review cut)", checkoutTimeoutMs)).split("\0").filter((r) => r.startsWith("S ")).length;
    } catch (e) {
      if (treeDeathUnconfirmed(e)) throw e;
    }
    await main(["worktree", "unlock", worktreePath], "git worktree unlock (review cut)");
    return { ok: true, info: { patterns: [...patterns], leftOut, kept: missing.length } };
  } catch (e) {
    // A child that may still be writing must not be raced by a removal.
    if (treeDeathUnconfirmed(e)) throw e;
    if (fs.existsSync(worktreePath)) {
      // Ours, made above and holding only what git wrote. `-f -f` also removes the record we locked.
      try {
        await main(["worktree", "remove", worktreePath, "-f", "-f"], "git worktree remove (failed review cut)", checkoutTimeoutMs);
      } catch (cleanupErr) {
        const done = treeDeathUnconfirmed(cleanupErr) ? "a git child may still be running, so nothing else was touched" : await input.onRemoveFailed();
        throw new Error(`${firstLine(e)} (and the half-made review worktree could not be removed: ${firstLine(cleanupErr)}; ${done})`, { cause: e });
      }
    }
    const branchMade = (await main(["branch", "--list", "--end-of-options", branch], "git branch --list")).trim() !== "";
    return { ok: false, why: firstLine(e), branchMade };
  }
}

/**
 * Does git's answer to "which repo is this folder in?" match what is on disk? The disk half, for the
 * NON-canonical callers that decide a binding or a write on that answer (the vault checks, the vault
 * committer, the operational-home guard). Asks git only to read a named config file: the repo question is
 * `verifiedToplevel` (reader.ts) and the committer's own probes. The canonical merge path has its own check (`assertExpectedWorkTree`, bounded.ts).
 *
 * @decision e96aebf2 — never take "not a repository" or a toplevel from git alone: compare with the walk
 * up for `.git`. A failed or timed-out git, and a `.git` that cannot be read, are "could not be checked",
 * never "no repository" and never "fine".
 */
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { readGitPointerFileSync } from "./repo-lock.js";
import { readBoundedRegularFileSync } from "../fs-bounded-read.js";
import { localReadGitEnv, stripRepoLocationEnv, resolveGitBinaryForSpawn } from "./bounded.js";
import { loadBinLib } from "../home-lock.js";
import { LOOM_HOME } from "../paths.js";
import { maskCredentials } from "../security/mask-credentials.js";
import { maskedHead } from "./shown-text.js";

const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);

/** git's own ways of saying "there is no work tree here" (English: the probes pin LC_ALL=C). */
export const GIT_SAYS_NO = /not a git repository|must be run in a work tree/i;

/** Only these two codes mean a path is not there. Anything else is a read that failed. */
export function isAbsent(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? "read error";

function realOrNull(p: string): string | null {
  try { return fs.realpathSync.native(p); } catch { return null; }
}

/** `unknown`: it could not be checked. Never read it as `different`. */
export type Sameness = "same" | "different" | "unknown";

interface FileIdentity { dev: bigint; ino: bigint; tail: string[]; unc: boolean }
/** The file identity of the agent-session real-home refusal (card c8986e40), loaded from the one copy. */
const identity = (await loadBinLib("canonical-home.mjs")) as {
  /** `null`: the path cannot be asked. */
  fileIdentity(p: string): FileIdentity | null;
  sameIdentity(a: FileIdentity, b: FileIdentity): boolean;
};

const localDrive = (p: string): string | undefined => (process.platform === "win32" ? /^[a-z]:/i.exec(p)?.[0].toLowerCase() : undefined);

/**
 * Two REAL paths on two different local drive letters. Node reports `dev` 0 for both and NTFS hands out the same
 * file ids on every volume, so only the letter tells them apart. A UNC spelling has no letter: identity decides.
 */
const otherDrive = (a: string, b: string): boolean => {
  const x = localDrive(a);
  const y = localDrive(b);
  return x !== undefined && y !== undefined && x !== y;
};

/**
 * Do `a` and `b` name the same folder or file? Equal real paths say yes; otherwise the file identity does, which
 * also sees through a second spelling no path text can match (a UNC share of a local folder).
 *
 * @decision e96aebf2 — never compare git dirs or roots by path text alone: text is one way to be equal, never
 * the only one. The identity rules are c8986e40's; never write a second comparison.
 */
export function compareOnDisk(a: string, b: string): Sameness {
  return new DiskView().compare(a, b);
}

export const samePathOnDisk = (a: string, b: string): boolean => compareOnDisk(a, b) === "same";

/**
 * The disk questions of ONE judgement, each path asked once. `dead` is shared by the judgements of one commit:
 * what did not answer is not asked again.
 *
 * @decision e96aebf2 — never ask below a root that already failed: a share whose host is silent blocks the
 * whole daemon once per call.
 */
export class DiskView {
  private readonly reals = new Map<string, string | null>();
  private readonly ids = new Map<string, FileIdentity | null>();
  constructor(private readonly dead: Set<string> = new Set()) {}

  private real(p: string): string | null {
    let r = this.reals.get(p);
    if (r === undefined) this.reals.set(p, (r = realOrNull(p)));
    return r;
  }

  private identify(p: string): FileIdentity | null {
    let id = this.ids.get(p);
    if (id === undefined) this.ids.set(p, (id = identity.fileIdentity(p)));
    return id;
  }

  /** Can `p` be told apart from others by identity? */
  known(p: string): boolean {
    const id = this.identify(p);
    return id !== null && id.ino !== 0n;
  }

  isDead(p: string): boolean {
    const abs = path.resolve(p);
    return this.dead.has(fold(path.parse(abs).root)) || this.dead.has(fold(abs));
  }

  /**
   * Can `p` be asked? `gone`: its root does not answer (a drive that is not there, a dead share).
   * `unreadable`: the root answers and `p` is refused: it is there, or may be.
   */
  reach(p: string): "ok" | "gone" | "unreadable" {
    if (this.isDead(p)) return "gone";
    const abs = path.resolve(p);
    const root = path.parse(abs).root;
    if (this.identify(root) === null) {
      this.dead.add(fold(root));
      return "gone";
    }
    if (this.identify(abs) !== null) return "ok";
    try {
      fs.statSync(abs);
    } catch (e) {
      if (isAbsent(e)) {
        this.dead.add(fold(abs)); // below a file: no identity, and nothing there to ask again
        return "gone";
      }
    }
    return "unreadable";
  }

  compare(a: string, b: string): Sameness {
    const ra = this.real(a);
    const rb = this.real(b);
    if (ra !== null && rb !== null) {
      if (fold(ra) === fold(rb)) return "same";
      if (otherDrive(ra, rb)) return "different";
    }
    return this.sameFile(a, b);
  }

  /** {@link compare} by identity alone, for two paths that are real already. */
  sameFile(a: string, b: string): Sameness {
    if (!this.known(a) || !this.known(b)) return "unknown";
    if (otherDrive(a, b)) return "different";
    return identity.sameIdentity(this.identify(a)!, this.identify(b)!) ? "same" : "different";
  }

  /** Is the real path `p` the folder `root` or inside it, by identity at some level on the way up? */
  atOrUnder(p: string, root: string): boolean {
    if (!this.known(root)) return false;
    for (let current = p; ; current = path.dirname(current)) {
      if (!otherDrive(current, root) &&this.known(current) && identity.sameIdentity(this.identify(current)!, this.identify(root)!)) return true;
      if (path.dirname(current) === current) return false;
    }
  }
}

/** Is `p` the folder `root` or inside it, by identity at each level on the way up? */
export function atOrUnderOnDisk(p: string, root: string): Sameness {
  let unknown = false;
  for (let current = p; ; current = path.dirname(current)) {
    const is = compareOnDisk(current, root);
    if (is === "same") return "same";
    unknown ||= is === "unknown";
    if (path.dirname(current) === current) return unknown ? "unknown" : "different";
  }
}

/** git's `git_env_bool` for a set variable. */
const envOn = (v: string | undefined): boolean => v !== undefined && !/^(|0|false|no|off)$/i.test(v.trim());

export type DotGitRoot =
  | { kind: "found"; root: string }
  | { kind: "none" }
  /** The walk hit something it could not read at `at`: neither "a .git is there" nor "none is". */
  | { kind: "unchecked"; at: string; why: string };

/**
 * The first folder, walking up from `start`'s real path, that holds a `.git` (folder, file or link). Reads no
 * git config, so no setting can move it. Unlike `resolveTrustedToplevel` it accepts a `.git` FILE: linked
 * worktrees and submodules are ordinary here. On POSIX it stops at a file system boundary as git does.
 */
export function findDotGitRoot(start: string): DotGitRoot {
  const unread = (at: string, e: unknown): DotGitRoot => ({ kind: "unchecked", at, why: `${quoteInertPath(at)} cannot be read (${codeOf(e)})` });
  let current: string;
  let device: number | null = null;
  try {
    current = fs.realpathSync.native(path.resolve(start));
    if (process.platform !== "win32" && !envOn(process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM)) device = fs.statSync(current).dev;
  } catch (e) {
    return isAbsent(e) ? { kind: "none" } : unread(path.resolve(start), e);
  }
  for (;;) {
    try {
      fs.lstatSync(path.join(current, ".git"));
      return { kind: "found", root: current };
    } catch (e) {
      if (!isAbsent(e)) return unread(current, e);
    }
    const parent = path.dirname(current);
    if (parent === current) return { kind: "none" };
    if (device !== null) {
      try {
        if (fs.statSync(parent).dev !== device) return { kind: "none" };
      } catch (e) {
        return unread(parent, e);
      }
    }
    current = parent;
  }
}

export type DotGit =
  /** There is no `<root>/.git`. */
  | { kind: "absent" }
  /** It is there but cannot be read, is too large or malformed, or leads nowhere ({@link Unread}). */
  | Unread
  /** `gitDir` and `commonDir` (where refs and objects are written) are real paths. `indirect`: a pointer or a
   *  link is involved, so git's own `--git-common-dir` is worth comparing. `foreign`: they belong to someone
   *  else; `reaches` then names what a link inside them leads out to. */
  | { kind: "ok"; gitDir: string; commonDir: string; indirect: boolean }
  | { kind: "foreign"; gitDir: string; commonDir: string; why: string; reaches?: string[] };

/** A `.git` that could not be judged. `gone`: it leads to a target that is not there, which matters only when
 *  the question is about SOMEBODY ELSE'S repo; `entry` is then the git dir whose own repo may still be there. */
export interface Unread { kind: "unchecked"; why: string; gone?: boolean; entry?: string }

class Unjudged extends Error {
  constructor(message: string, readonly gone = false, readonly entry?: string) { super(message); }
}

const isDenied = (e: unknown): boolean => ["EACCES", "EPERM"].includes(codeOf(e));

/**
 * Did resolving `p` fail because nothing is there: it is absent, or its root does not answer (measured on win32:
 * a missing drive is ENOENT, a dead share or unknown host UNKNOWN for the path and for its root)? A refused read
 * is never "gone".
 */
function targetGone(p: string, e: unknown): boolean {
  if (isAbsent(e)) return true;
  if (isDenied(e)) return false;
  try {
    fs.statSync(path.parse(path.resolve(p)).root);
    return false;
  } catch (atRoot) {
    return !isDenied(atRoot);
  }
}

/** A git pointer file's text with its line end removed, as git reads it; `null` when it is not there. */
function pointerText(file: string): string | null {
  const read = readGitPointerFileSync(file);
  if (read.ok) return read.text.replace(/[\r\n]+$/, "");
  if (read.reason === "absent") return null;
  const why = read.reason === "oversize" ? "is too large" : read.reason === "unreadable" ? "cannot be read" : "is not a plain file";
  throw new Unjudged(`${quoteInertPath(file)} ${why}`);
}

/** Is `p` there? Throws {@link Unjudged} when that cannot be told. */
function present(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    if (isAbsent(e)) return false;
    throw new Unjudged(`${quoteInertPath(p)} cannot be read (${codeOf(e)})`);
  }
}

/** `entry`: the git dir to judge when `p` turns out to be gone. */
function realDir(p: string, from: string, entry: string = p): string {
  try {
    return fs.realpathSync.native(p);
  } catch (e) {
    throw new Unjudged(isAbsent(e)
      ? `${quoteInertPath(from)} points to ${quoteInertPath(p)}, which is not there`
      : `${quoteInertPath(p)} cannot be read (${codeOf(e)})`, targetGone(p, e), entry);
  }
}

/** Where the link or junction at `p` points; `p` itself when it is not one. */
function linkTarget(p: string): string {
  try { return path.resolve(path.dirname(p), fs.readlinkSync(p)); } catch { return p; }
}

/** Is the real path `p` the real folder `root` or inside it? */
function atOrUnder(p: string, root: string): boolean {
  const a = fold(p);
  const b = fold(root);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/** One character of a branch name: everything but what git itself refuses in a ref. */
const REF_CHARS = "[^\\x00-\\x20\\x7f~^:?*[\\\\]";

/**
 * The branch a ref file (or HEAD) names: a `ref:` line, or an old-style symlink's text. `null`: not there, or
 * it holds a commit id.
 *
 * @decision e96aebf2 — a positive rule: a commit id or `ref: refs/heads/<name>`, at every step of a chain.
 * Anything else is "could not be checked", never "no symref": a commit would write whatever it names.
 */
function symrefTarget(file: string): string | null {
  if (!present(file)) return null;
  const stat = fs.lstatSync(file);
  if (stat.isDirectory()) return null;
  const text = stat.isSymbolicLink() ? `ref: ${fs.readlinkSync(file).replace(/\\/g, "/")}` : pointerText(file);
  if (text === null) return null;
  if (/^[0-9a-f]{40}([0-9a-f]{24})?\s*$/i.test(text)) return null;
  // Only what git itself refuses in a ref name is excluded: `\S` would also refuse a no-break space, which git allows.
  const ref = new RegExp(`^ref:[ \\t]*(refs/heads/${REF_CHARS}+)[ \\t\\r\\n]*$`).exec(text)?.[1];
  if (ref === undefined || ref.split("/").some((p) => p === "" || p === "." || p === ".." || p.includes("\\"))) {
    throw new Unjudged(`${quoteInertPath(file)} is neither a commit id nor a branch below refs/heads`);
  }
  return ref;
}

/** The refs a commit through `HEAD` passes, ending in the one it writes. */
function refChain(gitDir: string, commonDir: string): string[][] {
  const chain: string[][] = [];
  let ref = symrefTarget(path.join(gitDir, "HEAD"));
  while (ref !== null) {
    if (chain.length === 5) throw new Unjudged(`${quoteInertPath(path.join(gitDir, "HEAD"))} leads through too many refs`);
    const parts = ref.split("/");
    chain.push(parts);
    // A ref folder leading outside is caught by the walk below; do not read through it here.
    ref = symrefTarget(path.join(commonDir, ...parts));
  }
  return chain;
}

/** Far above any real list: compaction keeps a reftable stack to a handful of tables. */
const MAX_TABLE_LIST_BYTES = 1024 * 1024;

/**
 * Every line of a reftable `tables.list` is a bare file name. git accepts a relative path there, and its
 * compaction then DELETES the table it names, in whatever repository that is.
 *
 * @decision e96aebf2 — never accept a separator, `..` or a drive in a `tables.list` line.
 */
function bareTableNames(gitDir: string): void {
  const file = path.join(gitDir, "reftable", "tables.list");
  if (!present(file)) return;
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_TABLE_LIST_BYTES) throw new Unjudged(`${quoteInertPath(file)} is not a plain table list`);
  const bad = fs.readFileSync(file, "utf8").split("\n").map((l) => l.replace(/\r$/, "")).find((l) => /[/\\:]/.test(l) || l === "..");
  if (bad !== undefined) throw new Unjudged(`${quoteInertPath(file)} names a table outside its own folder`);
}

/** Is `p` a git dir (its own `HEAD` and `refs`), or inside one? */
function insideGitDir(p: string): boolean {
  for (let up = p; path.dirname(up) !== up; up = path.dirname(up)) {
    if (present(path.join(up, "HEAD")) && present(path.join(up, "refs"))) return true;
  }
  return false;
}

/** Is the real path `p` Loom's home or inside it, by identity? Throws when the home cannot be asked. */
function insideLoomHome(p: string): boolean {
  const look = new DiskView();
  if (!look.known(LOOM_HOME)) throw new Unjudged(`whether ${quoteInertPath(p)} is inside Loom's home cannot be read`);
  return look.atOrUnder(p, LOOM_HOME);
}

/**
 * Where a commit here would write OUTSIDE its own git data through a link or junction.
 * `objects` may be a link (people move it to a bigger drive), but never into another git dir or Loom's home.
 *
 * @decision e96aebf2 — a `.git` of the right shape is not enough: every part a commit WRITES must stay inside.
 */
function linkedOut(gitDir: string, commonDir: string): { at: string; to: string }[] {
  const out: { at: string; to: string }[] = [];
  const refs = refChain(gitDir, commonDir);
  const written: [string, string[]][] = [
    [gitDir, ["HEAD"]],
    [gitDir, ["index"]],
    [gitDir, ["COMMIT_EDITMSG"]],
    [gitDir, ["logs", "HEAD"]],
    [commonDir, ["packed-refs"]],
    [commonDir, ["reftable"]],
    [commonDir, ["logs"]],
    [commonDir, ["refs", "heads"]],
    ...refs.map((parts): [string, string[]] => [commonDir, parts]),
    ...refs.map((parts): [string, string[]] => [commonDir, ["logs", ...parts]]),
  ];
  for (const [base, parts] of written) {
    let current = base;
    for (const part of parts) {
      current = path.join(current, part);
      if (!present(current)) break;
      const real = realDir(current, current);
      if (!atOrUnder(real, base)) { out.push({ at: current, to: real }); break; }
    }
  }
  const objects = path.join(commonDir, "objects");
  if (present(objects)) {
    const real = realDir(objects, objects);
    if (!atOrUnder(real, commonDir) && (insideGitDir(real) || insideLoomHome(real))) out.push({ at: objects, to: real });
  }
  return out;
}

/** `<root>/.git` as the common dir when it is the everyday shape (a plain folder, no `commondir`), found with no
 *  real-path call; `null`: ask {@link locateDotGit}. `root` must be real already. */
export function plainCommonDir(root: string): string | null {
  const own = path.join(root, ".git");
  try {
    return fs.lstatSync(own).isDirectory() && !present(path.join(own, "commondir")) ? own : null;
  } catch {
    return null;
  }
}

/** A repo's common dir, or that it has none, or that what is there could not be read. */
export type CommonDirAnswer = { kind: "none" } | { kind: "found"; commonDir: string; stale?: boolean } | { kind: "unknown"; why: string };

/**
 * What SOMEBODY ELSE'S `.git` that could not be judged says about its common dir. A target that is gone is
 * `none`, unless it was an entry `<X>/worktrees/<name>` of a git dir `<X>` that is still there (a pruned linked
 * worktree): that repo is alive and may be the one asking, so `<X>` is its common dir, marked `stale`.
 * A `stale` answer, like an `unknown` one, counts only against git data that lies elsewhere than a plain
 * `<root>/.git`: one damaged project never stops an ordinary vault.
 *
 * A second spelling of a live repo that answers to nothing (a drive letter that is gone, another system's
 * path) reads as `none`: card 177b46e9.
 *
 * @decision e96aebf2 — never call a gone target `none` while the repo it was an entry of is still there.
 */
export function otherCommonDir(dot: Unread): CommonDirAnswer {
  const unknown: CommonDirAnswer = { kind: "unknown", why: dot.why };
  if (!dot.gone) return unknown;
  const entries = dot.entry === undefined ? "" : path.dirname(dot.entry);
  if (fold(path.basename(entries)) !== "worktrees") return { kind: "none" };
  const owner = path.dirname(entries);
  let real: string;
  try {
    real = fs.realpathSync.native(owner);
  } catch (e) {
    return targetGone(owner, e) ? { kind: "none" } : unknown;
  }
  try {
    if (fs.statSync(real).isDirectory()) {
      const isGitDir = ["HEAD", "objects"].some((part) => present(path.join(real, part)));
      return isGitDir ? { kind: "found", commonDir: real, stale: true } : { kind: "none" };
    }
  } catch {
    return unknown;
  }
  // `<M>/.git` is a pointer now (that repo's git data was moved): ask about M as about any repo.
  if (fold(path.basename(owner)) !== ".git") return unknown;
  const moved = locateDotGit(path.dirname(owner));
  if (moved.kind === "found") return { kind: "found", commonDir: moved.commonDir, stale: true };
  return moved.kind === "absent" || moved.gone ? { kind: "none" } : unknown;
}

/**
 * The common dir of the repo governing `p`, from disk alone.
 *
 * This is the question about SOMEBODY ELSE'S repo (a registered one, Loom's home): see {@link otherCommonDir}.
 *
 * @decision e96aebf2 — "there is no repo" and "the repo could not be read" are different answers: never turn a
 * failed read into "none". Never use this answer for a folder's OWN `.git`: that one still refuses.
 */
export function commonDirOf(p: string): CommonDirAnswer {
  const walk = findDotGitRoot(p);
  if (walk.kind === "unchecked") return { kind: "unknown", why: walk.why };
  if (walk.kind === "none") return { kind: "none" };
  const dot = locateDotGit(walk.root);
  if (dot.kind === "unchecked") return otherCommonDir(dot);
  return dot.kind === "found" ? { kind: "found", commonDir: dot.commonDir } : { kind: "none" };
}

/** A question only git can answer: `later` for every asynchronous caller, `now` for the shutdown flush. */
export interface GitAsk<T = unknown> { now: () => T; later: () => Promise<T> }

/** A judgement that yields its {@link GitAsk}s; a failed one is thrown back into it. */
export type Judging<R> = Generator<GitAsk, R, any>;

/**
 * Run a judgement without blocking the daemon.
 *
 * @decision e96aebf2 — never run a git child synchronously on a path an async caller can take: a hanging git
 * would freeze the whole daemon. Only `flushSync` uses {@link judgeNow}.
 */
export async function judge<R>(steps: Judging<R>): Promise<R> {
  let step = steps.next();
  while (!step.done) {
    let answer: unknown;
    try {
      answer = await step.value.later();
    } catch (e) {
      step = steps.throw(e);
      continue;
    }
    step = steps.next(answer);
  }
  return step.value;
}

/** {@link judge} for a caller that cannot wait. */
export function judgeNow<R>(steps: Judging<R>): R {
  let step = steps.next();
  while (!step.done) {
    let answer: unknown;
    try {
      answer = step.value.now();
    } catch (e) {
      step = steps.throw(e);
      continue;
    }
    step = steps.next(answer);
  }
  return step.value;
}

const ASK_TIMEOUT_MS = 15_000;
/** The limit of each synchronous git call: the shutdown flush's step budget counts these. */
export const ASK_NOW_TIMEOUT_MS = 2_000;
const execFileAsync = promisify(execFile);

type Setting = "core.worktree" | "core.bare" | "extensions.refStorage" | "extensions.worktreeConfig";

/**
 * One setting of `<gitDir>` as git would take it: `config`, overridden by `config.worktree` where
 * `extensions.worktreeConfig` turns that file on. A writer of the git folder can create both.
 *
 * @decision f6e67afa — never judge a repo from `config` alone: git also reads `config.worktree`.
 */
function* settingSteps(gitDir: string, key: Setting): Judging<string | undefined> {
  const shared = yield* fileSettingSteps(path.join(gitDir, "config"), key);
  const own = path.join(gitDir, "config.worktree");
  if (!present(own) || (yield* fileSettingSteps(path.join(gitDir, "config"), "extensions.worktreeConfig")) !== "true") return shared;
  // Never followed: git is handed the bytes of a regular file read here, so a link put there is not opened by anybody.
  // @decision f6e67afa — a config.worktree that is a link, no regular file or too large cannot be judged.
  const read = readBoundedRegularFileSync(own, MAX_CONFIG_SCAN_BYTES);
  if (!read.ok) throw new Unjudged(`${quoteInertPath(own)} cannot be read (${read.reason})`);
  const override = yield* fileSettingSteps(own, key, read.text);
  // `refStorage` is read with --get-all: every value counts, whichever file holds it.
  if (key === "extensions.refStorage") return shared === undefined || override === undefined ? shared ?? override : `${shared}\n${override}`;
  return override ?? shared;
}

/**
 * One setting of one config file, read by git itself; `undefined`: unset. No include is followed: without
 * `--no-includes` git follows one in a config it reads on stdin, and so opens any path the file names. With `text`,
 * git reads that on stdin and `file` only names it in a refusal.
 */
function* fileSettingSteps(file: string, key: Setting, text?: string): Judging<string | undefined> {
  const env = localReadGitEnv(process.env, { LC_ALL: "C", LANGUAGE: "C" });
  stripRepoLocationEnv(env);
  const args = ["config", "--no-includes", "--file", text === undefined ? file : "-", ...(key === "core.bare" || key === "extensions.worktreeConfig" ? ["--type=bool"] : []), key === "extensions.refStorage" ? "--get-all" : "--get", key];
  try {
    const out: string = yield {
      now: () => execFileSync(resolveGitBinaryForSpawn(), args, { env, stdio: "pipe", timeout: ASK_NOW_TIMEOUT_MS, ...(text === undefined ? {} : { input: text }) }).toString(),
      later: async () => {
        const run = execFileAsync(resolveGitBinaryForSpawn(), args, { env, timeout: ASK_TIMEOUT_MS, windowsHide: true });
        // git may be gone before it has read everything: its own exit is the answer then.
        run.child.stdin?.on("error", () => {});
        run.child.stdin?.end(text ?? "");
        return (await run).stdout;
      },
    };
    return out.replace(/[\r\n]+$/, "");
  } catch (e) {
    // Exit 1 is git's "not set": `status` from the sync call, `code` from the async one. It is also what git answers
    // for a file it cannot open, with a warning: that one is not "not set".
    const failed = e as { status?: unknown; code?: unknown; stderr?: unknown };
    if ((failed.status === 1 || failed.code === 1) && !/unable to access/i.test(String(failed.stderr ?? ""))) return undefined;
    throw new Unjudged(`${quoteInertPath(file)} cannot be read by git`);
  }
}

/** A config this small is scanned for the word before git is asked; a larger one is always asked about. */
const MAX_CONFIG_SCAN_BYTES = 256 * 1024;

/**
 * git 2.54 and newer let a repo's config say WHERE its refs live (`extensions.refStorage = files://<dir>`), and a
 * commit then moves the refs of whatever it names. Git is asked only when the text holds the word at all.
 *
 * @decision e96aebf2 — a positive rule: unset, or exactly `files` or `reftable`. Anything else is "could not be
 * checked", whatever git version runs here.
 */
function* refStorageSteps(commonDir: string): Judging<void> {
  const file = path.join(commonDir, "config");
  if (!present(file)) return;
  const silent = (f: string): boolean => {
    const read = readBoundedRegularFileSync(f, MAX_CONFIG_SCAN_BYTES);
    return read.ok && !/refstorage/i.test(read.text);
  };
  const own = path.join(commonDir, "config.worktree");
  if (silent(file) && (!present(own) || silent(own))) return;
  const set = yield* settingSteps(commonDir, "extensions.refStorage");
  if (set !== undefined && !set.split("\n").every((v) => /^(files|reftable)\r?$/.test(v))) {
    throw new Unjudged(`${quoteInertPath(file)} sets extensions.refStorage to something other than files or reftable, which can put its refs in another repository`);
  }
}

/** Is `core.bare` the one reason git can have to deny this git dir a work tree? Throws when git cannot say. */
export function* deniedOnlyByBareSteps(gitDir: string): Judging<boolean> {
  return (yield* settingSteps(gitDir, "core.bare")) === "true" && (yield* settingSteps(gitDir, "core.worktree")) === undefined;
}

/** Where `<root>/.git` leads, before the one question that needs git (whose submodule data it is). */
interface Located { own: string; gitDir: string; commonDir: string; indirect: boolean; linked: boolean }

/**
 * The disk half of {@link readDotGit}: the git dir and the COMMON dir (where refs and objects are written),
 * with no git child. `done`: already decided, no ownership question left. Throws {@link Unjudged}.
 */
function locate(root: string, own: string): { done: DotGit; at?: undefined } | { done?: undefined; at: Located } {
  if (!present(own)) return { done: { kind: "absent" } };
  const real = realDir(own, own, linkTarget(own));
  const stat = fs.statSync(real);
  let gitDir = real;
  if (!stat.isDirectory()) {
    const value = /^gitdir: ([^\r\n]+)$/.exec(pointerText(real) ?? "")?.[1];
    if (!value) throw new Unjudged(`${quoteInertPath(own)} is not a "gitdir:" pointer`);
    // @decision e96aebf2 — never resolve a relative pointer or link from a folder as spelled, only from the
    // real folder of the file that holds it: through a junction a live repo reads as gone.
    gitDir = realDir(path.resolve(path.dirname(own), value), own);
  }
  const indirect = fold(gitDir) !== fold(own);
  const commonFile = path.join(gitDir, "commondir");
  if (!indirect) {
    if (!present(commonFile)) return { at: { own, gitDir, commonDir: gitDir, indirect, linked: false } };
    const commonDir = realOrNull(path.resolve(gitDir, pointerText(commonFile) ?? "")) ?? gitDir;
    return { done: { kind: "foreign", gitDir, commonDir, why: `${quoteInertPath(own)} is a folder with a commondir file, which sends its commits elsewhere` } };
  }
  if (!present(path.join(gitDir, "HEAD"))) throw new Unjudged(`${quoteInertPath(own)} leads to ${quoteInertPath(gitDir)}, which is not a git folder`);
  let commonDir = gitDir;
  const linked = present(commonFile);
  if (linked) {
    const value = pointerText(commonFile);
    if (!value) throw new Unjudged(`${quoteInertPath(commonFile)} is empty`);
    commonDir = realDir(path.resolve(gitDir, value), commonFile, gitDir);
  }
  return { at: { own, gitDir, commonDir, indirect, linked } };
}

/** Whose the located git data is. Every accepted shape also has to keep what it writes inside itself. */
function* ownedSteps({ own, gitDir, commonDir, indirect, linked }: Located): Judging<DotGit> {
  const foreign = (why: string): DotGit => ({ kind: "foreign", gitDir, commonDir, why });
  yield* refStorageSteps(commonDir);
  const accept = (): DotGit => {
    for (const d of new Set([commonDir, gitDir])) bareTableNames(d);
    const out = linkedOut(gitDir, commonDir);
    if (out.length === 0) return { kind: "ok", gitDir, commonDir, indirect };
    return { kind: "foreign", gitDir, commonDir, reaches: out.map((o) => o.to),
      why: `${quoteInertPath(out[0]!.at)} is a link to ${quoteInertPath(out[0]!.to)}, so a commit in ${quoteInertPath(own)} would write outside its own git data` };
  };
  if (!indirect) return accept();
  const leads = `${quoteInertPath(own)} leads to ${quoteInertPath(gitDir)}`;
  if (fold(path.basename(gitDir)) === ".git") {
    // A vault's own history can sit in <elsewhere>/.git: the remedy must never say to delete it.
    return foreign(`${leads}, the .git folder of another folder. If that folder holds only this folder's history, rename it (for example to notes.git) and write its new path into the .git file; otherwise correct the .git file`);
  }
  // Submodule data belongs to the one work tree its core.worktree names.
  if (!linked && /[\\/]\.git[\\/]modules[\\/]/i.test(gitDir)) {
    const tree = yield* settingSteps(gitDir, "core.worktree");
    const same = tree === undefined ? "same" : compareOnDisk(path.resolve(gitDir, tree), path.dirname(own));
    if (same === "unknown") throw new Unjudged(`whether ${quoteInertPath(path.resolve(gitDir, tree!))} is this folder cannot be read`);
    if (same === "different") {
      return foreign(`${leads}, the git data of the submodule in ${quoteInertPath(path.resolve(gitDir, tree!))}`);
    }
  }
  if (!linked) return accept();
  if (!samePathOnDisk(path.dirname(gitDir), path.join(commonDir, "worktrees"))) {
    return foreign(`${leads}, which takes its data from ${quoteInertPath(commonDir)} without being a linked worktree of it`);
  }
  const back = pointerText(path.join(gitDir, "gitdir"));
  const owner = back === null ? null : path.resolve(gitDir, back);
  const mine = owner === null ? "different" : compareOnDisk(owner, own);
  if (mine === "same") return accept();
  if (mine === "unknown") throw new Unjudged(`whether ${quoteInertPath(owner!)} is ${quoteInertPath(own)} cannot be read`);
  return foreign(`${leads}, the git data of another linked worktree (its own pointer names ${quoteInertPath(owner ?? "nothing")}; a moved worktree is repaired with git worktree repair)`);
}

const ownDotGit = (root: string): string => path.join(realOrNull(root) ?? root, ".git");

function unjudged(own: string, e: unknown): Unread {
  return e instanceof Unjudged
    ? { kind: "unchecked", why: e.message, gone: e.gone, entry: e.entry }
    : { kind: "unchecked", why: `${quoteInertPath(own)} cannot be read (${codeOf(e)})` };
}

/**
 * Where `<root>/.git` leads, and whether that git data is this folder's own. Allowed: a plain `.git` folder
 * without a `commondir` file; a real linked worktree (its entry lies below `<common>/worktrees` and points
 * back here); a submodule and a `--separate-git-dir` (neither has a `commondir`) not named `.git`.
 *
 * @decision e96aebf2 — judge the COMMON dir, where refs and objects are written, never only the git dir.
 */
export function* dotGitSteps(root: string): Judging<DotGit> {
  const own = ownDotGit(root);
  try {
    const found = locate(root, own);
    return found.done ?? (yield* ownedSteps(found.at));
  } catch (e) {
    return unjudged(own, e);
  }
}

export const readDotGit = (root: string): Promise<DotGit> => judge(dotGitSteps(root));

/** The disk facts alone, without asking git or judging ownership: for comparing common dirs and for remedy
 *  texts. `unchecked` as in {@link readDotGit}; `commonDir` is the same one it would report. */
export function locateDotGit(root: string): { kind: "absent" } | Unread | { kind: "found"; gitDir: string; commonDir: string } {
  const own = ownDotGit(root);
  try {
    const found = locate(root, own);
    const at = found.done ?? found.at;
    return "gitDir" in at ? { kind: "found", gitDir: at.gitDir, commonDir: at.commonDir } : { kind: "absent" };
  } catch (e) {
    return unjudged(own, e);
  }
}

/** A path as one quoted token for a message: no line breaks and no `[`/`]`, so it cannot forge a `[loom:…]` frame. */
export function quoteInertPath(p: string): string {
  const text = process.platform === "win32" ? p.replace(/\\/g, "/") : p;
  const cut = text.length > 260 ? `${text.slice(0, 260)}…` : text;
  return `"${cut.replace(/[\p{C}\p{Zl}\p{Zp}"[\]]/gu, "?")}"`;
}

/** git's (or the OS's) own words for a message: without credentials, bounded, on one line, unable to forge a frame.
 *
 * @decision 9a7fe016 — mask, rewrite, mask, cut: never cut in front of the masking, and mask again behind the
 * replacement, which can make a key out of what was none. */
export function inertText(text: string): string {
  const masked = maskCredentials(maskedHead(text).replace(/[\p{C}\p{Zl}\p{Zp}[\]]/gu, "?"));
  return masked.length > 300 ? `${masked.slice(0, 300)}…` : masked;
}

/** Can `p` go inside double quotes in bash, PowerShell and cmd with nothing expanded? */
function safeInCommand(p: string): boolean {
  return !/["$`%!\p{C}\p{Zl}\p{Zp}[\]]/u.test(p) && (process.platform === "win32" || !p.includes("\\"));
}

const MAX_NAMED_BRANCHES = 20;

function textOf(file: string): string {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

/** The branches on disk and the commit each ends at (a loose ref wins over a packed one). Reads no git. */
function branchTips(commonDir: string): Map<string, string> {
  const tips = new Map<string, string>();
  const packed = new RegExp(`^([0-9a-f]{40,64}) refs/heads/(${REF_CHARS}+)$`, "gm");
  for (const m of textOf(path.join(commonDir, "packed-refs")).matchAll(packed)) tips.set(m[2]!, m[1]!);
  const walk = (folder: string, prefix: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(folder, entry.name), `${prefix}${entry.name}/`);
      else if (!entry.name.endsWith(".lock")) tips.set(prefix + entry.name, textOf(path.join(folder, entry.name)).trim());
    }
  };
  try { walk(path.join(commonDir, "refs", "heads"), ""); } catch { /* none, or unreadable: name what else there is */ }
  return tips;
}

/** The commit HEAD last stood on, per its own log; `null`: there is no log to say. */
function lastHeadCommit(gitDir: string): string | null {
  const last = textOf(path.join(gitDir, "logs", "HEAD")).trimEnd().split("\n").pop()!;
  const sha = /^[0-9a-f]{40,64} ([0-9a-f]{40,64}) /.exec(last)?.[1];
  return sha === undefined || /^0+$/.test(sha) ? null : sha;
}

/**
 * How to write a lost HEAD back. The command is one line for bash, cmd and PowerShell 5.1 (whose `>` writes
 * UTF-16, so no redirection). A reftable repo keeps its real HEAD in the table: only the stub is written.
 *
 * @decision e96aebf2 — no command when a listed branch name would not survive a shell (`a$b` turns into `a`,
 * which starts a new history), when HEAD last stood on a commit no branch ends at, or with no log to say where
 * it stood: a branch's own log does not count, a commit it once held can be gone from it.
 */
function headRemedy(slashedGitDir: string, commonDir: string): string {
  const reftable = fs.existsSync(path.join(commonDir, "reftable"));
  const tips = reftable ? new Map<string, string>() : branchTips(commonDir);
  const stood = reftable ? null : lastHeadCommit(slashedGitDir);
  if (stood !== null && ![...tips.values()].includes(stood)) {
    return `Its HEAD last stood on commit ${stood}, which is in no branch yet as far as the branch tips show. `
      + "Write that id as the one line of its HEAD file by hand, as plain ASCII, then run `git switch -c <name>` in the work tree: "
      + "it makes a branch for that commit and puts HEAD on it.";
  }
  // The branches that end where HEAD stood come first: a long list is cut.
  const names = [...tips.keys()].sort((a, b) => Number(tips.get(b) === stood) - Number(tips.get(a) === stood) || a.localeCompare(b));
  const unsafe = names.some((n) => !safeInCommand(n) || n.includes("'"));
  const only = names.length === 1 ? names[0]! : null;
  const ref = reftable ? "refs/heads/.invalid" : `refs/heads/${only ?? "<branch>"}`;
  const listed = names.slice(0, MAX_NAMED_BRANCHES).map(quoteInertPath).join(", ") + (names.length > MAX_NAMED_BRANCHES ? " and more" : "");
  const which = reftable
    ? "This is a reftable repo, which records the current branch itself. "
    : only !== null
      ? `It holds one branch, ${quoteInertPath(only)}. `
      : names.length > 0
        ? `It holds the branches ${listed}. Put the one you last worked on in place of <branch>: a wrong name silently starts a new history. `
        : "No branch was found in it: put the name of your branch in place of <branch>. ";
  if (!reftable && stood === null) {
    const held = names.length > 0 ? `It holds the branches ${listed}. ` : "";
    return `${held}It has no HEAD log, so which branch it stood on is a guess: check, then write the one line "ref: refs/heads/<branch>" into its HEAD file by hand, as plain ASCII.`;
  }
  return unsafe || !safeInCommand(slashedGitDir) || slashedGitDir.includes("'")
    ? `${which}Write the one line "ref: ${ref}" into its HEAD file by hand, as plain ASCII.`
    : `${which}Run \`node -e "require('fs').writeFileSync(process.argv[1], 'ref: ${ref}\\n')" "${slashedGitDir}/HEAD"\`.`;
}

/**
 * The HEAD remedy for a linked worktree at `root` whose own entry has lost or garbled its HEAD; `null`: not that
 * case. Only for an entry that lies below `<common>/worktrees` and points back here, and never for a HEAD that
 * merely cannot be read.
 */
export function lostWorktreeHead(root: string): string | null {
  const own = ownDotGit(root);
  try {
    if (!fs.statSync(own).isFile()) return null;
    const value = /^gitdir: ([^\r\n]+)$/.exec(pointerText(own) ?? "")?.[1];
    if (!value) return null;
    const gitDir = realDir(path.resolve(path.dirname(own), value), own);
    const commonText = pointerText(path.join(gitDir, "commondir"));
    const back = pointerText(path.join(gitDir, "gitdir"));
    if (!commonText || !back) return null;
    const commonDir = realDir(path.resolve(gitDir, commonText), gitDir);
    if (!samePathOnDisk(path.dirname(gitDir), path.join(commonDir, "worktrees")) || !samePathOnDisk(path.resolve(gitDir, back), own)) return null;
    const head = readGitPointerFileSync(path.join(gitDir, "HEAD"));
    if (head.ok ? /^(ref:\s*refs\/|[0-9a-f]{40})/.test(head.text) : head.reason !== "absent") return null;
    const slashed = process.platform === "win32" ? gitDir.replace(/\\/g, "/") : gitDir;
    return `${quoteInertPath(gitDir)} has no usable HEAD, so git skips it. ${headRemedy(slashed, commonDir)}`;
  } catch {
    return null;
  }
}

/**
 * The repair text for a `.git` at `root` that moves git's answer. It names the git dir explicitly: with a
 * damaged `.git`, `git -C <root>` would answer from the repo above.
 *
 * @decision e96aebf2 — every command here is run by `test/git-toplevel-redirect.mjs`; change both together.
 * A `.git` that cannot be read is only ever "cannot be read": never tell the owner to move it aside.
 */
export function redirectRemedy(root: string): string {
  const dot = locateDotGit(root);
  if (dot.kind === "unchecked") return `${dot.why}.`;
  const gitDir = dot.kind === "absent" ? path.join(root, ".git") : dot.gitDir;
  const commonDir = dot.kind === "absent" ? gitDir : dot.commonDir;
  const slashed = process.platform === "win32" ? gitDir.replace(/\\/g, "/") : gitDir;
  // git skips a git dir with no usable HEAD and answers from the repo above; no config command helps there.
  const head = readGitPointerFileSync(path.join(gitDir, "HEAD"));
  if (!head.ok && head.reason === "unreadable") return `${quoteInertPath(path.join(gitDir, "HEAD"))} cannot be read.`;
  if (!head.ok || !/^(ref:\s*refs\/|[0-9a-f]{40})/.test(head.text)) {
    return fs.existsSync(path.join(commonDir, "objects"))
      ? `${quoteInertPath(gitDir)} has no usable HEAD, so git skips it. ${headRemedy(slashed, commonDir)}`
      : `${quoteInertPath(gitDir)} is not a usable git folder, so git skips it: move it aside (keep it if it holds anything you need).`;
  }
  if (!safeInCommand(slashed)) {
    return `Open the config file in ${quoteInertPath(gitDir)} by hand: remove any core.worktree line that names another folder and set core.bare to false.`;
  }
  return `To find the setting run \`git --git-dir="${slashed}" config --show-origin --get-regexp "^core[.](worktree|bare)$"\`. For a core.worktree line run \`git config --file "<file>" --unset core.worktree\`, for a core.bare line that says true run \`git config --file "<file>" core.bare false\`, with <file> taken from that line.`;
}

export type ToplevelAnswer =
  /** git's toplevel IS the folder holding the nearest `.git`. */
  | { kind: "repo"; toplevel: string }
  /** git says no and no `.git` exists on the way up (or the folder does not exist). */
  | { kind: "none" }
  /** git names a toplevel that is not where the nearest `.git` is (`found` null: there is none at all). */
  | { kind: "redirected"; toplevel: string; found: string | null }
  /** git failed, timed out, or said no although a `.git` is there, or the disk could not be read. Never
   *  treat this as "no repository". */
  | { kind: "unchecked"; found: string | null; why: string };

/** One sentence (plus remedy) for a `redirected` or `unchecked` answer about `dir`. */
export function untrustedToplevelText(dir: string, answer: ToplevelAnswer): string {
  if (answer.kind !== "redirected" && answer.kind !== "unchecked") return "";
  const where = answer.found === null ? "there is no .git on the way up" : `the nearest .git is in ${quoteInertPath(answer.found)}`;
  const what = answer.kind === "redirected"
    ? `git answers with ${quoteInertPath(answer.toplevel)} for ${quoteInertPath(dir)}, but ${where}`
    : `git could not be checked for ${quoteInertPath(dir)} (${inertText(answer.why)}), and ${where}`;
  // The setting search helps only when git merely denies the repo; any other git error is shown as it is.
  const searchable = answer.kind === "redirected" || GIT_SAYS_NO.test(answer.why);
  return answer.found === null || !searchable ? `${what}.` : `${what}. ${redirectRemedy(answer.found)}`;
}

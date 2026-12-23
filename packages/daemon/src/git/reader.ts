import fs from "node:fs";
import type { SimpleGit } from "simple-git";
import { originHost, commitIdentityHostWarning, localNonInteractiveEnv } from "./writer.js";
import { withTimeout, boundedSimpleGit, localReadGitEnv, stripRepoLocationEnv } from "./bounded.js";
import { findDotGitRoot, samePathOnDisk, isAbsent, quoteInertPath, GIT_SAYS_NO, type ToplevelAnswer } from "./toplevel.js";

/**
 * Per-git-op ceiling for this file's read-only project-repo-view ops (checkIsRepo/getConfig/revparse/
 * log/branchLocal/show — card 091de765). A SEPARATE constant from GIT_OP_TIMEOUT_MS (git/worktrees.ts) /
 * GIT_LOCAL_TIMEOUT_MS (git/writer.ts) / VAULT_GIT_OP_TIMEOUT_MS (vault/versioner.ts), even though all
 * four resolve to the same 15s today — see git/bounded.ts's own doc for why the call classes deliberately
 * don't share one constant (so this one can diverge later without moving the others). These are LOCAL
 * reads (no network), hence the same 15s local-read budget as the rest.
 */
const GIT_READER_TIMEOUT_MS = 15_000;

/** Every method this file's bounded git calls need, across isGitRepo/checkCommitIdentity/GitReader. */
type ReaderGit = Pick<SimpleGit, "checkIsRepo" | "getConfig" | "raw" | "revparse" | "log" | "branchLocal" | "show">;

/**
 * Injectable seam mirroring git/worktrees.ts's `BoundedGitDeps` / vault/versioner.ts's `VaultGitDeps` —
 * lets a test simulate a hanging git child with a tiny budget and assert a call returns within the
 * window instead of hanging forever. Real callers never pass this.
 */
export interface ReaderGitDeps {
  gitFactory?: (repoPath: string, blockTimeoutMs: number) => ReaderGit;
  timeoutMs?: number;
}

/** Build the bounded git instance + resolve the timeout for isGitRepo/checkCommitIdentity — no `.env()`
 *  (matches their pre-existing behavior; see {@link GitReader}'s constructor for the one site in this
 *  file that DOES apply one, kept deliberately separate rather than folded in here). */
function boundedReaderGit(repoPath: string, deps: ReaderGitDeps): { git: ReaderGit; timeoutMs: number } {
  const timeoutMs = deps.timeoutMs ?? GIT_READER_TIMEOUT_MS;
  const makeGit = deps.gitFactory ?? ((p, ms) => boundedSimpleGit(p, ms));
  return { git: makeGit(repoPath, timeoutMs), timeoutMs };
}

/**
 * Guardrail for AI-driven project creation (Pillar C): is `repoPath` an existing directory that is
 * a git repo? False (never throws) on a missing path, a file, a non-repo dir, or any git error —
 * so project_create can reject before binding a project to a bad repo.
 */
export async function isGitRepo(repoPath: string, deps: ReaderGitDeps = {}): Promise<boolean> {
  try {
    if (!repoPath || !fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) return false;
    const { git, timeoutMs } = boundedReaderGit(repoPath, deps);
    return await withTimeout(git.checkIsRepo(), timeoutMs, "git checkIsRepo");
  } catch {
    return false;
  }
}

/**
 * The git TOPLEVEL governing `repoPath` (`git rev-parse --show-toplevel`), or `null` when it is not inside a
 * repo / the path is missing / any git error. Read-only, bounded, never throws.
 */
export async function gitToplevel(repoPath: string, deps: ReaderGitDeps = {}): Promise<string | null> {
  try {
    if (!repoPath || !fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) return null;
    const { git, timeoutMs } = boundedReaderGit(repoPath, deps);
    const root = (await withTimeout(git.revparse(["--show-toplevel"]), timeoutMs, "git rev-parse --show-toplevel")).trim();
    return root || null;
  } catch {
    return null;
  }
}

/**
 * {@link gitToplevel} for a caller that DECIDES on the answer: git's toplevel counts only when it is the
 * folder holding the nearest `.git`, and a failed git is never reported as "no repository". Never throws.
 *
 * @decision e96aebf2 — never fold "git failed" into "none", and never accept git's toplevel unmatched.
 */
export async function verifiedToplevel(dir: string, deps: ReaderGitDeps = {}): Promise<ToplevelAnswer> {
  try {
    if (!dir || !fs.statSync(dir).isDirectory()) return { kind: "none" };
  } catch (e) {
    return isAbsent(e) ? { kind: "none" } : { kind: "unchecked", found: null, why: `${quoteInertPath(dir)} cannot be read` };
  }
  const walk = findDotGitRoot(dir);
  if (walk.kind === "unchecked") return { kind: "unchecked", found: null, why: walk.why };
  const found = walk.kind === "found" ? walk.root : null;
  const timeoutMs = deps.timeoutMs ?? GIT_READER_TIMEOUT_MS;
  let toplevel: string;
  try {
    const env = localReadGitEnv(process.env, { LC_ALL: "C", LANGUAGE: "C" });
    stripRepoLocationEnv(env);
    const git = deps.gitFactory ? deps.gitFactory(dir, timeoutMs) : boundedSimpleGit(dir, timeoutMs, env);
    toplevel = (await withTimeout(git.revparse(["--show-toplevel"]), timeoutMs, "git rev-parse --show-toplevel")).replace(/\r?\n$/, "");
  } catch (e) {
    const why = String((e as Error)?.message ?? e).split(/\r?\n/, 1)[0]!.slice(0, 200);
    return found === null && GIT_SAYS_NO.test(why) ? { kind: "none" } : { kind: "unchecked", found, why };
  }
  if (!toplevel) return { kind: "unchecked", found, why: "git printed no work tree" };
  if (found !== null && samePathOnDisk(found, toplevel)) return { kind: "repo", toplevel };
  return { kind: "redirected", toplevel, found };
}

/** The result of asserting a commit identity at project bind (see {@link checkCommitIdentity}). */
export interface CommitIdentityResult {
  /** Both user.name AND user.email resolve (from any scope: local/global/system) — a commit won't fail. */
  resolvable: boolean;
  name: string | null;
  email: string | null;
  /** NON-blocking advisory: identity missing/partial, OR present but inappropriate for the origin host. */
  warning?: string;
}

/**
 * Assert a RESOLVABLE commit identity for a CODE repo being bound, so a later worker/merge commit
 * doesn't fail ("Please tell me who you are") or land with a host-inappropriate identity. Reads the
 * repo's effective `user.name`/`user.email` (any scope, via simple-git's getConfig — honours the
 * local→global→system hierarchy) and, when an `origin` remote exists, applies the SAME
 * GitHub-vs-self-hosted/Forgejo host rule the push-time warning uses ({@link commitIdentityHostWarning})
 * — find-and-reuse, no second host-classification scheme.
 *
 * BEST-EFFORT + NEVER throws — binding never fails on this. A non-repo / git error yields
 * `resolvable:false` with a warning, never an exception; a missing identity is surfaced as a warning
 * (NOT a hard reject) mirroring the writer's non-blocking identity posture, so a repo with no configured
 * identity still binds while the gap is made visible up front instead of at the first worker merge.
 */
export async function checkCommitIdentity(repoPath: string, deps: ReaderGitDeps = {}): Promise<CommitIdentityResult> {
  try {
    const { git, timeoutMs } = boundedReaderGit(repoPath, deps);
    const name = (await withTimeout(git.getConfig("user.name"), timeoutMs, "git config user.name")).value?.trim() || null;
    const email = (await withTimeout(git.getConfig("user.email"), timeoutMs, "git config user.email")).value?.trim() || null;
    let host: string | null = null;
    try {
      host = originHost((await withTimeout(git.raw(["remote", "get-url", "origin"]), timeoutMs, "git remote get-url origin")).trim());
    } catch { /* no origin remote — the host rule simply doesn't apply (resolvability still checked) */ }
    if (!name || !email) {
      return {
        resolvable: false, name, email,
        warning: "no commit identity is configured for this repository (git user.name / user.email) — commits here will fail until one is set.",
      };
    }
    const warning = commitIdentityHostWarning(host, email);
    return warning ? { resolvable: true, name, email, warning } : { resolvable: true, name, email };
  } catch {
    return { resolvable: false, name: null, email: null, warning: "could not resolve a commit identity for this repository (not a git repo, or git is unavailable)." };
  }
}

/**
 * `git log` on a commitless repo (e.g. straight out of `git init`, or a freshly-provisioned
 * `project_init` home) fails with a recognizable message — NOT a generic git error. Matched by
 * message content (simple-git's `GitError` carries no distinct subclass for this case), narrowly, so a
 * genuine git failure (corrupt repo, permissions, missing binary) still throws and surfaces as an error
 * instead of being silently swallowed into an empty log. This is a FALLBACK behind the structural
 * `git rev-parse --quiet --verify HEAD` check in {@link GitReader.log} below — kept as defence in depth
 * (a git version/behavior we haven't foreseen), not the primary signal, because message text is
 * locale-dependent (see the LC_ALL/LANG pin on {@link GitReader}'s git instance, which keeps this
 * fallback reachable at all on a non-English host — without the pin this match silently misses there).
 */
function isCommitlessRepoLogError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /does not have any commits yet/i.test(message) || /ambiguous argument ['"]?HEAD['"]?/i.test(message);
}

/** Read-only git introspection for the project repo view (§ no commit/checkout/push in phase 1). */
export class GitReader {
  private git: ReaderGit;
  private timeoutMs: number;
  constructor(repoPath: string, deps: ReaderGitDeps = {}) {
    this.timeoutMs = deps.timeoutMs ?? GIT_READER_TIMEOUT_MS;
    // Pin git's locale the SAME way writer.ts's NONINTERACTIVE_ENV does (see its comment at
    // writer.ts:45-49): we machine-read git's stderr below (the commitless-repo fallback match), and on
    // a non-English host an unpinned locale makes that substring match silently miss — the exact 500
    // this class exists to prevent, just reintroduced by locale. LC_ALL=C/LANG=C is a shared convention
    // across every git invocation in this file that reads stderr, not a one-off copy here. Deliberately
    // NOT routed through boundedReaderGit (that helper's whole point is NO `.env()`, matching
    // isGitRepo/checkCommitIdentity) — a test-injected gitFactory skips env entirely (test-only; real
    // callers never pass one). `env` is passed to boundedSimpleGit's CONSTRUCTOR (not chained via a
    // separate `.env()` call afterward, as this used to do) — card f7a80d76: the construction-time
    // `unsafe.allowUnsafeConfigPaths` allowance boundedSimpleGit applies for a non-empty env only takes
    // effect if the env is present when the instance is BUILT, so a post-construction `.env()` chain
    // would silently miss it and leave GIT_CONFIG_GLOBAL/GIT_CONFIG_SYSTEM throwing (M2).
    // @decision a746a3eb — this class is read-only project-repo introspection, never a push/fetch (see its
    // own class doc, "§ no commit/checkout/push"), so it uses localNonInteractiveEnv() rather than the
    // transport-blocked nonInteractiveEnv() — an ambient GIT_ASKPASS must not break the Log/Branches view.
    this.git = deps.gitFactory
      ? deps.gitFactory(repoPath, this.timeoutMs)
      : boundedSimpleGit(repoPath, this.timeoutMs, localNonInteractiveEnv());
  }

  async log(limit = 50) {
    // Structural, locale-independent primary check: HEAD resolves to a commit once (and only once)
    // the repo has one. `--quiet` suppresses stderr on failure, so there's no text to parse — this
    // holds regardless of the host's git locale, unlike the message-match fallback below.
    //
    // @decision a6f84660 — must read the OUTPUT, not rely on rejection: simple-git resolves "" here on an
    // unborn HEAD instead of throwing.
    let headResolves = true;
    try {
      const out = await withTimeout(this.git.revparse(["--quiet", "--verify", "HEAD"]), this.timeoutMs, "git rev-parse --verify HEAD");
      headResolves = out.trim() !== "";
    } catch {
      headResolves = false;
    }
    if (!headResolves) {
      // HEAD doesn't resolve. Confirm this is still a genuine, valid repo (not e.g. a since-moved or
      // deleted path) before treating it as commitless — a repo that isn't a repo at all must still
      // surface as an error, never be silently treated as an empty log.
      const stillARepo = await withTimeout(this.git.checkIsRepo(), this.timeoutMs, "git checkIsRepo").catch(() => false);
      if (stillARepo) return [];
    }
    try {
      const l = await withTimeout(this.git.log({ maxCount: limit }), this.timeoutMs, "git log");
      return l.all.map((c) => ({ hash: c.hash, date: c.date, message: c.message, author: c.author_name }));
    } catch (err) {
      // A commitless repo is a valid, expected state (e.g. project_init's brand-new `git init` — zero
      // commits by construction) — not an error. Return an empty log so the UI renders an honest
      // "no commits yet" empty state instead of a 500. (Reached only if the structural check above
      // somehow missed it — e.g. HEAD resolved but `log` still failed this specific way.)
      if (isCommitlessRepoLogError(err)) return [];
      throw err;
    }
  }

  async branches() {
    const b = await withTimeout(this.git.branchLocal(), this.timeoutMs, "git branch (local)");
    return { current: b.current, all: b.all };
  }

  async show(ref: string): Promise<string> {
    return withTimeout(this.git.show([ref]), this.timeoutMs, "git show");
  }
}

/**
 * Does a merge rule that nobody committed change what a landing produces? `.git/info/attributes` (workers can
 * write it), the owner's own attributes file and an uncommitted `.gitattributes` all can: `merge=union` lands a
 * real conflict as both sides. So the merge is previewed twice and the two must agree: the second time in an
 * empty helper repository over the same objects, which sees only the attributes `head` has committed.
 *
 * @decision cb762c4b — do not search for the sources of a merge rule: compare the results. Where the second
 * preview cannot be made, refuse `merge=union` on a path git says it auto-merged.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CanonicalGitRefusal, GitUnansweredError, CanonicalGitWorkingTreeListingRefusal, killableCanonicalRaw, treeDeathUnconfirmed } from "./bounded.js";
import { formatPaths, type RawGit } from "./forward-preflight.js";
import { RepoQuarantinedError } from "./repo-lock.js";
import { nonInteractiveEnv } from "./writer.js";

/** What `mergeTreeVerdict` answers: the tree, and the entries it left conflicted. */
interface Preview { tree: string; conflict: boolean; conflicts: ReadonlyArray<{ mode: string; path: string }> }

const GITLINK = "160000";

export interface MergeRulesInput {
  repoPath: string;
  timeoutMs: number;
  gitFactory?: Parameters<typeof killableCanonicalRaw>[4];
  /** git in the top folder of the tree the merge was made in. */
  raw: RawGit;
  /** A merge-tree call read by its exit code (`mergeTreeVerdict`). */
  preview: (cwd: string, args: string[], env: Record<string, string | undefined>) => Promise<Preview>;
  head: string;
  theirs: string;
  /** The merge base of a cherry-pick; a branch merge finds its own. */
  base?: string;
  /** The tree the landing's own merge produced. */
  tree: string;
  /** The paths git reported as auto-merged by that merge, asked for only when the second preview cannot be made. */
  autoMerged: () => Promise<string[]>;
}

const refusedThere = new WeakSet<object>();

/** Whether `e` is a safety-check refusal of a call {@link inMainCheckout} made. */
export const refusedInMainCheckout = (e: unknown): boolean => typeof e === "object" && e !== null && refusedThere.has(e);

/**
 * Make a call that runs in the canonical repository, and remember that a refusal of it was one there.
 * @decision cb762c4b — tell where a refusal happened by where the call ran, never by its message.
 */
export async function inMainCheckout<T>(call: () => T | Promise<T>): Promise<T> {
  try { return await call(); }
  catch (e) {
    // The listing refusal is a caller bug, not a fact about the repository.
    // Nor is a git that gave no answer: it says nothing about the checkout.
    if (e instanceof CanonicalGitRefusal && !(e instanceof CanonicalGitWorkingTreeListingRefusal) && !(e instanceof GitUnansweredError)) refusedThere.add(e);
    throw e;
  }
}

/** The second preview, or undefined when this git or this repository cannot make one. */
async function committedRulesPreview(input: MergeRulesInput): Promise<Preview | undefined> {
  const { repoPath, timeoutMs, gitFactory, raw, head, theirs, base } = input;
  let helper: string | undefined;
  try {
    const format = (await raw(["rev-parse", "--show-object-format"])).trim();
    const objects = path.resolve((await raw(["rev-parse", "--show-toplevel"])).trim(), (await raw(["rev-parse", "--git-common-dir"])).trim(), "objects");
    // Resolved: git would read a relative temp folder from the owner's checkout.
    helper = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), "loom-rules-"));
    const made = helper;
    // Not `--bare`: a canonical git call wants a `.git` to check. No file is ever checked out in it. It runs in
    // the canonical repository, so its refusal stays in the words of one about that.
    await inMainCheckout(() => killableCanonicalRaw(repoPath, ["init", "--quiet", `--object-format=${format}`, made], timeoutMs, "git init (landing rule check)", gitFactory, nonInteractiveEnv()));
    try {
      // A template of the owner's may have brought attribute rules along.
      fs.rmSync(path.join(helper, ".git", "info", "attributes"), { force: true });
      return await input.preview(helper,
        ["-c", `core.attributesFile=${path.join(helper, "no-attributes")}`, `--attr-source=${head}`, "merge-tree", "--write-tree", "-z", ...(base ? [`--merge-base=${base}`] : []), head, theirs],
        { ...nonInteractiveEnv(), GIT_OBJECT_DIRECTORY: objects, GIT_ATTR_NOSYSTEM: "1" });
    } catch (e) {
      // @decision cb762c4b — a refusal raised here is about Loom's own repository: keep refusing the landing, but
      // never in the words of one about the owner's `.git`. A caller bug keeps its own class.
      if (!(e instanceof CanonicalGitRefusal) || e instanceof CanonicalGitWorkingTreeListingRefusal || e instanceof GitUnansweredError) throw e;
      throw new CanonicalGitRefusal(`git's safety check refused Loom's own throwaway repository for the second merge preview, not the main checkout; nothing was landed. Detail: ${e.message.replace(/\s+/g, " ").slice(0, 200)}`);
    }
  } catch (e) {
    // A refused git call is classified by the landing that asked: the fallback must not replace it.
    if (e instanceof RepoQuarantinedError || e instanceof CanonicalGitRefusal || treeDeathUnconfirmed(e)) throw e;
    // eslint-disable-next-line no-console
    console.warn(`[git] no second merge preview, so checking for merge=union instead: ${(e as Error).message.replace(/\s+/g, " ").slice(0, 200)}`);
    return undefined;
  } finally {
    if (helper) { try { fs.rmSync(helper, { recursive: true, force: true }); } catch { /* left for the temp folder's own cleanup */ } }
  }
}

/** The paths of `git merge-tree -z --messages` that it says it auto-merged. */
export function autoMergedFromMessages(out: string): string[] {
  const fields = out.split("\0");
  const paths: string[] = [];
  // <tree>, the conflicted entries (none for a clean merge) and an empty field, then per message:
  // <number of paths> <path>... <type> <text>.
  for (let i = fields.indexOf("", 1) + 1; i > 0 && i + 1 < fields.length;) {
    const count = Number(fields[i]);
    if (!Number.isInteger(count) || count < 0) break;
    if (fields[i + count + 1] === "Auto-merging") paths.push(...fields.slice(i + 1, i + count + 1));
    i += count + 3;
  }
  return paths;
}

/** The same from the text `merge` and `cherry-pick` print. */
export const autoMergedFromText = (out: string): string[] =>
  out.split(/\r?\n/).flatMap((line) => /^Auto-merging (.+)$/.exec(line)?.[1] ?? []);

/**
 * The submodule paths on which the two previews differ, when that is ALL they differ in; else undefined. The
 * second preview has no submodule objects, so it conflicts where git moved one forward, and that is no rule.
 */
async function onlySubmodules(input: MergeRulesInput, second: Preview): Promise<string[] | undefined> {
  const fields = (await input.raw(["diff", "--raw", "--no-renames", "--no-abbrev", "-z", "--ignore-submodules=none", "--end-of-options", second.tree, input.tree])).split("\0");
  const paths = new Set(second.conflicts.map((c) => c.path));
  if (second.conflicts.some((c) => c.mode !== GITLINK) || (second.conflict && second.conflicts.length === 0)) return undefined;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode] = fields[i]!.replace(/^:/, "").split(" ");
    if (oldMode !== GITLINK || newMode !== GITLINK) return undefined;
    paths.add(fields[i + 1]!);
  }
  return paths.size > 0 ? [...paths] : undefined;
}

/** Of `paths`, those whose landed entry is neither `head`'s commit nor `theirs`. */
async function neitherSides(input: MergeRulesInput, paths: string[]): Promise<string[]> {
  const entry = async (tree: string, p: string) => (await input.raw(["ls-tree", "-z", "--end-of-options", tree, "--", p])).split("\t")[0]!;
  const neither: string[] = [];
  for (const p of paths) {
    const landed = await entry(input.tree, p);
    if (!landed.startsWith(`${GITLINK} `) || (landed !== await entry(input.head, p) && landed !== await entry(input.theirs, p))) neither.push(p);
  }
  return neither;
}

/** Why this landing is refused over a merge rule nobody committed; undefined when there is none. */
export async function uncommittedMergeRule(input: MergeRulesInput): Promise<string | undefined> {
  const said = (what: string) => `a merge rule that is not committed ${what}. Such a rule is in the repository's info/attributes, in an attributes file of the owner's or in an uncommitted .gitattributes: the owner removes it or commits it. Rebasing the branch changes nothing.`;
  const second = await committedRulesPreview(input);
  if (second) {
    if (!second.conflict && second.tree === input.tree) return undefined;
    const submodules = await onlySubmodules(input, second);
    if (submodules) {
      const neither = await neitherSides(input, submodules);
      return neither.length === 0 ? undefined
        : `this merge would set the submodule ${formatPaths(neither)} to a commit that is neither main's nor this branch's, which Loom does not land. The branch or main has to name the submodule's commit itself.`;
    }
    // A conflicted preview has a tree too, with the markers in it, so the paths that differ can be named.
    const differing = formatPaths((await input.raw(["diff", "--name-only", "-z", "--end-of-options", second.tree, input.tree])).split("\0").filter(Boolean));
    return said(second.conflict
      ? `turns a real conflict between this branch and main into a merged result, in ${differing}`
      : `changes what this merge produces for ${differing}`);
  }
  const merged = await input.autoMerged();
  if (merged.length === 0) return undefined;
  // `--all`, then <path> <attribute> <value> per set attribute.
  const fields = (await input.raw(["check-attr", "-z", "--all", "--", ...merged])).split("\0");
  const union = merged.filter((p) => fields.some((field, i) => i % 3 === 0 && field === p && fields[i + 1] === "merge" && fields[i + 2] === "union"));
  return union.length === 0 ? undefined : `${formatPaths(union)} was merged by the \`merge=union\` rule, and this git cannot tell Loom whether that rule is committed. Rebasing the branch changes nothing.`;
}

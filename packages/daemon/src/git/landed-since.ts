/**
 * What has a branch got since it landed, and can it still land as it is? Card 5a432ac6: a confirm landed, or called
 * landed, commits nobody had reviewed.
 *
 * @decision 5a432ac6 — never answer `none` for something that could not be read, never let a record of a tip that is
 * not on this branch make a freshly cut run look landed, and never bound what is new by a tip whose landing is not on
 * this main.
 */
import { canonicalGit, describeGitFailure, quoteUntrustedText } from "./bounded.js";
import { landingOnBase, ownMergesIn } from "./landing-kept.js";
import { lookUpLandedSquash, mergeTreeVerdict, type BoundedGitDeps } from "./worktrees.js";

/** What Loom wrote down about this branch landing. `tips` are branch tips it landed, each with the commit that landed it
 *  where that was recorded; `landed` says a landing is on record even where no tip of it is known. */
export interface LandingRecord { tips: { tip: string; landedSha?: string }[]; landed: boolean }

export type SinceLanding =
  | { state: "none" }
  /** `commits` counts those that are not merges; `subjects` are the newest of them, as git gave them. `ownMerges` are
   *  the merges a replay without merges would lose. */
  | { state: "since"; tips: string[]; commits: number; subjects: string[]; ownMerges: string[]; conflicts: boolean; branchTip: string; baseSha: string; mainline: string }
  /** It landed, and nothing on record says what of the branch is on this main. */
  | { state: "untold"; ownMerges: string[]; branchTip: string; baseSha: string; mainline: string }
  | { state: "unread"; why: string; mainline: string };

const TIMEOUT_MS = 15_000;
const SUBJECTS_SHOWN = 5;

export async function lookSinceLanding(
  repoPath: string, branch: string, base: string, record: LandingRecord, deps: BoundedGitDeps,
  /** `tip`: judge this commit and not the branch's present one (the pinned landing tip). */
  opts: { tip?: string | null } = {},
): Promise<SinceLanding> {
  let mainline = "main";
  if (!record.landed && !record.tips.length) return { state: "none" };
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
  try {
    // Strict: a git that died without a word must never read as "nothing there".
    const git = deps.gitFactory?.(repoPath, timeoutMs) ?? canonicalGit(repoPath, timeoutMs, undefined, undefined, undefined, undefined, undefined, true);
    const read = async (...args: string[]) => (await git.raw(args)).trim();
    const lines = async (...args: string[]) => (await read(...args)).split(/\s+/).filter(Boolean);
    const named = await read("rev-parse", "--abbrev-ref", "--end-of-options", base);
    if (named && named !== "HEAD") mainline = named.split("\n").pop()!;
    const branchTip = opts.tip || await read("rev-list", "--ignore-missing", "--no-walk", "--end-of-options", `refs/heads/${branch}`);
    if (!branchTip) return { state: "none" }; // no branch, nothing to land
    const baseSha = await read("rev-list", "--no-walk", "--end-of-options", base);
    const own = new Set(await lines("rev-list", "--end-of-options", `${baseSha}..${branchTip}`));
    if (!own.size) return { state: "none" };
    const merges = (since: string[]) => lines("rev-list", "--reverse", "--merges", "--end-of-options", ...since);
    // No tip bounds what is new. The lookup can still prove that the branch as it is has landed.
    const untold = async (): Promise<SinceLanding> => {
      const looked = await lookUpLandedSquash(repoPath, branch, base, deps);
      if (looked.state === "unread") return { state: "unread", why: looked.why, mainline };
      if (looked.state === "landed") return { state: "none" };
      const ownMerges = await ownMergesIn(git, await merges([branchTip, `^${baseSha}`]), baseSha, timeoutMs);
      return { state: "untold", ownMerges, branchTip, baseSha, mainline };
    };

    const known = record.tips.filter((t) => own.has(t.tip));
    if (!known.length) return record.landed ? await untold() : { state: "none" };
    const counting: string[] = [];
    const rest: string[] = [];
    for (const tip of new Set(known.map((t) => t.tip))) {
      let counts = false;
      for (const r of known) {
        if (!counts && r.tip === tip && r.landedSha) counts = await landingOnBase(read, baseSha, r.landedSha);
      }
      (counts ? counting : rest).push(tip);
    }
    if (!counting.length) return await untold();
    // A tip that does not count, under one that does, would be left out along with it.
    for (const lower of rest) {
      for (const upper of counting) {
        if (!(await read("rev-list", "--max-count=1", "--end-of-options", `${upper}..${lower}`))) return await untold();
      }
    }
    const tips = counting.length === 1 ? counting : await lines("merge-base", "--independent", "--end-of-options", ...counting);
    const since = [branchTip, ...tips.map((t) => `^${t}`), `^${baseSha}`];
    const work = await lines("rev-list", "--no-merges", "--end-of-options", ...since);
    const sinceMerges = await merges(since);
    let ownMerges = await ownMergesIn(git, sinceMerges, baseSha, timeoutMs);
    let preview: { tree: string; conflict: boolean } | undefined;
    const previewed = async () => preview ??= await mergeTreeVerdict(repoPath, ["merge-tree", "--write-tree", baseSha, branchTip], timeoutMs, "git merge-tree (work after a landing)", { repoPath, gitFactory: deps.gitFactory });
    if (!work.length && !ownMerges.length) {
      if (!sinceMerges.length) return { state: "none" };
      // A merge that only drops what main gained shows no change of its own: ask what landing the tip would do.
      const { tree, conflict } = await previewed();
      if (!conflict && tree === await read("rev-parse", "--verify", "--end-of-options", `${baseSha}^{tree}`)) return { state: "none" };
      ownMerges = sinceMerges;
    }
    const shown = work.slice(0, SUBJECTS_SHOWN);
    const subjects = shown.length ? (await read("log", "--no-walk=unsorted", "--format=%s", "--end-of-options", ...shown)).split("\n").filter(Boolean) : [];
    return { state: "since", tips, commits: work.length, subjects, ownMerges, conflicts: (await previewed()).conflict, branchTip, baseSha, mainline };
  } catch (e) {
    return { state: "unread", why: `git said: ${quoteUntrustedText(describeGitFailure(e).text, 200)}`, mainline };
  }
}

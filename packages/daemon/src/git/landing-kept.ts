/**
 * Does main still hold what a branch landed before? Card 9b8e00bd: a batch, and a confirm of a branch with
 * later commits, landed again what a person had reverted on main.
 *
 * The question asked is the harm itself: would landing the branch's last landed tip change main?
 *
 * @decision 9b8e00bd — never answer `kept` for something that could not be read, and never compare file
 * contents instead of previewing the merge.
 */
import { canonicalGit, describeGitFailure, quoteUntrustedText } from "./bounded.js";
import { mergeCommitBlocksLinearization, MAX_MERGE_COMMITS_CHECKED } from "./merge-linearization.js";
import { lookUpLandedSquash, mergeTreeVerdict, type BoundedGitDeps } from "./worktrees.js";

export type LandingKept =
  | { state: "kept" }
  /** `tips` are the landed tips asked about; `newer` says the branch has commits after them; `work` that one of those is not
   *  a merge and not on main; `ownMerges` names the merges that cannot be left out unseen. `branchTip`, `tips` and `baseSha` bound the new work.
   *  `noConfirm`: asked at the confirm door, so a confirm cannot be the way on. */
  | { state: "gone"; tips: string[]; landedSha: string; newer: boolean; work: boolean; ownMerges?: string[]; noConfirm?: boolean; branchTip: string; baseSha: string; mainline: string }
  | { state: "unread"; why: string; mainline: string };

const TIMEOUT_MS = 15_000;

export async function checkLandingKept(
  repoPath: string, branch: string, base: string, deps: BoundedGitDeps,
  /** A confirm leaves a branch with nothing newer than its landing as it was (card d8961a90). */
  opts: { onlyNewer?: boolean } = {},
): Promise<LandingKept> {
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
  let mainline = "main";
  try {
    // Strict: a git that died without a word must never read as "no such commit".
    const git = deps.gitFactory?.(repoPath, timeoutMs) ?? canonicalGit(repoPath, timeoutMs, undefined, undefined, undefined, undefined, undefined, true);
    const read = async (...args: string[]) => (await git.raw(args)).trim();
    const lines = async (...args: string[]) => (await read(...args)).split(/\s+/).filter(Boolean);
    const named = await read("rev-parse", "--abbrev-ref", "--end-of-options", base);
    if (named && named !== "HEAD") mainline = named.split("\n").pop()!;
    const branchTip = await read("rev-list", "--ignore-missing", "--no-walk", "--end-of-options", `refs/heads/${branch}`);
    if (!branchTip) return { state: "kept" }; // no branch, nothing to land
    const baseSha = await read("rev-list", "--no-walk", "--end-of-options", base);
    const own = new Set(await lines("rev-list", "--end-of-options", `${baseSha}..${branchTip}`));
    if (!own.size) return { state: "kept" };

    // The lookup first: what it finds is the branch's own tip, newer than any record.
    const landed = new Map<string, string>(); // landed tip -> the commit on main
    const looked = await lookUpLandedSquash(repoPath, branch, base, deps);
    if (looked.state === "unread") return { state: "unread", why: looked.why, mainline };
    if (looked.state === "landed") landed.set(branchTip, looked.sha);
    else {
      for (const r of deps.workerTipLedger?.landingsForBranch(branch) ?? []) {
        if (!own.has(r.tip)) continue; // not on this branch any more, or already part of main
        if (await landingOnBase(read, baseSha, r.landedSha)) landed.set(r.tip, r.landedSha);
      }
    }
    if (!landed.size) return { state: "kept" };
    // The newest landed tip; several that are not one line are each asked.
    const newest = landed.size === 1 ? [...landed.keys()] : await lines("merge-base", "--independent", "--end-of-options", ...landed.keys());
    // Only where the lookup itself proves the landing: a record alone (two for one tip answer it "none") proves nothing to
    // the confirm that follows.
    if (opts.onlyNewer && looked.state === "landed") return { state: "kept" };
    const baseTree = await read("rev-parse", "--verify", "--end-of-options", `${baseSha}^{tree}`);
    for (const tip of newest) {
      const preview = await mergeTreeVerdict(repoPath, ["merge-tree", "--write-tree", baseSha, tip], timeoutMs, "git merge-tree (landed work)", { repoPath, gitFactory: deps.gitFactory });
      if (!preview.conflict && preview.tree === baseTree) continue;
      const since = [branchTip, ...newest.map((t) => `^${t}`), `^${baseSha}`];
      const work = !!(await read("rev-list", "--max-count=1", "--no-merges", "--end-of-options", ...since));
      const ownMerges = await ownMergesIn(git, await lines("rev-list", "--reverse", "--merges", "--end-of-options", ...since), baseSha, timeoutMs);
      return { state: "gone", tips: newest, landedSha: landed.get(tip)!, newer: !newest.includes(branchTip), work, ...(ownMerges.length ? { ownMerges } : {}), ...(opts.onlyNewer ? { noConfirm: true } : {}), branchTip, baseSha, mainline };
    }
    return { state: "kept" };
  } catch (e) {
    return { state: "unread", why: `git said: ${quoteUntrustedText(describeGitFailure(e).text, 200)}`, mainline };
  }
}

/**
 * Whether the commit a landing made is on the line of `baseSha`. A commit git no longer has is not on it; a git that
 * cannot be read throws.
 *
 * @decision 5a432ac6 — only a landing on this line of main counts, for every door that asks.
 */
export async function landingOnBase(read: (...args: string[]) => Promise<string>, baseSha: string, landedSha: string): Promise<boolean> {
  const exists = await read("rev-list", "--ignore-missing", "--no-walk", "--end-of-options", landedSha);
  return !!exists && !(await read("rev-list", "--max-count=1", "--end-of-options", `${baseSha}..${landedSha}`));
}

/** Which of `merges` carry changes of their own, so that a replay which leaves merges out would lose them. */
export async function ownMergesIn(git: Parameters<typeof mergeCommitBlocksLinearization>[0], merges: string[], baseSha: string, timeoutMs: number): Promise<string[]> {
  // @decision 9b8e00bd — a merge is left out of the new work only by the rule every replay uses (card bc2240d7).
  const own: string[] = [];
  for (const merge of merges.slice(0, MAX_MERGE_COMMITS_CHECKED)) {
    if (await mergeCommitBlocksLinearization(git, merge, baseSha, timeoutMs)) own.push(merge);
  }
  return [...own, ...merges.slice(MAX_MERGE_COMMITS_CHECKED)]; // too many to look at: each counts
}

/**
 * THE one command for work after a landing, and the merges it cannot carry. Shas, not names, so that a long name can
 * never push the command past the cut.
 */
export function newCardWay(a: { branchTip: string; tips: string[]; baseSha: string; ownMerges?: string[] }): { merge?: string; command: string } {
  const merge = ownMergesNote(a.ownMerges);
  // `--not`, never `^`: cmd.exe swallows a `^`, and the pasted command would then pick the reverted commit.
  return { ...(merge ? { merge } : {}), command: `git cherry-pick --no-merges ${[shortSha(a.branchTip), "--not", ...a.tips.map(shortSha), shortSha(a.baseSha)].join(" ")}` };
}

const shortSha = (sha: string) => sha.slice(0, 8);

/** "may": the rule also blocks a merge of something that is not on main, and one it could not read. */
function ownMergesNote(ownMerges: string[] | undefined): string | undefined {
  return ownMerges?.length ? `merge ${ownMerges[0]!.slice(0, 7)}${ownMerges.length > 1 ? ` (and ${ownMerges.length - 1} more)` : ""} may have own changes, look at them` : undefined;
}

/**
 * Where Loom cannot say what of a branch has landed: a command that only looks. Never a cherry-pick of everything,
 * which would stop on empty commits or bring back work that was reverted on main.
 */
export function lookOnlyWay(a: { branchTip: string; baseSha: string; ownMerges?: string[] }): { merge?: string; command: string } {
  const merge = ownMergesNote(a.ownMerges);
  return { ...(merge ? { merge } : {}), command: `git log --oneline --no-merges ${shortSha(a.branchTip)} --not ${shortSha(a.baseSha)}` };
}

/**
 * What a manager reads. A notice cuts a reason at 220 characters, so the ways on come first and are kept short, also
 * for a long mainline name. `gated`: without a gate command a confirm does not finish a branch with nothing newer.
 */
export function landingGoneText(gone: Extract<LandingKept, { state: "gone" }>, gated: boolean): string {
  const { mainline, landedSha, newer, work, noConfirm } = gone;
  const { merge, command } = newCardWay(gone);
  const head = `${mainline} no longer holds landing ${landedSha.slice(0, 7)}.`;
  const back = "Old work: revert the revert there.";
  if (!newer) {
    const later = gated && !noConfirm ? "worker_merge_confirm finishes it" : "nothing is left to land, close the card by hand";
    return `${head} Nothing newer on the branch. Changed by a later card: ${later}. ${back} Not landed.`;
  }
  if (!work) return `${head} ${merge ? `Since then ${merge}` : "Only merges since, no new work"}. ${back} Not landed.`;
  // One way out for every branch with new work: on a NEW card, because the landed one gives back its kept folder.
  const way = `On a new card: \`${command}\`${merge ? `; ${merge}` : ""}.`;
  return `${head} ${way} ${merge ? "Old: revert the revert." : back} Not landed: the branch as it is would bring back, or conflict with, what was taken out or changed since.`;
}

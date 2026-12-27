import type { SimpleGit } from "simple-git";
import { withTimeout, GitUnansweredError, isSilentGitExit } from "./bounded.js";
import { shownLine } from "./shown-text.js";

// The ONE definition of "may this merge commit be skipped when a branch's own commits are replayed onto main?" — shared by `merge_batch`'s landing (batch-merge.ts) and by the owed-commit
// computation for a HELD branch (`computeOwedLanding`, worktrees.ts, card 13fc5227), so the two replay paths cannot drift (card bc2240d7: skipping a merge that carries resolution content
// silently loses it).

/** Bound on how many merge commits one branch may carry before it is dropped unexamined (each is up to
 *  three bounded git calls). */
export const MAX_MERGE_COMMITS_CHECKED = 20;

/** `undefined` when merge commit `mergeSha` is a pure main-forward that landing may skip; otherwise
 *  the failing condition, worded for the drop reason. Fails CLOSED: a git error returns a reason, and a read
 *  that got no answer THROWS {@link GitUnansweredError}.
 *  (i) every non-first parent must be an ancestor of `mainRef`; (ii) `git diff-tree --cc` must be empty
 *  (card bc2240d7 — see batch-merge.ts's file header). */
export async function mergeCommitBlocksLinearization(
  git: Pick<SimpleGit, "raw">, mergeSha: string, mainRef: string, timeoutMs: number,
  /** A handle that rejects every exit other than 0, for `diff-tree`. */
  strict?: (args: string[]) => Promise<string>,
): Promise<string | undefined> {
  // @decision ba4a3a35 — every read here proves it answered: silence read as "no content of its own" skips the merge
  // and drops what was written in it.
  const answer = async (args: string[], label: string, question: string, raw?: (args: string[]) => Promise<string>): Promise<string> => {
    try {
      return await withTimeout(raw ? raw(args) : git.raw(args), timeoutMs, label);
    } catch (e) {
      if (isSilentGitExit(e)) throw new GitUnansweredError(question);
      throw e;
    }
  };
  let parents: string[];
  try {
    // @decision 4b559feb — `--end-of-options` before `mergeSha`: it is always a sha read back from a
    // prior `rev-list --merges` call, but an option-shaped value would otherwise be re-entered into
    // rev-list's own option parser.
    const listed = await answer(["rev-list", "--parents", "-n", "1", "--end-of-options", mergeSha], "git rev-list --parents (batch land, merge parents)", "a merge commit's parents");
    const [self, ...rest] = listed.trim().split(/\s+/);
    if (self !== mergeSha) throw new GitUnansweredError("a merge commit's parents");
    parents = rest;
  } catch (e) {
    if (e instanceof GitUnansweredError) throw e;
    return `could not be inspected (${(e as Error).message})`;
  }
  for (const p of parents.slice(1)) {
    // `p` is on main iff no commit of `p` is left after excluding `mainRef`: a count, so that the answer is printed.
    // Not `--is-ancestor`: its "no" is a silent exit 1, which a git that died also leaves.
    // @decision 868e0135 — `--end-of-options` before `p` (defense-in-depth: p/mainRef are always resolved shas).
    let count: string;
    try {
      count = (await answer(["rev-list", "--count", "--max-count=1", "--end-of-options", p, `^${mainRef}`], "git rev-list (batch land, parent on main)", "whether a merged parent is on main")).trim();
    } catch (e) {
      if (e instanceof GitUnansweredError) throw e;
      return `merges ${p.slice(0, 7)}, which could not be checked against main (${shownLine((e as Error).message, 400)})`;
    }
    if (count !== "0" && count !== "1") throw new GitUnansweredError("whether a merged parent is on main");
    if (count === "1") return `merges ${p.slice(0, 7)}, which is not reachable from main`;
  }
  // Without `--no-commit-id` git prints the merge's own id first, also when there is no content: the proof it ran.
  let shown: string;
  try {
    // @decision ba4a3a35 — strict: output cut off after the id line looks exactly like "no content of its own".
    shown = await answer(["diff-tree", "--cc", "-p", "-r", mergeSha], "git diff-tree --cc (batch land, resolution content)", "what a merge commit itself changes", strict);
  } catch (e) {
    if (e instanceof GitUnansweredError) throw e;
    return `could not be checked for resolution content (${(e as Error).message})`;
  }
  if (!shown.startsWith(`${mergeSha}\n`)) throw new GitUnansweredError("what a merge commit itself changes");
  if (shown.slice(mergeSha.length).trim() !== "") return "carries conflict-resolution content of its own";
  return undefined;
}

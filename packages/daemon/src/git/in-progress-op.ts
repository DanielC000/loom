// The pure half of the in-progress-git-operation check (the reading half is `readInProgressGitOp` in worktrees.ts).
// Import-free on purpose: the worker kickoff composer uses it without loading the git layer.

export type GitOperation = "merge" | "rebase" | "cherry-pick" | "revert" | "sequencer" | "bisect";

/** `unreadable` means "cannot tell", which every caller treats like an operation in progress, never like none.
 *  `trustRefusal` marks an unreadable caused by a canonical-git trust refusal. */
export type InProgressGitOp =
  | { state: "in-progress"; ops: GitOperation[] }
  | { state: "unreadable"; error: string; trustRefusal?: true };

/** Put before a command that rewrites the work tree: recursing, it writes wherever a submodule's `core.worktree` points (card 4f7dbb6f). */
const GIT = "git -c submodule.recurse=false";

/** `--quit` only forgets the operation; it is never offered as a way to finish one. */
const quitOnly = (cmd: string, cost: string): string => `Use \`${cmd} --quit\` only when \`git status\` shows nothing left to continue: ${cost}`;

const FINISH: Record<GitOperation, string> = {
  merge: `resolve, \`git add\` only the files you resolved, by name (never \`git add -A\` or \`git add .\`), and \`git commit\`, or \`${GIT} merge --abort\` to drop it. ${quitOnly("git merge", "a commit made after it is no longer a merge")}`,
  rebase: `\`git rebase --continue\` or \`git rebase --abort\` (for a \`git am\`, the \`git am\` forms). ${quitOnly("git rebase", "it leaves the new commits on a detached HEAD only, and a `git am` drops its remaining patches")}`,
  "cherry-pick": `\`git cherry-pick --continue\` or \`${GIT} cherry-pick --abort\`. ${quitOnly("git cherry-pick", "the remaining picks are forgotten")}`,
  revert: `\`git revert --continue\` or \`${GIT} revert --abort\`. ${quitOnly("git revert", "the remaining reverts are forgotten")}`,
  sequencer: `\`git cherry-pick --continue\` or \`git revert --continue\` (or \`${GIT} cherry-pick --abort\` / \`${GIT} revert --abort\`), whichever \`git status\` names. ${quitOnly("git cherry-pick", "the remaining picks are forgotten")}`,
  bisect: `\`${GIT} bisect reset\``,
};

/** A short name for the operation, e.g. "a merge" or "a cherry-pick/sequencer operation". */
export function inProgressOpName(op: InProgressGitOp): string {
  return op.state === "unreadable" ? "a git operation whose state could not be read" : `a ${op.ops.join("/")} in progress`;
}

/** How to get out of it, in one sentence. */
export function inProgressOpRemedy(op: InProgressGitOp): string {
  if (op.state === "unreadable") return `Run \`git status\` in the worktree to inspect it, then retry (the read failed with: ${op.error}).`;
  return `To finish it: ${FINISH[op.ops[0]!]}.`;
}

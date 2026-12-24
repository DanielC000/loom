// The pure half of the in-progress-git-operation check (the reading half is `readInProgressGitOp` in worktrees.ts).
// Loads no git on purpose: the worker kickoff composer uses it without the git layer.
import { COPY_HOW, SHELL_NAME_FACT } from "./shell-name.js";

export type GitOperation = "merge" | "rebase" | "cherry-pick" | "revert" | "sequencer" | "bisect";

/** `unreadable` means "cannot tell", which every caller treats like an operation in progress, never like none.
 *  `trustRefusal` marks an unreadable caused by a canonical-git trust refusal. */
export type InProgressGitOp =
  // `commits`: on a reused worktree, those the operation made or that were made since it stopped.
  | { state: "in-progress"; ops: GitOperation[]; commits?: string[] }
  | { state: "unreadable"; error: string; trustRefusal?: true };

/** Put before a command that rewrites the work tree: recursing, it writes wherever a submodule's `core.worktree` points (card 4f7dbb6f). */
const GIT = "git -c submodule.recurse=false";

/** `--quit` only forgets the operation; it is never offered as a way to finish one. */
const quitOnly = (cmd: string, cost: string): string => `Use \`${cmd} --quit\` only when \`git status\` shows nothing left to continue: ${cost}`;

const RESOLVE = "resolve, `git add` only the files you resolved, by name (never `git add -A` or `git add .`), then";
// @decision 6e50f704 — never offer an abort here: it discards work, also inside files the operation wrote.
const FINISH: Record<GitOperation, string> = {
  merge: `${RESOLVE} \`git commit\`. ${quitOnly("git merge", "a commit made after it is no longer a merge")}`,
  rebase: `${RESOLVE} \`git rebase --continue\` (for a \`git am\`, the \`git am\` form); if it refuses because of unstaged changes, \`git add\` them by name first. ${quitOnly("git rebase", "it leaves the new commits on a detached HEAD only, and a `git am` drops its remaining patches")}`,
  "cherry-pick": `${RESOLVE} \`git cherry-pick --continue\`. ${quitOnly("git cherry-pick", "the remaining picks are forgotten")}`,
  revert: `${RESOLVE} \`git revert --continue\`. ${quitOnly("git revert", "the remaining reverts are forgotten")}`,
  sequencer: `${RESOLVE} \`git cherry-pick --continue\` or \`git revert --continue\`, whichever \`git status\` names. ${quitOnly("git cherry-pick", "the remaining picks are forgotten")}`,
  bisect: `\`${GIT} bisect reset\``,
};

const CANNOT = "If it cannot be finished, do not abort it: copy every changed tracked file out of the worktree first (keeping each relative path, overwriting nothing), then report it blocked, saying what you copied and where.";

/** A short name for the operation, e.g. "a merge" or "a cherry-pick/sequencer operation". */
export function inProgressOpName(op: InProgressGitOp): string {
  return op.state === "unreadable" ? "a git operation whose state could not be read" : `a ${op.ops.join("/")} in progress`;
}

/** How to get out of it, in one sentence. */
export function inProgressOpRemedy(op: InProgressGitOp): string {
  if (op.state === "unreadable") return `Run \`git status\` in the worktree to inspect it, then retry (the read failed with: ${op.error}).`;
  return `To finish it: ${FINISH[op.ops[0]!]}.${op.ops[0] === "bisect" ? "" : ` ${SHELL_NAME_FACT} ${CANNOT} ${COPY_HOW}`}`;
}

/**
 * What the manager's spawn answer says of an open operation. `unprotected` is the reused worktree's own text, when it
 * has one; `noCommands` (an unread HEAD) means no command is named at all.
 */
export function openOpWarning(op: InProgressGitOp, worktreePath: string, unprotected?: { noCommands?: boolean }): string {
  const head = `heads up: the reused worktree has ${inProgressOpName(op)}, so Loom left it untouched — ` +
    (unprotected ? "See unprotectedWarning." : "the worker's kickoff already says how to finish it, never to abort it.");
  if (unprotected?.noCommands) return head;
  const commits = op.state === "in-progress" ? op.commits : undefined;
  return `${head} Before any abort of your own, in ${worktreePath}: copy EVERY changed tracked file out (also those the operation wrote), ` +
    "and give HEAD a branch (`git branch <name> HEAD`), or the commits made by the operation or since it stopped are lost" +
    (commits ? `: ${commits.join(" ")}${commits.length >= 20 ? " (the first 20; `git rev-list --count HEAD --not --branches --tags` there says how many)" : ""}.` : ".") +
    ` ${COPY_HOW}`;
}

/**
 * The one place that builds a `git merge` or `git cherry-pick` which writes a result. The config keys that
 * steer what such a call produces are pinned for every canonical git call (`LANDING_CONFIG`, git/bounded.ts);
 * what has to be per call is here: the strategy, the checked-out branch's `mergeoptions`, and the flags.
 *
 * @decision cb762c4b — git config must not choose what a landing puts on main: never write a merge or
 * cherry-pick argv anywhere else, and never leave the strategy or the branch's `mergeoptions` to config.
 */
import { GitUnansweredError } from "./bounded.js";
import type { MergeSupport } from "./forward-preflight.js";

export type MergeStrategy = "ort" | "recursive";

/** Always named, so `pull.twohead` cannot choose. An unreadable git version counts as current, and an older git then refuses `ort` by name. */
export function mergeStrategy(support: MergeSupport): MergeStrategy {
  return support.ort ? "ort" : "recursive";
}

/**
 * A key's value, empty when unset (a quiet exit 1 would otherwise depend on who runs git). git ends even an empty
 * value with a newline.
 *
 * @decision ba4a3a35 — never read output without it as "unset": a git that died leaves exactly that.
 */
export async function readSetting(raw: (args: string[]) => Promise<string>, key: string): Promise<string> {
  const out = await raw(["config", "--default=", "--get", key]);
  if (!out.endsWith("\n")) throw new GitUnansweredError(`the git setting ${key}`);
  return out.trim();
}

/** The branch `raw`'s HEAD is on, empty when detached (which `symbolic-ref -q` answers with a quiet exit 1). */
export async function checkedOutBranch(raw: (args: string[]) => Promise<string>): Promise<string> {
  const name = (await raw(["rev-parse", "--symbolic-full-name", "HEAD"])).trim();
  // @decision ba4a3a35 — silence is not "detached": detached prints `HEAD`.
  if (name !== "HEAD" && !name.startsWith("refs/")) throw new GitUnansweredError("which branch is checked out");
  return name === "HEAD" ? "" : name.replace(/^refs\/heads\//, "");
}

/** `-c` arguments that empty `branch.<b>.mergeoptions`, or why they cannot (`-c` splits a key at its first `=`). */
export async function emptiedMergeOptions(
  raw: (args: string[]) => Promise<string>, branch: string,
): Promise<{ ok: true; args: string[] } | { ok: false; reason: string }> {
  if (branch === "") return { ok: true, args: [] }; // detached: no branch, no branch options
  if (!branch.includes("=")) return { ok: true, args: ["-c", `branch.${branch}.mergeoptions=`] };
  // `--default=` so that an unset key is not a quiet exit 1.
  if ((await readSetting(raw, `branch.${branch}.mergeoptions`)) === "") return { ok: true, args: [] };
  return { ok: false, reason: `the checked-out branch "${branch}" has mergeoptions in git config, and Loom cannot switch them off for a branch name with "=" in it` };
}

/**
 * The owner's checkout moving to a prepared commit whose parent is its HEAD: a two-way checkout that refuses
 * over anything in the way instead of merging there. `--no-verify-signatures` is for that commit of Loom's own
 * only, which nobody signed: the branch tips are checked first (git/signatures.ts).
 */
export const squashMergeArgs = (strategy: MergeStrategy, prepared: string): string[] =>
  ["merge", "--squash", "--ff-only", "--no-overwrite-ignore", "--no-verify-signatures", "-s", strategy, prepared];

/** A real squash merge, only ever in a throwaway worktree (git/landing-tree.ts). */
export const scratchSquashArgs = (strategy: MergeStrategy, tip: string): string[] =>
  ["merge", "--squash", "-s", strategy, tip];

/** The batch's advance of canonical main, onto the commits Loom assembled from tips it checked. */
export const fastForwardArgs = (strategy: MergeStrategy, commit: string): string[] =>
  ["merge", "--ff-only", "--no-squash", "--commit", "--no-overwrite-ignore", "--no-verify-signatures", "-s", strategy, commit];

/** One commit of a batch candidate, staged in the batch worktree. */
export const cherryPickArgs = (strategy: MergeStrategy, commit: string): string[] =>
  ["cherry-pick", `--strategy=${strategy}`, "--no-commit", commit];

/**
 * Main into a worker's worktree (card 6e50f704): `options` goes before the commit. Without a preview git must
 * not follow a rename, and uses `recursive`, since `ort` follows one even with `merge.renames=false`.
 */
export function worktreeMergeArgs(branch: string, preview: boolean): { command: string[]; strategy: string[] } {
  const noBranchOptions = ["-c", `branch.${branch}.mergeoptions=`];
  return {
    command: preview
      ? [...noBranchOptions, "merge", "--no-autostash"]
      : [...noBranchOptions, "-c", "merge.renames=false", "-c", "merge.directoryRenames=false", "-c", "merge.autoStash=false", "merge"],
    strategy: ["-s", preview ? "ort" : "recursive"],
  };
}

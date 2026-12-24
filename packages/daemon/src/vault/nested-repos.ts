/**
 * Committing a vault that holds nested repositories without starting a git inside one: a git in there runs
 * on the nested repository's own config, which nothing judges.
 *
 * @decision 81ed9147 — never let `add`, `status` or `commit` look into a nested work tree for changes. `add .`
 *  does so for an unmoved gitlink whatever `.gitmodules` or `diff.ignoreSubmodules` says, so those are kept
 *  out of it; a moved one it records without looking, under its own rules (which differ between git versions).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** For every `status`: beats `.gitmodules` and `submodule.<n>.ignore`, and still shows a moved nested HEAD. */
export const NESTED_STATUS_FLAG = "--ignore-submodules=dirty";

/** Every index entry. */
export const NESTED_LIST_ARGS = ["ls-files", "-s", "-z"];
/** What differs from the index, nested work trees unread: moved gitlinks, deleted ones, and ones git sees
 *  beyond a symbolic link. A skip-worktree or assume-unchanged entry is never listed. */
export const CHANGED_ARGS = ["diff-files", "--name-only", "-z", NESTED_STATUS_FLAG];

/** The gitlinks of {@link NESTED_LIST_ARGS} output. `undecodable`: a name is not UTF-8, so it cannot be
 *  named back to git and nothing may be committed. */
export function gitlinks(staged: string): { links: string[]; undecodable: boolean } {
  const links = new Set<string>();
  let undecodable = false;
  for (const entry of staged.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const file = entry.slice(entry.indexOf("\t") + 1);
    if (file.includes("\uFFFD")) undecodable = true;
    else links.add(file);
  }
  return { links: [...links], undecodable };
}

/** The gitlinks `add` must not see: unchanged by {@link CHANGED_ARGS} and holding a `.git`, so git would
 *  start inside to look for changes. There is nothing of theirs to stage. */
export function unmovedRepos(root: string, links: string[], changed: string): string[] {
  const moved = new Set(changed.split("\0"));
  return links.filter((file) => {
    if (moved.has(file)) return false;
    try { fs.lstatSync(path.join(root, file, ".git")); return true; } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // Anything but "not there" may hide a repository: keep git out of it.
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  });
}

/** `add` everything but `skip`. The pathspecs travel in a file, so their number meets no command-line
 *  limit; call `dispose` when the command has ended. */
export function stageArgsAround(skip: string[], add: string[]): { args: string[]; dispose: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-vault-spec-"));
  const file = path.join(dir, "pathspec");
  fs.writeFileSync(file, [".", ...skip.map((l) => `:(exclude,literal)${l}`)].join("\0"));
  return {
    args: [...add, `--pathspec-from-file=${file}`, "--pathspec-file-nul"],
    dispose: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a temp file */ } },
  };
}

/** What decides whether `commit` may run. `git commit` with nothing to commit prints the long status, which
 *  starts a git inside every nested repository; a merge to conclude is committed all the same. */
export const UNMERGED_ARGS = ["ls-files", "-u", "-z"];
export const HEAD_ARGS = ["rev-parse", "--revs-only", "HEAD"];
export const MERGE_HEAD_ARGS = ["rev-parse", "--revs-only", "MERGE_HEAD"];
export const stagedArgs = (head: string): string[] =>
  head ? ["diff-index", "--cached", "--name-only", "-z", NESTED_STATUS_FLAG, head, "--"] : ["ls-files", "--cached", "-z"];

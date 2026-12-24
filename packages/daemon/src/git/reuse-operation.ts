/**
 * What an open git operation in a reused worktree writes, and which tracked changes there are somebody's own work.
 * Read-only.
 *
 * @decision 6e50f704 — `--abort` discards tracked work, so no worker text offers it; and never offer "finish"
 * while later steps could put somebody's own work in a later abort's way.
 */
import fs from "node:fs";
import path from "node:path";
import { plannedChanges, type PlannedChange, type RawGit, type StatusEntry } from "./forward-preflight.js";
import type { GitOperation } from "./in-progress-op.js";

import { copyList, notCopied, SAVE_ALL_STEP, showName } from "./reuse-look.js";
import { bashName, COPY_HOW, MAX_COPIED, SHELL_NAME_FACT } from "./shell-name.js";

const ABSENT_MODE = "000000";
/** Todo commands that replay one named commit. Any other line's effect cannot be told. */
const REPLAY = new Set(["pick", "p", "revert", "edit", "e", "reword", "r", "squash", "s", "fixup", "f", "drop", "d"]);

export interface OperationLook {
  /** Every path finishing or aborting can write. */
  changes: PlannedChange[];
  /** Tracked changes at paths the stopped step does not write: somebody's work, which `--abort` can discard. */
  ownWork: string[];
  /** Steps are left after the stopped one, so finishing does not end the operation. */
  stepsLeft: boolean;
}

/** A state file of the operation, or `""` when it is not there. */
const read = (gitDir: string, file: string): string => {
  try { return fs.readFileSync(path.join(gitDir, file), "utf8"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
};

const todoLines = (text: string): string[][] => text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && l !== "noop").map((l) => l.split(/\s+/));

const has = async (raw: RawGit, rev: string): Promise<string> => {
  // A quiet exit 1 resolves empty.
  try { return (await raw(["rev-parse", "-q", "--verify", "--end-of-options", `${rev}^{commit}`])).trim(); }
  catch { return ""; }
};

/** Throws when what the operation would write cannot be told. */
export async function lookAtOperation(
  raw: RawGit, ops: readonly GitOperation[], status: readonly StatusEntry[], index: ReadonlyMap<string, string>,
): Promise<OperationLook> {
  const gitDir = (await raw(["rev-parse", "--absolute-git-dir"])).trim();
  const head = (await raw(["rev-parse", "--verify", "HEAD"])).trim();
  const written: PlannedChange[] = [];
  const own = new Set<string>();
  let stepsLeft = false;
  const diff = async (from: string, to: string, mine: boolean) => {
    const changes = await plannedChanges(raw, from, to);
    written.push(...changes);
    if (mine) for (const c of changes) own.add(c.path);
  };
  const todo = async (file: string, stopped: boolean) => {
    // A todo that is not there says nothing about what is left: count steps as left. (Any other read error throws.)
    if (!fs.existsSync(path.join(gitDir, file))) stepsLeft = true;
    const lines = todoLines(read(gitDir, file));
    // The sequencer keeps the stopped pick as its first line; a rebase has already taken it off.
    if (lines.length > (stopped ? 1 : 0)) stepsLeft = true;
    for (const [command, sha] of lines) {
      if (!REPLAY.has(command!) || !sha) throw new Error(`the operation has a "${command}" step, whose effect cannot be told`);
      await diff(`${sha}^`, sha, false);
    }
  };

  if (ops.includes("bisect")) {
    const start = read(gitDir, "BISECT_START").trim();
    const target = (await has(raw, `refs/heads/${start}`)) || (await has(raw, start));
    if (!target) throw new Error("the bisect's start could not be resolved");
    await diff(head, target, false);
  }
  if (ops.includes("merge")) {
    for (const other of read(gitDir, "MERGE_HEAD").split(/\s+/).filter(Boolean)) {
      const base = (await raw(["merge-base", "--end-of-options", head, other])).trim();
      await diff(base, other, true);
      await diff(head, other, false);
      // The merge follows HEAD's renames, so it writes under the new name too.
      const fields = (await raw(["diff", "--name-status", "-M", "-z", "--end-of-options", base, head])).split("\0");
      for (let i = 0; i < fields.length - 1; i++) {
        if (!fields[i]!.startsWith("R")) { i++; continue; }
        if (own.has(fields[i + 1]!)) own.add(fields[i + 2]!);
        i += 2;
      }
    }
  }
  if (ops.includes("rebase")) {
    const orig = read(gitDir, "rebase-merge/orig-head").trim();
    if (!orig) throw new Error("this rebase or `git am` keeps state Loom cannot read");
    await diff(head, orig, false);
    const stopped = await has(raw, "REBASE_HEAD");
    if (stopped) await diff(`${stopped}^`, stopped, true);
    await todo("rebase-merge/git-rebase-todo", false);
  }
  const single = (await has(raw, "CHERRY_PICK_HEAD")) || (await has(raw, "REVERT_HEAD"));
  if (single && !ops.includes("rebase")) await diff(`${single}^`, single, true);
  if (ops.includes("sequencer") || read(gitDir, "sequencer/todo")) {
    const orig = read(gitDir, "sequencer/head").trim();
    if (orig) await diff(head, orig, false);
    await todo("sequencer/todo", !!single);
  }

  const paths = new Map<string, PlannedChange>();
  for (const c of written) {
    const newMode = c.newMode !== ABSENT_MODE ? c.newMode : paths.get(c.path)?.newMode ?? ABSENT_MODE;
    paths.set(c.path, { path: c.path, oldMode: index.get(c.path) ?? ABSENT_MODE, newMode, newSha: c.newSha });
  }
  // A bisect's reset refuses over tracked changes, so none of them is at risk from it.
  const ownWork = ops.includes("bisect") ? [] : status.filter((e) => !e.untracked)
    .flatMap((e) => (e.oldPath ? [e.oldPath, e.path] : [e.path])).filter((p) => !own.has(p));
  return { changes: [...paths.values()], ownWork: [...new Set(ownWork)].sort(), stepsLeft };
}

/** The texts for an open operation with steps left beside work of somebody's own: neither finish nor abort. */
export function ownWorkTexts(look: OperationLook): { forWorker: string; forManager: string } {
  const count = look.ownWork.length;
  if (count > MAX_COPIED) {
    return {
      forWorker: `**Do not finish and do not abort this operation.** It holds tracked changes of somebody's own in ${count} files, too many to copy by name. ` +
        "Copy nothing by guess, change nothing and call worker_report with status blocked, saying that. Your manager settles it by hand.",
      forManager: `heads up: the reused worktree has an unfinished operation with steps left, and work of its own in ${count} files, too many to list. ` +
        `The worker is told to change nothing and report blocked. Save ALL changed tracked files first: ${SAVE_ALL_STEP} Then settle the operation by hand (a new start says the same until you do).`,
    };
  }
  const names = look.ownWork.filter((n) => bashName(n) !== null).map((n) => showName(n, true)).join(", ");
  return {
    forWorker: "**Do not finish and do not abort this operation.** The files listed below hold tracked changes it did not write. " +
      "Abort would discard them, and finishing puts them into the operation's own commits, which a later abort destroys. Instead copy each file listed with a form to type " +
      `into a new folder under \`$LOOM_PROJECT_WORK_DIR\`. ${COPY_HOW} ${SHELL_NAME_FACT} Then call worker_report with status blocked, saying what you copied and where, and what you did not. Your manager settles it by hand.` +
      `\n\nThe files:\n${copyList(look.ownWork)}`,
    forManager: `heads up: the reused worktree has an unfinished operation with steps left, and work of its own in ${count} file(s)${names ? ` (${names})` : ""}. ` +
      "The worker is told to copy it out and report blocked with the folder, not to finish or abort. Your step: settle the operation by hand (a new start says the same until you do), and put that folder into the next kickoff." +
      notCopied(look.ownWork, "settle the operation by hand."),
  };
}

/**
 * The commits only HEAD holds: those the operation made, and those made since it stopped. An abort or a reset can
 * drop them.
 */
export async function operationCommits(raw: RawGit): Promise<string[]> {
  return (await raw(["rev-list", "--max-count=20", "HEAD", "--not", "--branches", "--tags"])).split(/\s+/).filter(Boolean);
}

/** `git bisect reset` leaves commits made during the bisect behind: neither finish nor abort. */
export function bisectCommitsTexts(commits: readonly string[], count: number): { forWorker: string; forManager: string } {
  const shas = commits.join(" ") + (count > commits.length ? ` and ${count - commits.length} more (${count} in all)` : "");
  return {
    forWorker: `**Do not finish and do not abort this bisect.** HEAD holds commit(s) no branch or tag holds, which \`git bisect reset\` would drop: ${shas}. ` +
      "Change nothing and call worker_report with status blocked. Your manager settles it by hand.",
    forManager: `heads up: the reused worktree has a bisect with commit(s) no branch or tag holds (${shas}). Give them a branch before any \`git bisect reset\` (\`git branch <new name> ${commits[0]}\`; a new start says the same until you do).`,
  };
}

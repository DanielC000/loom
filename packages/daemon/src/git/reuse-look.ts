/**
 * The one look at a REUSED worktree before a worker or manager is told what to do by hand there: is there anything
 * git would not protect? Nothing here writes to the worktree or its index.
 *
 * @decision 6e50f704 — when it finds anything, the text holds only steps that rewrite nothing (unlink, move,
 * `rmdir`, copy and clear a mark) and ends in "report blocked": never add a restore, reset, commit or merge to it.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  findAtTracked, findInTheWay, hiddenIndexEntries, ignoredInLoomPlaces,
  type InTheWay, type PlannedChange, type RawGit, type StatusEntry,
} from "./forward-preflight.js";
import { submoduleHoldsUnseenWork, submoduleIsAsRecorded } from "./dirty-paths.js";
import { neutraliseOneLineText } from "../sessions/current-plan.js";
import { bashName, codeSpan, COPY_HOW, holdsUnseen, MAX_COPIED, MOVE_HOW, SHELL_NAME_FACT, showUnseen } from "./shell-name.js";

const GITLINK_MODE = "160000";
const LINK_MODE = "120000";
/** Names shown per class, and their total characters; a name is never cut. */
const CLASS_MAX_NAMES = 20;
const CLASS_MAX_CHARS = 4_000;
/** Paths looked at between two turns of the event loop. */
const YIELD_EVERY = 200;
/** A marked file larger than this is not read: it counts as a hidden edit (the safe side). */
const MARK_HASH_MAX_BYTES = 32 * 1024 * 1024;

/** What to do with what was found, in the order it has to be done. */
export type SafeClass = "link" | "move" | "rmdir" | "assume" | "skip" | "leave";

export interface Unprotected {
  found: Record<SafeClass, string[]>;
  /** What each link points at: after it is removed, that is written nowhere else. */
  targets?: Record<string, string>;
  /** Tracked links that show as changed: somebody may have pointed them elsewhere on purpose. */
  retargeted?: string[];
  /** The names to move that are folders. */
  folders?: string[];
  /** Set when the look itself could not be made. */
  unread?: string;
  /** With {@link unread}: HEAD itself could not be read, so no command is named to anybody. */
  noCommands?: boolean;
}

/**
 * A worktree name as one line that names exactly it: quoted when it holds anything a plain line would not show.
 * `"…"` is a JSON string.
 */
export function showName(name: string, always = false): string {
  const odd = holdsUnseen(name) || /["\\`]|^\s|\s$/.test(name);
  if (!odd && !always) return neutraliseOneLineText(name);
  return neutraliseOneLineText(showUnseen(JSON.stringify(name)));
}

interface IndexEntry { mode: string; sha: string }

async function indexEntries(raw: RawGit): Promise<Map<string, IndexEntry>> {
  const entries = new Map<string, IndexEntry>();
  for (const rec of (await raw(["ls-files", "-s", "-z"])).split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [mode, sha] = rec.slice(0, tab).split(" ");
    entries.set(rec.slice(tab + 1), { mode: mode!, sha: sha! });
  }
  return entries;
}

const blobId = (body: Buffer, like: string): string =>
  createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${body.length}\0`).update(body).digest("hex");

/** Every CRLF as LF, as `core.autocrlf` stores it. */
const withLf = (body: Buffer): Buffer => Buffer.from(body.toString("latin1").replace(/\r\n/g, "\n"), "latin1");

export interface LookInput {
  worktreePath: string;
  raw: RawGit;
  /** A bounded git in one submodule's folder. */
  submoduleRaw: (dir: string) => RawGit;
  status: readonly StatusEntry[];
  /** What the next step there writes: the merge of main (also one that conflicts), or the re-cut. */
  changes: readonly PlannedChange[];
  /** Main is still to be merged: that merge also writes under git's own collision names. */
  merging: boolean;
  /** A path Loom re-writes at every spawn, whose loss costs nothing. */
  loomOwned: (p: string, kind: InTheWay["kind"]) => boolean;
  /** HEAD is on the branch and no operation is open, so a change here is visible work that may be committed. */
  mayCommit?: boolean;
}

/** A link's target as git stores it: Windows reads it back with backslashes. */
const linkTarget = (file: string): string => {
  const target = fs.readlinkSync(file);
  return process.platform === "win32" ? target.replace(/\\/g, "/") : target;
};

const lstat = (p: string): fs.Stats | null => {
  try { return fs.lstatSync(p); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
};

/** Everything here that a merge, reset or restore by hand could lose and no commit holds. Throws when it cannot look. */
export async function lookForUnprotected(input: LookInput): Promise<Unprotected | undefined> {
  const { worktreePath, raw, submoduleRaw, status, changes, loomOwned } = input;
  const found: Record<SafeClass, Set<string>> = { link: new Set(), move: new Set(), rmdir: new Set(), assume: new Set(), skip: new Set(), leave: new Set() };
  const at = (p: string) => path.join(worktreePath, p);
  const index = await indexEntries(raw);
  const modes = new Map([...index].map(([p, e]) => [p, e.mode]));
  const hidden = await hiddenIndexEntries(raw);
  const ignored = await ignoredInLoomPlaces(raw);
  const assumed = new Set(hidden.assumeUnchanged);
  const autocrlf = (await raw(["config", "--get", "--default", "false", "core.autocrlf"])).trim().toLowerCase() !== "false";

  const reported = status.filter((e) => !e.untracked).flatMap((e) => (e.oldPath ? [e.oldPath, e.path] : [e.path]));
  const marked = [...new Set([...hidden.assumeUnchanged, ...hidden.skipWorktree])];
  // @decision 6e50f704 — only what no commit holds is listed: never tell a worker to move its own committed work.
  const held = { modes, marked: new Set(marked), reported: new Set(reported) };

  const sort = (items: readonly InTheWay[]) => {
    for (const { path: p, kind } of items) {
      if (kind === "modified") continue; // visible to `status`, or a mark: both are looked at on their own
      if (kind === "marked") (assumed.has(p) ? found.assume : found.skip).add(p);
      else if (kind === "link") found.link.add(p);
      else if (kind === "empty-folder") found.rmdir.add(p);
      else if (kind === "unreadable" || kind === "odd-name") found.leave.add(p);
      else if (kind === "nested-repo") {
        // A `.git` FILE: its commits are only here, and moving the folder loses them.
        (lstat(path.join(at(p), ".git"))?.isDirectory() ? found.move : found.leave).add(p);
      } else found.move.add(p);
    }
  };
  sort(await findInTheWay({ worktreePath, changes, status, ignored, hidden, refuseModified: false, loomOwned, held }));
  // A checkout that cannot finish resets every reported path, so each is asked about, not only what gets written.
  if (reported.length + marked.length > 0) {
    sort(await findAtTracked({ worktreePath, paths: [...new Set([...reported, ...marked])], modes, status, ignored, hidden, held }));
  }

  // Hidden edits: a marked file whose content is not what the index holds, wherever it is.
  const written = new Set(changes.map((c) => c.path));
  let looked = 0;
  for (const p of marked) {
    if (++looked % YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const entry = index.get(p);
    if (!entry) continue;
    const parts = p.split("/");
    let parentStops = false;
    for (let i = 1; i < parts.length && !parentStops; i++) {
      const parent = lstat(at(parts.slice(0, i).join("/")));
      if (parent === null) break;
      // A file or a link where a folder was: named by `findAtTracked` above.
      parentStops = !parent.isDirectory();
    }
    if (parentStops) continue;
    const st = lstat(at(p));
    if (st === null) continue;
    if (entry.mode === GITLINK_MODE) {
      // @decision 6e50f704 — a marked submodule never gets file advice.
      if (!(await submoduleIsAsRecorded(at(p), submoduleRaw, entry.sha))) found.leave.add(p);
      continue;
    }
    let same = false;
    if (st.isSymbolicLink()) {
      same = entry.mode === LINK_MODE && blobId(Buffer.from(linkTarget(at(p))), entry.sha) === entry.sha;
      // `findAtTracked` named it for its mark alone. It goes by content, and never for a path the next step writes.
      if (same && !written.has(p)) found.link.delete(p);
    } else if (st.isFile() && st.size <= MARK_HASH_MAX_BYTES) {
      const body = fs.readFileSync(at(p));
      same = blobId(body, entry.sha) === entry.sha || (autocrlf && blobId(withLf(body), entry.sha) === entry.sha);
    } else if (!st.isFile()) continue; // a folder or the like: named by `findAtTracked`
    if (!same) {
      if (st.isSymbolicLink()) found.link.add(p);
      else (assumed.has(p) ? found.assume : found.skip).add(p);
    }
  }

  // A submodule the write enters: hidden edits and ignored files inside it show in no status.
  for (const change of changes) {
    const entry = index.get(change.path);
    if (change.newMode !== GITLINK_MODE || entry?.mode !== GITLINK_MODE || !change.newSha) continue;
    if (lstat(path.join(at(change.path), ".git")) && await submoduleHoldsUnseenWork(at(change.path), submoduleRaw, change.newSha)) found.leave.add(change.path);
  }

  // Where a file and a folder collide, git moves our side to `<path>~HEAD`, over whatever stands there.
  // @decision 6e50f704 — asked for every path written and every folder above it, not only for the collisions seen.
  if (input.merging) {
    const asked = new Set<string>();
    const standing: PlannedChange[] = [];
    for (const change of changes) {
      const parts = change.path.split("/");
      for (let i = 1; i <= parts.length; i++) {
        const aside = `${parts.slice(0, i).join("/")}~HEAD`;
        if (asked.has(aside) || index.has(aside)) continue;
        asked.add(aside);
        if (asked.size % YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve));
        if (lstat(at(aside))) standing.push({ path: aside, oldMode: "000000", newMode: "100644" });
      }
    }
    if (standing.length > 0) sort(await findInTheWay({ worktreePath, changes: standing, status, ignored, hidden, refuseModified: false, loomOwned: () => false, held }));
  }

  // Something that has to stay is never also moved or unlinked.
  for (const p of found.leave) { found.move.delete(p); found.assume.delete(p); found.skip.delete(p); }
  if (Object.values(found).every((s) => s.size === 0)) return undefined;
  const targets: Record<string, string> = {};
  for (const p of found.link) {
    try { targets[p] = linkTarget(at(p)); } catch { targets[p] = "(its target could not be read)"; }
  }
  const retargeted = input.mayCommit
    ? [...found.link].filter((p) => modes.get(p) === LINK_MODE && !held.marked.has(p) && status.some((e) => !e.untracked && e.path === p && e.status.includes("M")))
    : [];
  return { found: Object.fromEntries(Object.entries(found).map(([k, s]) => [k, [...s].sort()])) as Record<SafeClass, string[]>, targets, retargeted,
    folders: [...found.move].filter((p) => lstat(at(p))?.isDirectory()) };
}

const HEADINGS: Record<SafeClass, string> = {
  link: "REMOVE THE LINK, first, with the command on its line: no `-r` and no `/` at the end, either can delete what it points at (after `->`):",
  move: "MOVE each out of the worktree (move, do not copy), by the move rule above:",
  rmdir: "REMOVE with `rmdir` (empty folders, innermost first):",
  assume: "COPY out, by the copy rule above, then only the command on its line, `update-index --no-assume-unchanged` (a hidden edit):",
  skip: "COPY out, by the copy rule above, then only the command on its line, `update-index --no-skip-worktree` (a hidden edit):",
  leave: "LEAVE exactly as it is (only your manager can decide; a repository here may hold commits that exist nowhere else):",
};

/** The command each class runs on a name, before the name itself. A move has none: see {@link MOVE_HOW}. */
const COMMANDS: Record<Exclude<SafeClass, "leave" | "move">, string> = {
  link: "rm --",
  rmdir: "rmdir --",
  assume: "MSYS_NO_PATHCONV=1 git --literal-pathspecs update-index --no-assume-unchanged --",
  skip: "MSYS_NO_PATHCONV=1 git --literal-pathspecs update-index --no-skip-worktree --",
};

/** A name, with the form to type; only for a name that gets one. */
const copyLine = (name: string): string => `- ${showName(name, true)}: in a command ${codeSpan(bashName(name)!)}`;

/**
 * The files to copy out, then those no command can be given for, named as NOT COPIED.
 *
 * @decision a9af877c — a file that cannot be copied is said to be, to the worker and the manager: never left unsaid.
 */
export function copyList(names: readonly string[]): string {
  const typed = names.filter((n) => bashName(n) !== null);
  const none = names.filter((n) => bashName(n) === null);
  return [
    ...(typed.length > 0 ? [typed.map(copyLine).join("\n")] : []),
    ...(none.length > 0 ? [`NOT COPIED, no command can be given for these (${none.length}); name each in your report:\n` +
      none.map((n) => `- ${showName(n, true)}`).join("\n")] : []),
  ].join("\n");
}

/**
 * The manager's half of {@link copyList}. The names are tracked files with edits, so keeping or removing one does not
 * get the card out: they are saved with everything else, and `then` is the step after that.
 */
export function notCopied(names: readonly string[], then: string): string {
  const none = names.filter((n) => bashName(n) === null);
  if (none.length === 0) return "";
  return ` NOT copied: ${none.map((n) => showName(n, true)).join(", ")}: a checkout or reset loses exactly those.${UNSEEN_NEXT}` +
    ` For a tracked file with edits that does not help: save all changed tracked files first, ${SAVE_ALL_STEP} Then ${then}`;
}

/** What the manager does about a name nobody can type, in words. */
export const UNSEEN_NEXT =
  " For a name that cannot be typed: look at its folder in the file manager, or in Git Bash with `ls -1 | cat -v`, which shows what cannot be seen; " +
  "keep or remove an untracked file, then start the card again.";

/** The manager's way to save more changed tracked files than a list can carry. */
export const SAVE_ALL_STEP =
  "at the root of that worktree, in Git Bash, into a NEW folder: `set -o pipefail; mkdir -- \"$LOOM_PROJECT_WORK_DIR\"/<new folder> && " +
  // No message on an ordinary repository: converted line ends would warn, `cp` without a name would fail, and
  // `cp -n` warns on coreutils 9.4. Nothing is overwritten: `mkdir` without `-p` fails on a folder that exists.
  "git -c core.safecrlf=false diff --name-only -z --no-renames --diff-filter=d --ignore-submodules=all HEAD | xargs -0 -r cp -P --parents -t \"$LOOM_PROJECT_WORK_DIR\"/<new folder>/ --`. " +
  "This does not save untracked files, files with a hidden mark, folders of submodules, or a staged version that differs from the file on disk. " +
  "Any error message means: stop, and check out or reset nothing.";

/** One class: whole names only, and an order when some are not shown (`all` is then false). */
function section(cls: SafeClass, names: readonly string[], targets: Record<string, string> = {}, retargeted: readonly string[] = []): { text: string; all: boolean } {
  const shown: string[] = [];
  let chars = 0;
  for (const name of names) {
    // Only names that get a command reach a class: see `decide`.
    const line = cls === "move" ? copyLine(name) : `- ${showName(name, true)}` + (cls === "link" ? ` -> ${showName(targets[name] ?? "", true)}` : "") +
      (cls === "link" && retargeted.includes(name) ? " (a tracked link that changed: if you changed it on purpose, do NOT remove it; it is visible work, so commit that one path by name instead)" : "") +
      (cls === "leave" ? "" : `: run ${codeSpan(`${COMMANDS[cls]} ${bashName(name)}`)}`);
    if (shown.length > 0 && (shown.length >= CLASS_MAX_NAMES || chars + line.length > CLASS_MAX_CHARS)) break;
    shown.push(line);
    chars += line.length;
  }
  const more = names.length - shown.length;
  const text = `${HEADINGS[cls]}\n${shown.join("\n")}` +
    (more > 0 ? `\nMORE ARE NOT SHOWN here (${more}): do only the ones shown, then report blocked; the next start shows the next ones.` : "");
  return { text, all: more === 0 };
}

const ORDER: readonly SafeClass[] = ["link", "move", "rmdir", "assume", "skip", "leave"];
const NEVER = "Do not merge, reset, restore, abort or finish anything";

/** What a name was found as, said where the manager decides about it. */
const KINDS: Record<SafeClass, string> = {
  link: "a link", move: "a draft", rmdir: "an empty folder", assume: "a hidden edit, NOT copied", skip: "a hidden edit, NOT copied", leave: "to be left",
};

/**
 * The names that get no command leave their class: the manager decides about them, counted apart, so they never use up
 * a class's places.
 *
 * @decision a9af877c — while such a name stays, no folder above it is listed for `rmdir` or a move.
 */
function decide(u: Unprotected): { found: Record<SafeClass, string[]>; lines: string[] } {
  const none = ORDER.flatMap((c) => u.found[c].filter((n) => bashName(n) === null).map((name) => ({ name, cls: c })));
  const found = Object.fromEntries(ORDER.map((c) => [c, u.found[c].filter((n) => bashName(n) !== null)])) as Record<SafeClass, string[]>;
  const above: { name: string; cls: SafeClass }[] = [];
  for (const cls of ["move", "rmdir"] as const) {
    found[cls] = found[cls].filter((folder) => {
      const holds = none.some((n) => n.name.startsWith(`${folder.replace(/\/$/, "")}/`));
      if (holds) above.push({ name: folder, cls });
      return !holds;
    });
  }
  const line = (name: string, cls: SafeClass, reason: string) =>
    `${showName(name, true)} (${KINDS[cls]}${cls === "link" ? ` -> ${showName(u.targets?.[name] ?? "", true)}` : ""}; ${reason})`;
  return {
    found,
    lines: [
      ...none.map((n) => line(n.name, n.cls, holdsUnseen(n.name) ? "holds a character that cannot be seen" : "reads as a Loom message")),
      ...above.map((n) => line(n.name, n.cls, "holds a name that gets no command")),
    ],
  };
}

/**
 * HEAD is away from the worker's branch (detached, or on another branch), with no operation open: one step per look.
 * The next start looks at the merge from the branch.
 *
 * @decision 6e50f704 — never name the checkout and a merge in one text, and name no command at all while HEAD
 * holds a commit no branch holds.
 */
export interface AwayFromBranch {
  branch: string;
  /** Commits only HEAD holds (at most one more than is shown): a checkout would leave them behind. */
  unheld: readonly string[];
  /** HEAD's own sha, for the branch that has to hold {@link unheld}. */
  head?: string;
  /** How many commits only HEAD holds, all of them. */
  unheldCount?: number;
  /** The other local branch HEAD is on, and how many commits it has that neither the card's branch nor main holds. */
  on?: { name: string; own: number };
  /** Uncommitted changes at paths the checkout writes: git would refuse it, every time. */
  changed: readonly string[];
  /** The look from HEAD to the branch, when it found something or could not be made. */
  look?: Unprotected;
  /** Uncommitted changes the next start discards: it resets a branch with no commit of its own. */
  atRisk?: readonly string[];
  /** A detached HEAD's commits that neither the card's branch nor main holds, and the local branches that do. */
  heldElsewhere?: { count: number; branches: readonly string[] };
}

export function awayFromBranchTexts(away: AwayFromBranch, worktreePath: string): { forWorker: string; forManager: string } {
  const texts = awayTextsOnly(away, worktreePath);
  const held = away.heldElsewhere;
  if (!held) return texts;
  const more = held.branches.length - CLASS_MAX_NAMES;
  const names = held.branches.slice(0, CLASS_MAX_NAMES).map((n) => `\`${showName(n)}\``).join(", ") + (more > 0 ? ` and ${more} more` : "");
  const fact = `HEAD is at ${held.count} commit(s) that neither \`${away.branch}\` nor main holds; they are held by ${names} and stay there`;
  return {
    forWorker: `${texts.forWorker}\n\n${fact}. Do not bring them over; name those branches in your report.`,
    forManager: `${texts.forManager}\n\n${fact}. Bring them onto \`${away.branch}\` if the card needs them: once HEAD is back on it, no later start names them.`,
  };
}

function awayTextsOnly(away: AwayFromBranch, worktreePath: string): { forWorker: string; forManager: string } {
  const { branch, unheld, unheldCount = unheld.length, head, on,changed, look, atRisk = [] } = away;
  const other = on ? `\`${showName(on.name)}\`` : "";
  const onOther = on ? ` (it is on ${other})` : "";
  const where = `HEAD in this worktree is not on your branch \`${branch}\`${onOther}, so Loom did not merge or reset anything here`;
  const heads = `heads up: HEAD in the reused worktree ${worktreePath} is not on \`${branch}\`${onOther}, so Loom did not merge or reset it.`;
  const again = "`worker_stop` it and `worker_spawn` the same card again";
  if (unheld.length > 0) {
    const shown = unheld.slice(0, CLASS_MAX_NAMES);
    const shas = shown.join(" ") + (unheldCount > shown.length ? ` and ${unheldCount - shown.length} more` : "");
    return {
      forWorker: `**${where}.** HEAD holds ${unheldCount} commit(s) no branch holds, which checking anything out would leave behind: ${shas}. ` +
        `Change nothing and call worker_report with status blocked. ${NEVER}. Your manager settles it by hand.`,
      forManager: `${heads} HEAD (${head}) holds ${unheldCount} commit(s) no branch holds (${shas}). Give them a branch first, in that worktree ` +
        `(\`git branch <new name> ${head}\`), then ${again}: a new start says the same until you do.`,
    };
  }
  if (on && on.own > 0) {
    const holds = `${other} holds ${on.own} commit(s) that neither \`${branch}\` nor main holds`;
    return {
      forWorker: `**${where}.** ${holds}. Change nothing, check nothing out, and call worker_report with status blocked, naming that branch. ${NEVER}. Your manager decides about those commits.`,
      forManager: `${heads} ${holds}. Decide about them: they stay on ${other} whatever you do next, so bring them onto \`${branch}\` first if the card needs them. ` +
        `To go on, run \`git checkout --detach\` in that worktree (it writes no file), then ${again}: a new start says the same until you do.`,
    };
  }
  if (look) {
    return {
      forWorker: `**${where}. Do not check anything out and do not commit.** ${safeStepsText(look)}`,
      forManager: `${heads} ${managerStepsText(look, worktreePath)}`,
    };
  }
  // A file with no command cannot be copied first, so then no checkout is named either.
  const typedBranch = bashName(branch);
  // A checkout or reset made by hand is not covered by Loom's copy, so then everything at risk is named.
  const byHand = changed.length > 0 || typedBranch === null;
  const risk = [...new Set([...changed, ...atRisk])].sort();
  const names = risk.filter((n) => bashName(n) !== null).map((n) => showName(n, true)).join(", ");
  if (byHand && risk.length > MAX_COPIED) {
    const checkout = typedBranch === null ? "" : ` (\`git -c submodule.recurse=false checkout ${typedBranch} --\`)`;
    return {
      forWorker: `**${where}. Do not check anything out and do not commit.** There are uncommitted changes in ${risk.length} files, too many to copy by name. ` +
        `Copy nothing by guess, leave everything as it is and call worker_report with status blocked, saying that. ${NEVER}. Your manager settles it by hand.`,
      forManager: `${heads} It has uncommitted changes in ${risk.length} tracked files, too many to list, and a checkout or reset would discard them. ` +
        `The worker is told to leave everything and report blocked. Save ALL changed tracked files first: (1) ${SAVE_ALL_STEP} ` +
        `(2) Check the branch out${checkout}; if git refuses because of an edited file, settle that file first, its copy exists. (3) Then ${again}.`,
    };
  }
  if (byHand) {
    const settle = risk;
    return {
      forWorker: `**${where}. Do not check anything out and do not commit.** Checking your branch out would write the files listed below, or the next start would discard them; they hold uncommitted changes. ` +
        `Copy each file listed with a form to type into a new folder under \`$LOOM_PROJECT_WORK_DIR\`; a deleted file has nothing to copy. ${COPY_HOW} ${SHELL_NAME_FACT} ` +
        `Then call worker_report with status blocked, saying what you copied and where, and what you did not. ${NEVER}. Your manager settles it by hand.\n\nThe files:\n${copyList(settle)}`,
      forManager: `${heads} It has uncommitted changes in ${settle.length} file(s) that checking the branch out would write or the next start would discard${names ? ` (${names})` : ""}. ` +
        "The worker is told to copy them out and report blocked with the folder. Your step: settle it by hand (a new start says the same until you do); " +
        `a checkout or reset discards the originals, so put that folder into the next kickoff.` +
        notCopied(settle, `check the branch out (${typedBranch === null ? "by its name" : `\`git -c submodule.recurse=false checkout ${typedBranch} --\``}); if git refuses because of an edited file, settle that file first, its copy exists. Then ${again}.`),
    };
  }
  // Uncommitted changes need no copy here: the next step that discards them is Loom's own reset, which saves them.
  const clean = on ? ` ${other} holds no commit that neither your branch nor main holds.` : "";
  return {
    forWorker: `**${where}.**${clean} Do ONLY this: run exactly, in Git Bash, not in PowerShell, \`git -c submodule.recurse=false checkout ${typedBranch} --\`. If git refuses, change nothing else. ` +
      `Either way, then call worker_report with status blocked, saying whether it worked (with git's message if not); Loom looks again at the next start. ${NEVER}.`,
    forManager: `${heads}${on ? ` ${other} holds no commit that neither \`${branch}\` nor main holds.` : ""} The worker is told only to check the branch out and report blocked. Your step once it reports: ${again} ` +
      "(that start looks at the merge). If the checkout failed (the branch may be checked out in another worktree), settle that first." +
      (atRisk.length > 0 ? ` It has uncommitted changes in ${atRisk.length} file(s); if that start resets the worktree, Loom saves them first and names the folder.` : ""),
  };
}

/** What the worker is told, instead of every other remedy. */
export function safeStepsText(u: Unprotected): string {
  if (u.unread !== undefined) {
    return `Loom could not look at what is here (${showName(u.unread.slice(0, 500))}), so it cannot tell what is safe. ` +
      `${NEVER}, and change no file. Call worker_report with status blocked; Loom looks again at the next start.`;
  }
  const { found, lines } = decide(u);
  const links = found.link.length > 0 ? section("link", found.link, u.targets, u.retargeted) : undefined;
  // @decision a9af877c — while a link is not shown, no folder is listed to move: the link may be inside it.
  const held = links && !links.all ? found.move.filter((p) => u.folders?.includes(p)) : [];
  found.move = found.move.filter((p) => !held.includes(p));
  const sections = [
    ...(links ? [links.text + (held.length > 0 ? "\nFolders to move are listed once every link has been shown." : "")] : []),
    ...ORDER.filter((c) => c !== "link" && found[c].length > 0).map((c) => section(c, found[c]).text),
  ];
  if (lines.length > 0) {
    const more = lines.length - CLASS_MAX_NAMES;
    sections.push(`LEAVE, for your manager: no command can be given for these names (${lines.length}). Change nothing about them, and name each in your report:\n` +
      lines.slice(0, CLASS_MAX_NAMES).map((l) => `- ${l}`).join("\n") + (more > 0 ? `\nMORE ARE NOT SHOWN (AND ${more} MORE).` : ""));
  }
  return "This worktree holds content that no commit holds and that a merge, reset or restore by hand could destroy. " +
    "Do ONLY the steps below, for the names listed. Each name is shown as a JSON string: that is not what to type, so never put it in double quotes in a command. " +
    "Run the command on its line, in Git Bash, not in PowerShell.\n\n" +
    (found.move.length > 0 ? `${MOVE_HOW}\n\n` : "") + (found.assume.length + found.skip.length > 0 ? `${COPY_HOW}\n\n` : "") +
    `${sections.join("\n\n")}\n\n` +
    `Then call worker_report with status blocked, saying what you moved or copied and where. ${NEVER}; Loom looks again at the next start.`;
}

/** What the manager is told about the same look: what THEY have to do. */
export function managerStepsText(u: Unprotected, worktreePath: string): string {
  if (u.unread !== undefined) {
    return `heads up: Loom could not look at the reused worktree ${worktreePath}: ${showName(u.unread.slice(0, 500))}. ` +
      "The worker is told to change nothing and report blocked. Starting it again gives the same until you have settled exactly that, in that worktree. " +
      (u.noCommands ? "Abort nothing there while HEAD cannot be read." : `Before any abort there, copy every changed tracked file out. ${COPY_HOW}`);
  }
  const { found, lines } = decide(u);
  const named = (c: SafeClass, n: string) => showName(n, true) + (c === "link" ? ` -> ${showName(u.targets?.[n] ?? "", true)}` : "");
  const listed = ORDER.filter((c) => found[c].length > 0)
    .map((c) => `${c === "leave" ? "to be decided by you" : c}: ${found[c].slice(0, CLASS_MAX_NAMES).map((n) => named(c, n)).join(", ")}${found[c].length > CLASS_MAX_NAMES ? " and more" : ""}`);
  const names = (listed.length > 0 ? ` Found: ${listed.join("; ")}.` : "") +
    (lines.length > 0 ? ` To be decided by you, no command can be given (${lines.length}): ${lines.slice(0, CLASS_MAX_NAMES).join(", ")}${lines.length > CLASS_MAX_NAMES ? " and more" : ""}.` : "") +
    " These are JSON strings: not what to type into a shell." +
    (lines.length > 0 ? UNSEEN_NEXT : "") +
    (lines.length > CLASS_MAX_NAMES || found.leave.length > CLASS_MAX_NAMES ? " Do not reset while more are not shown; a new start shows the next ones." : "");
  const copies = found.assume.length + found.skip.length > 0;
  return "heads up: this reused worktree holds content git would not protect" +
    ", so the worker is told only to move things out of the way and then report blocked, not to merge." + names +
    " Your step, once it reports: `worker_stop` it and `worker_spawn` the same card again (that start looks again; `worker_recycle` does not)." +
    " The worker is told to say where it put what it moved or copied: put that folder into the next kickoff." +
    (copies ? " A later start that resets a branch with no commit of its own saves what it discards first and names the folder." : "") +
    " Anything listed as to be decided by you stays until you decide what happens to it.";
}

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
  /** Set when the look itself could not be made. */
  unread?: string;
}

/**
 * A worktree name as one line that names exactly it: quoted when it holds anything a plain line would not show.
 * `"…"` is a JSON string.
 */
export function showName(name: string, always = false): string {
  // eslint-disable-next-line no-control-regex
  const odd = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069"\\`]|^\s|\s$/.test(name);
  if (!odd && !always) return neutraliseOneLineText(name);
  // eslint-disable-next-line no-control-regex
  const json = JSON.stringify(name).replace(/[\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return neutraliseOneLineText(json);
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
    if (st.isSymbolicLink()) same = entry.mode === LINK_MODE && blobId(Buffer.from(linkTarget(at(p))), entry.sha) === entry.sha;
    else if (st.isFile() && st.size <= MARK_HASH_MAX_BYTES) {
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
  return { found: Object.fromEntries(Object.entries(found).map(([k, s]) => [k, [...s].sort()])) as Record<SafeClass, string[]>, targets };
}

const HEADINGS: Record<SafeClass, string> = {
  link: "REMOVE THE LINK, first, with `rm -- \"<name>\"` in Git Bash or pwsh 7 (Windows PowerShell 5.1 asks first, and removes nothing without a prompt): no `-r` and no `/` at the end, either can delete what it points at (after `->`):",
  move: "MOVE out of the worktree (move, do not copy):",
  rmdir: "REMOVE with `rmdir` (empty folders, innermost first):",
  assume: "COPY out, then only `git --literal-pathspecs update-index --no-assume-unchanged -- <name>` (a hidden edit):",
  skip: "COPY out, then only `git --literal-pathspecs update-index --no-skip-worktree -- <name>` (a hidden edit):",
  leave: "LEAVE exactly as it is (only your manager can decide; a repository here may hold commits that exist nowhere else):",
};

/** One class: whole names only, and an order when some are not shown. */
function section(cls: SafeClass, names: readonly string[], targets: Record<string, string> = {}): string {
  const shown: string[] = [];
  let chars = 0;
  for (const name of names) {
    const line = `- ${showName(name, true)}` + (cls === "link" ? ` -> ${showName(targets[name] ?? "", true)}` : "");
    if (shown.length > 0 && (shown.length >= CLASS_MAX_NAMES || chars + line.length > CLASS_MAX_CHARS)) break;
    shown.push(line);
    chars += line.length;
  }
  const more = names.length - shown.length;
  return `${HEADINGS[cls]}\n${shown.join("\n")}` +
    (more > 0 ? `\nMORE ARE NOT SHOWN here (${more}): do only the ones shown, then report blocked; the next start shows the next ones.` : "");
}

const ORDER: readonly SafeClass[] = ["link", "move", "rmdir", "assume", "skip", "leave"];
const NEVER = "Do not merge, reset, restore, abort or finish anything";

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
}

export function awayFromBranchTexts(away: AwayFromBranch, worktreePath: string): { forWorker: string; forManager: string } {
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
      forManager: `${heads} HEAD (${head}) holds ${unheldCount} commit(s) no branch holds (${shas}).Give them a branch first, in that worktree ` +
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
  if (changed.length > 0) {
    const names = changed.slice(0, CLASS_MAX_NAMES).map((n) => showName(n, true));
    const more = changed.length - names.length;
    return {
      forWorker: `**${where}. Do not check anything out and do not commit.** Checking your branch out would write these files, which hold uncommitted changes:\n` +
        names.map((n) => `- ${n}`).join("\n") + (more > 0 ? `\nMORE ARE NOT SHOWN (${more}); \`git status\` lists them.` : "") +
        `\nCopy each of them into a new folder under \`$LOOM_PROJECT_WORK_DIR\` (keeping the relative path, overwriting nothing; a deleted file has nothing to copy), ` +
        `then call worker_report with status blocked, saying what you copied and where. ${NEVER}. Your manager settles it by hand.`,
      forManager: `${heads} It has uncommitted changes where checking the branch out would write (${names.join(", ")}${more > 0 ? " and more" : ""}). ` +
        "The worker is told to copy them out and report blocked with the folder. Your step: settle it by hand (a new start says the same until you do); " +
        "a checkout or reset discards the originals, so put that folder into the next kickoff.",
    };
  }
  const copy = atRisk.length === 0 ? "" :
    "First copy each of these files into a new folder under `$LOOM_PROJECT_WORK_DIR` (keeping the relative path, overwriting nothing; a deleted file has nothing to copy): your branch has no commit of its own, so the next start resets it and discards uncommitted changes.\n" +
    atRisk.slice(0, CLASS_MAX_NAMES).map((n) => `- ${showName(n, true)}`).join("\n") +
    (atRisk.length > CLASS_MAX_NAMES ? `\nMORE ARE NOT SHOWN (${atRisk.length - CLASS_MAX_NAMES}); \`git status\` lists them: copy every one.` : "") + "\nThen ";
  const clean = on ? ` ${other} holds no commit that neither your branch nor main holds.` : "";
  return {
    forWorker: `**${where}.**${clean} Do ONLY this: ${copy}run exactly \`git -c submodule.recurse=false checkout ${branch} --\`. If git refuses, change nothing else. ` +
      `Either way, then call worker_report with status blocked, saying whether it worked (with git's message if not)${copy ? ", and what you copied and where" : ""}; Loom looks again at the next start. ${NEVER}.`,
    forManager: `${heads}${on ? ` ${other} holds no commit that neither \`${branch}\` nor main holds.` : ""} The worker is told only to ${copy ? "copy its uncommitted files out, " : ""}check the branch out and report blocked. Your step once it reports: ${again} ` +
      "(that start looks at the merge). If the checkout failed (the branch may be checked out in another worktree), settle that first." +
      (copy ? " That start discards the originals of what was copied (the branch has no commit of its own): put the folder the worker names into the next kickoff." : ""),
  };
}

/** What the worker is told, instead of every other remedy. */
export function safeStepsText(u: Unprotected): string {
  if (u.unread !== undefined) {
    return `Loom could not look at what is here (${showName(u.unread.slice(0, 500))}), so it cannot tell what is safe. ` +
      `${NEVER}, and change no file. Call worker_report with status blocked; Loom looks again at the next start.`;
  }
  return "This worktree holds content that no commit holds and that a merge, reset or restore by hand could destroy. " +
    "Do ONLY the steps below, for the names listed (each in quotes, as a JSON string). Put what you move or copy in a new folder under " +
    "`$LOOM_PROJECT_WORK_DIR`, keeping each relative path, and never overwrite a file there.\n\n" +
    `${ORDER.filter((c) => u.found[c].length > 0).map((c) => section(c, u.found[c], u.targets)).join("\n\n")}\n\n` +
    `Then call worker_report with status blocked, saying what you moved or copied and where. ${NEVER}; Loom looks again at the next start.`;
}

/** What the manager is told about the same look: what THEY have to do. */
export function managerStepsText(u: Unprotected, worktreePath: string): string {
  if (u.unread !== undefined) {
    return `heads up: Loom could not look at the reused worktree ${worktreePath}: ${showName(u.unread.slice(0, 500))}. ` +
      "The worker is told to change nothing and report blocked. Starting it again gives the same until you have settled exactly that, in that worktree. " +
      "Before any abort there, copy every changed tracked file out.";
  }
  const named = (c: SafeClass, n: string) => showName(n, true) + (c === "link" ? ` -> ${showName(u.targets?.[n] ?? "", true)}` : "");
  const names = ` Found: ${ORDER.filter((c) => u.found[c].length > 0)
    .map((c) => `${c === "leave" ? "to be decided by you" : c}: ${u.found[c].slice(0, CLASS_MAX_NAMES).map((n) => named(c, n)).join(", ")}${u.found[c].length > CLASS_MAX_NAMES ? " and more" : ""}`)
    .join("; ")}.`;
  const copies = u.found.assume.length + u.found.skip.length > 0;
  return "heads up: this reused worktree holds content git would not protect" +
    ", so the worker is told only to move things out of the way and then report blocked, not to merge." + names +
    " Your step, once it reports: `worker_stop` it and `worker_spawn` the same card again (that start looks again; `worker_recycle` does not)." +
    " The worker is told to say where it put what it moved or copied: put that folder into the next kickoff." +
    (copies ? " A later start can discard the originals of what was copied (a branch with no commit of its own is reset)." : "") +
    " Anything listed as to be decided by you stays until you decide what happens to it.";
}

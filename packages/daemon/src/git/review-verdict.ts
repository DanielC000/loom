/**
 * The one judgement of a folder that may have been cut sparse: verdict, second folder, way out, earlier write and every
 * text, all pure functions of ONE picture of the disk (`takePicture`). Nothing here reads anything.
 *
 * @decision f6e67afa — one judgement reads the disk once. Never ask the disk a second time from here: a read that fails
 * once and succeeds the next time gives two answers, and mixing them loses a warning or prints a recipe.
 */
import path from "node:path";

export type Answer = "yes" | "no" | "unknown";
/** An entry's back-pointer: the `.git` file it names; read well and says nothing; or the read failed. */
export type Back = { read: "ok"; target: string } | { read: "silent" } | { read: "failed" };
/** Does the back-pointer name this folder? `uncompared`: it reads well and this folder's parent did not resolve. */
export type Names = "yes" | "no" | "silent" | "failed" | "uncompared";
export interface Entry { path: string; marked: Answer; back: Back; names: Names }
/** Where the folder's `.git` file leads. `no`: it was read, and leads to no entry of this repository. */
export type Led = { kind: "entry"; gitDir: string } | { kind: "no"; why: string; missing?: string } | { kind: "unknown"; why: string };
export type Began = "yes" | "no" | { unread: string };

export interface Picture {
  root: string;
  worktreePath: string;
  /** Why git's entries could not be listed. */
  unlisted?: string;
  /** Marked and unlookable entries; the one `.git` leads to; every other one only where the folder is not plainly ordinary. */
  entries: Entry[];
  dotGit: "none" | "directory" | "file" | "unknown";
  /** null: `.git` was not looked at, or is no file. */
  led: Led | null;
  /** Is the other folder gone that the entry `.git` leads to names? "no" where it names none. */
  gone: Answer;
  /** What the markers asked (`askedMarkers`) say. */
  began: Map<string, Began>;
  /** The notice only: has the entry `.git` leads to a sparse-checkout file? */
  sparseFile?: Answer;
  /** Why that could not be told. */
  sparseFileWhy?: string;
}

/** Two paths of direct children of one `worktrees` folder: is it the same entry? */
export const sameEntry = (a: string, b: string): boolean => {
  const fold = (p: string): string => (process.platform === "win32" ? path.basename(p).toLowerCase() : path.basename(p));
  return fold(a) === fold(b);
};

/** A marker nobody could look for counts unless the entry names another folder. */
const unlookable = (e: Entry): boolean => e.marked === "unknown" && e.names !== "no";
export function ledEntry(p: Picture): Entry | undefined {
  const { led } = p;
  return led?.kind === "entry" ? p.entries.find((e) => sameEntry(e.path, led.gitDir)) : undefined;
}
/**
 * Entries that can make a folder one Loom cut. Without any, nothing of the folder matters. A marker that could not be
 * looked for counts whatever its entry names where `.git` leads there, or where that is not known (yet).
 */
export function counted(p: Picture): Entry[] {
  const led = ledEntry(p);
  const anywhere = (p.led === null && p.dotGit === "file") || p.led?.kind === "unknown";
  return p.entries.filter((e) => e.marked === "yes" || unlookable(e) || (e.marked === "unknown" && (anywhere || e === led)));
}

/**
 * `.git` leads to an entry that names the folder, that entry is not marked, and no marked or unlookable one names the
 * folder or could not be compared with it. `takePicture` reads no further entries then, and `classify` answers "none".
 */
export function plainlyOrdinary(p: Picture): boolean {
  const led = ledEntry(p);
  return led?.names === "yes" && led.marked === "no" && !counted(p).some((e) => e.names === "yes" || e.names === "uncompared");
}

export type Verdict =
  | { kind: "cut"; gitDir: string }
  /** `again`: something could not be told, so another try may answer. */
  | { kind: "refused"; state: string; again: boolean }
  | { kind: "none" };

const refused = (state: string, again = false): Verdict => ({ kind: "refused", state, again });

/**
 * Restore the folder, refuse it, or leave it alone.
 * @decision f6e67afa — a folder is its own entry's only when `.git` leads there AND the entry names the folder.
 * @decision f6e67afa — "uncompared" is a failed read of THIS folder's parent, not a stranger's fault: such an entry may
 * name this folder, so a marked one refuses, and no restore runs beside one.
 */
export function classify(p: Picture): Verdict {
  if (p.unlisted !== undefined) return refused(`Loom could not list git's entries, so it cannot tell whether this folder was cut sparse (${p.unlisted})`, true);
  if (counted(p).length === 0) return { kind: "none" };
  if (p.led?.kind === "unknown") return refused(p.led.why, true);
  const led = ledEntry(p);
  const own = led?.names === "yes";
  // A stranger's entry nobody can look at counts only where the folder has none of its own.
  const blind = p.entries.find((e) => unlookable(e) && (!own || e.names === "yes" || e.names === "uncompared")) ?? (led?.marked === "unknown" ? led : undefined);
  if (blind) return refused(`Loom could not look into git's entry ${blind.path}, so it cannot tell whether this folder was cut sparse (a person can give Loom access to it)`, true);
  const marked = led?.marked === "yes";
  const naming = p.entries.filter((e) => e.names === "yes");
  const apart = p.entries.find((e) => e.marked === "yes" && e.names === "uncompared");
  if (marked && own) {
    if (!naming.every((e) => sameEntry(e.path, led.path))) return refused("another of git's entries names this folder too");
    // A stranger's silent entry does not stop a folder's own restore: nothing is pruned by it.
    const unsure = p.entries.find((e) => e.names === "uncompared");
    if (unsure) return refused(`git's entry ${unsure.path} could not be compared with this folder's path`, true);
    return { kind: "cut", gitDir: (p.led as { gitDir: string }).gitDir };
  }
  const state = stateOf(p, led);
  const doubt = led?.names === "failed" || led?.names === "uncompared";
  if (marked || naming.some((e) => e.marked === "yes")) return refused(state, doubt || apart !== undefined);
  // A marked entry that cannot say which folder is its own may be this one's. A `.git` directory lets a silent one
  // through, never one that could not be told.
  if (!own) {
    const unsure = p.entries.find((e) => e.marked === "yes" && (e.names === "failed" || (e.names === "silent" && p.dotGit !== "directory")));
    if (unsure) return refused(`${state}, and the back-pointer of git's entry ${unsure.path}, which carries Loom's marker, cannot be read`, doubt || unsure.names === "failed");
  }
  if (apart) {
    // With an entry of its own the folder's state says nothing more than the entry that could not be compared.
    return refused(`${own ? "" : `${state}, and `}git's entry ${apart.path}, which carries Loom's marker, could not be compared with this folder's path`, true);
  }
  return { kind: "none" };
}

function stateOf(p: Picture, led: Entry | undefined): string {
  if (p.dotGit === "directory") return "its .git is a folder";
  if (p.led === null) return "its .git is gone";
  if (p.led.kind !== "entry") return p.led.why;
  const names = `its .git file names git's entry ${path.resolve(p.led.gitDir)}`;
  if (!led || led.names === "silent" || led.names === "failed") return `${names}, whose back-pointer cannot be read`;
  if (led.names === "uncompared") return `${names}, whose back-pointer could not be compared with this folder's path`;
  if (led.names === "no" && led.back.read === "ok") return `${names}, whose back-pointer names ${led.back.target}`;
  return "another of git's entries, which Loom marked, names this folder too";
}

/** A folder, or two git entries, mixed up with this one. `at`: the other folder, when a back-pointer names one.
 *  `silent`: the entries that cannot say whose they are. `uncompared`: those that could not be compared. */
export interface SecondFolder { at: string | null; entries: string[]; silent: string[]; uncompared: string[] }

/**
 * Is a second folder involved: the entry `.git` leads to names another folder; an entry other than it names this one
 * (with no such entry, two or more do); a marked or unlookable entry cannot say whose it is, the one `.git` leads to
 * included; an unmarked entry's back-pointer could not be read at all; or any entry, marked or not, could not be
 * compared.
 * @decision f6e67afa — with a second folder involved, no step is printed. No silent entry is taken for this folder's
 * own, whatever its name: each way of guessing gave a living folder's entry away.
 */
export function secondFolder(p: Picture): SecondFolder | null {
  const gitDir = p.led?.kind === "entry" ? p.led.gitDir : null;
  const led = ledEntry(p);
  const naming = p.entries.filter((e) => e.names === "yes").map((e) => e.path);
  const extra = gitDir === null ? (naming.length > 1 ? naming : []) : naming.filter((e) => !sameEntry(e, gitDir));
  const at = led?.names === "no" && led.back.read === "ok" && p.gone === "no" ? led.back.target : null;
  const counting = counted(p);
  const silent = p.entries.filter((e) => e.names === "failed" || (e.names === "silent" && counting.includes(e))).map((e) => e.path);
  const uncompared = p.entries.filter((e) => e.names === "uncompared").map((e) => e.path);
  if (at === null && extra.length === 0 && silent.length === 0 && uncompared.length === 0) return null;
  // The silent and the uncompared ones are named apart.
  const named = [...silent, ...uncompared];
  const among = (entry: string): boolean => named.some((e) => sameEntry(e, entry));
  const also = gitDir === null || among(gitDir) ? [] : [path.resolve(gitDir)];
  return { at, entries: [...new Set([...extra.filter((e) => !among(e)), ...also])], silent, uncompared };
}

/**
 * Did a run write here? "may": only the marker of an entry that may or may not be this folder's says so, or a marker
 * seen there could not be read. "unknown": the entries could not be listed, or a marker was never seen and could not
 * be read; the manager's text claims nothing then. Only "no" means every one that counts was read and says so.
 */
export type Wrote = "yes" | "may" | "unknown" | "no";
/** `unread`: why the marker of this folder's OWN entry could not be read. */
export interface Earlier { wrote: Wrote; unread?: string }

/**
 * The markers a judgement opens. An ordinary folder: none. A cut: its own. A refusal: every one that counts and is,
 * or may be, this folder's, and always the one of the entry `.git` leads to.
 */
export function askedMarkers(p: Picture): string[] {
  const verdict = classify(p);
  if (verdict.kind === "none") return [];
  const led = ledEntry(p);
  if (verdict.kind === "cut") return led ? [led.path] : [];
  const anyIsPerhapsOwn = p.led?.kind === "unknown";
  const counting = counted(p);
  return p.entries.filter((e) => (e === led ? e.marked !== "no" : counting.includes(e) && (anyIsPerhapsOwn || e.names !== "no"))).map((e) => e.path);
}

/** The one answer to what the markers say of an EARLIER run. */
export function earlierWrite(p: Picture): Earlier {
  let yes = false, may = false, unknown = p.unlisted !== undefined;
  let unread: string | undefined;
  for (const [entry, began] of p.began) {
    const e = p.entries.find((x) => x.path === entry);
    const own = e?.marked === "yes" && e.names === "yes";
    if (began === "yes") { if (own) yes = true; else may = true; }
    else if (began !== "no") {
      unknown = true;
      // @decision f6e67afa — a marker SEEN there may say a restore began; one nobody ever saw claims nothing.
      if (e?.marked === "yes") may = true;
      if (own) unread = began.unread;
    }
  }
  return { wrote: yes ? "yes" : may ? "may" : unknown ? "unknown" : "no", ...(unread ? { unread } : {}) };
}

export const BEGUN = "Loom had begun to put files back here, so files may be cut off.";
export const MAY_HAVE_BEGUN = "Loom may have begun to put files back here, so files may be cut off.";
export const AGAIN = "Try again once. If it stays: ";
/** A list of git's entries stays readable: five by name, then how many more. */
const listed = (paths: string[]): string => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""}`;

/**
 * The way out where ONE folder's `.git` and git folder do not belong together. It touches none of git's files: a
 * `git worktree repair` writes a `.git` with a new file id, and every later git call is then refused (record 65d35189).
 * @decision f6e67afa — print no step that deletes, repairs or prunes git's own files (one exception: a stale
 * `index.lock`, in the restore).
 */
function wayOut(p: Picture, state: string, wrote: Wrote): string {
  // The git folders that may hold what this folder was doing: those that name it, and the one its `.git` leads to.
  const gitDir = p.led?.kind === "entry" ? p.led.gitDir : null;
  const entries = [...new Set([...p.entries.filter((e) => e.names === "yes").map((e) => e.path), ...(gitDir ? [path.resolve(gitDir)] : [])])];
  const heads = listed(entries.map((e) => path.join(e, "HEAD")));
  const head = entries.length === 0 ? `the HEAD of this folder's git folder under ${p.root}` : entries.length === 1 ? heads : `any of ${heads}`;
  return `Stop its worker, rename this folder aside, start again (plain worker on its card; new review if it had no card). ` +
    `The folder is ${p.worktreePath}: ${state}. If ${head} holds a commit id and not a branch, keep that commit first: ` +
    "`git branch <a new name> <id>` in the main checkout. " +
    "Its files stay in the renamed folder; what only git's own folder for it holds (staged changes, a detached HEAD, a half-done merge) is dropped by that spawn." +
    (wrote === "yes" ? ` ${BEGUN}` : wrote === "may" ? ` ${MAY_HAVE_BEGUN}` : "");
}

/**
 * What is said with a second folder involved, or an identity refusal: what is known and what NOT to do. No recipe:
 * each one opened a new way to lose something. `wrote`: git was told to write here, in this run or an earlier one.
 */
function mixedUp(worktreePath: string, second: SecondFolder, state: string, wrote: Wrote): string {
  const known = { yes: `${BEGUN} `, may: `${MAY_HAVE_BEGUN} `, unknown: "", no: "Loom changed nothing. " }[wrote];
  const silent = second.silent.length > 0 ? ` Loom cannot tell whose these git entries are: ${listed(second.silent)}.` : "";
  const uncompared = second.uncompared.length > 0 ? ` Loom could not compare these git entries with this folder's path: ${listed(second.uncompared)}.` : "";
  const entries = second.entries.length > 0 ? ` Git's entries, for information: ${listed(second.entries)}.` : "";
  return `This folder's git data ${second.at ? `is mixed up with that of ${second.at}` : "is, or may be, mixed up with another folder's"}. ` +
    `${second.at ? "Stop the workers of both" : "Stop this folder's worker, and that of any folder it was mixed up with"}, ` +
    "change nothing, and start no worker in this repository until a person (the Platform Lead or the owner) has looked: " +
    "a new worktree makes git drop entries. Nothing stops a spawn, so a person has to tell the managers. " +
    `${known}This folder: ${worktreePath} (${state}).${silent}${uncompared}${entries}`;
}

/** Something a way out would rest on could not be told. */
const couldNotTell = (p: Picture): boolean =>
  p.unlisted !== undefined || p.dotGit === "unknown" || p.led?.kind === "unknown" || p.gone === "unknown" ||
  p.entries.some((e) => e.names === "failed" || unlookable(e) || (e === ledEntry(p) && e.marked === "unknown")) ||
  [...p.began.values()].some((began) => typeof began !== "string");

/**
 * The way out for one folder, or no recipe where a second one is involved or something could not be told.
 * @decision f6e67afa — a recipe needs every field it rests on to be a yes or a no.
 */
export function advise(p: Picture, state: string, wrote: Wrote, again = false): { mixed: boolean; text: string } {
  const second = secondFolder(p);
  const doubt = again || couldNotTell(p) || (second?.uncompared.length ?? 0) > 0;
  if (!second && !doubt) return { mixed: false, text: wayOut(p, state, wrote) };
  const gitDir = p.led?.kind === "entry" ? p.led.gitDir : null;
  const shown = second ?? { at: null, entries: gitDir ? [gitDir] : [], silent: [], uncompared: [] };
  // A read that failed, or a parent that does not resolve, may answer the next time.
  return { mixed: true, text: `${doubt ? AGAIN : ""}${mixedUp(p.worktreePath, shown, state, wrote)}` };
}

/**
 * What is said where a folder reads dirty and a restore may not have ended. It takes the place of "commit or discard".
 * @decision f6e67afa — never advise a commit there: a changed file may be cut off.
 */
export function cutOffAdvice(p: Picture, wrote: "yes" | "may"): string {
  const verdict = classify(p);
  const known = wrote === "yes" ? "Loom had begun to restore the full tree in this folder and did not end it"
    : "Loom may have begun to restore the full tree in this folder and not ended it";
  const state = verdict.kind === "refused" ? verdict.state : "a restore of the full tree did not end there";
  const way = advise(p, state, wrote, verdict.kind === "refused" && verdict.again);
  // Said once, above.
  const rest = way.text.replace(`${BEGUN} `, "").replace(` ${BEGUN}`, "").replace(`${MAY_HAVE_BEGUN} `, "").replace(` ${MAY_HAVE_BEGUN}`, "");
  const head = `${known}, so a changed file may be CUT OFF: do not commit it.`;
  // Where nothing is to be changed, no step stands beside it.
  if (way.mixed) return `${head} ${rest}`;
  return `${head} Loom cannot tell a cut-off file from one somebody changed since: read \`git diff HEAD\` there and copy what is wanted elsewhere first, ` +
    "because `git checkout HEAD -- <file>` puts a file back from the branch and drops what was in it. " +
    `If git refuses that, or it does not help: ${rest}`;
}

/** Record 65d35189 refused the folder: its own text holds a remedy for one folder, so it is not passed on. */
export const identityRefused = (worktreePath: string, gitDir: string | null, wrote: Wrote): string =>
  mixedUp(worktreePath, { at: null, entries: gitDir ? [gitDir] : [], silent: [], uncompared: [] }, "it no longer matches the identity Loom recorded when it cut it", wrote);

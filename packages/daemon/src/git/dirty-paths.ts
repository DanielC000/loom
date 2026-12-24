/**
 * What to tell somebody about a dirty worktree, and which of its paths may be committed. Read-only.
 *
 * @decision 6e50f704 — a git command is given for a submodule path only in three proven cases (own step, left
 * behind, ordinary files inside). Everything else gets a text with NO command: never add a fourth case, a step,
 * or read an error as proof.
 */
import fs from "node:fs";
import path from "node:path";
import { formatPaths, BLOCK_MAX_PATHS, LINKED_REPOSITORY_FACT, LINK_CHECK_FACT, type RawGit } from "./forward-preflight.js";
import { bashNames, MOVE_HOW, SHELL_NAME_FACT } from "./shell-name.js";

const GITLINK_MODE = "160000";
/** The id of a tree with no entries, in a SHA-1 and in a SHA-256 repository. */
const EMPTY_TREES = new Set(["4b825dc642cb6eb9a060e54bf8d69288fbee4904", "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"]);
/** Folders looked at between two turns of the event loop. */
const SCAN_YIELD_EVERY = 200;

export type SubmodulePathKind = "own-step" | "left-behind" | "inside" | "stop";

export interface SubmodulePath {
  path: string;
  kind: SubmodulePathKind;
  /** For "stop": what is there, as a fact. */
  what?: string;
  /** The commit HEAD records at this path. */
  recorded?: string;
  /** The commit checked out there. */
  at?: string;
  /** The commit main records there, or "nothing". */
  main?: string;
  /** The changed submodules inside it. */
  inner?: string[];
  /** Its `.git` is a file, so its git data is elsewhere. */
  linked?: boolean;
}

export interface DirtyPaths {
  plain: string[];
  submodules: SubmodulePath[];
  /** Paths the question could not be answered for, where nothing points to a submodule. */
  unchecked?: string[];
}

export interface ClassifyInput {
  worktreePath: string;
  /** Dirty paths as `status` reported them; a directory may end in `/`. */
  paths: readonly string[];
  /** Main's tip, or `undefined` when it could not be resolved. */
  mainSha: string | undefined;
  raw: RawGit;
  /** A bounded git in one submodule's folder. It must not be able to reach a remote. */
  submoduleRaw: (dir: string) => RawGit;
  /** Does anything besides the dirty paths say this project has submodules? Asked only when a read failed. */
  hasSubmodules: () => boolean;
}

type Listing = Map<string, [string, string]>;

/** `ls-tree -r -z` or `ls-files -s -z` output as path → [mode, object]. */
function parseListing(out: string, objectField: number): Listing {
  const entries: Listing = new Map();
  for (const rec of out.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(" ");
    entries.set(rec.slice(tab + 1), [meta[0]!, meta[objectField]!]);
  }
  return entries;
}

interface Trees { head: Listing; index: Listing; main: Listing; bases: Listing[]; gitlinks: Set<string> }

async function readTrees(raw: RawGit, mainSha: string): Promise<Trees> {
  // An empty answer is a listing only when the tree really is empty.
  const tree = async (rev: string) => {
    const listing = parseListing(await raw(["ls-tree", "-r", "-z", "--full-tree", "--end-of-options", rev]), 2);
    if (listing.size === 0 && !EMPTY_TREES.has((await raw(["rev-parse", "--verify", "--end-of-options", `${rev}^{tree}`])).trim())) throw new Error("git listed nothing");
    return listing;
  };
  const head = await tree("HEAD");
  // @decision 6e50f704 — an emptied index cannot be told from a failed read, and stays "can't be told".
  const index = parseListing(await raw(["ls-files", "-s", "-z"]), 1);
  if (index.size === 0) throw new Error("git listed nothing");
  const main = await tree(mainSha);
  const baseShas = (await raw(["merge-base", "--all", "--end-of-options", "HEAD", mainSha])).split(/\s+/).filter(Boolean);
  if (baseShas.length === 0) throw new Error("no merge base with main");
  const bases: Listing[] = [];
  for (const sha of baseShas) bases.push(await tree(sha));
  const gitlinks = new Set<string>();
  for (const listing of [head, index, main, ...bases]) {
    for (const [p, [mode]] of listing) if (mode === GITLINK_MODE) gitlinks.add(p);
  }
  return { head, index, main, bases, gitlinks };
}

const lstatOrNull = (p: string): fs.Stats | null => {
  try { return fs.lstatSync(p); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
};

const ancestors = (p: string): string[] => {
  const parts = p.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
};

/**
 * The repositories among the untracked files of `root` that `under` accepts, as folder → is its `.git` a file.
 * git lists a repository as `folder/`; one whose git data is gone is listed file by file, so every parent folder
 * of what is listed is looked at too, each once.
 */
async function findRepositories(root: string, raw: RawGit, under: (entry: string) => boolean): Promise<{ repositories: Map<string, boolean>; listed: Set<string> }> {
  const repositories = new Map<string, boolean>();
  const listed = new Set<string>();
  const seen = new Set<string>();
  let looked = 0;
  for (const entry of (await raw(["ls-files", "-o", "-z", "--exclude-standard"])).split("\0")) {
    const rel = entry.replace(/\/$/, "");
    if (!rel || !under(rel)) continue;
    listed.add(rel);
    for (const folder of entry.endsWith("/") ? [...ancestors(rel), rel] : ancestors(rel)) {
      listed.add(folder);
      if (seen.has(folder)) continue;
      seen.add(folder);
      if (++looked % SCAN_YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const dotGit = lstatOrNull(path.join(root, folder, ".git"));
      if (dotGit) repositories.set(folder, !dotGit.isDirectory());
      else if (entry.endsWith("/") && folder === rel) repositories.set(folder, true);
    }
  }
  return { repositories, listed };
}

/** The commit checked out in a submodule's folder; throws when git would answer for another folder. */
async function checkedOut(raw: RawGit): Promise<string> {
  const [prefix, sha] = (await raw(["rev-parse", "--show-prefix", "--verify", "HEAD"])).split("\n");
  if (prefix !== "" || !/^[0-9a-f]{40,64}$/.test(sha ?? "")) throw new Error("not the folder's own repository");
  return sha!;
}

interface Inside { clean: boolean; ordinary: boolean; inner: string[] }

/** What differs inside a submodule, nested ones included. */
async function readInside(dir: string, raw: RawGit): Promise<Inside> {
  // `--branch` always prints a header, so a silent failure is not read as "nothing".
  const fields = (await raw(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=none"])).split("\0");
  if (!fields.some((f) => f.startsWith("# branch.oid "))) throw new Error("git listed nothing inside the submodule");
  const inner: string[] = [];
  let changes = 0;
  let other = false;
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i]!;
    if (!rec || rec.startsWith("# ")) continue;
    changes++;
    if (rec.startsWith("? ")) continue;
    const parts = rec.split(" ");
    // Fields before the path: 8 for a change, 9 for a rename (whose old path is one more field).
    const skip = parts[0] === "1" ? 8 : parts[0] === "2" ? 9 : null;
    if (skip === null) { other = true; continue; }
    if (parts[0] === "2") i++;
    if (parts[2]!.startsWith("S") || parts.slice(3, skip).includes(GITLINK_MODE)) inner.push(parts.slice(skip).join(" "));
  }
  // Edits `status` cannot see: assume-unchanged (a lowercase tag) and skip-worktree.
  const hidden = (await raw(["ls-files", "-v", "-z"])).split("\0").some((r) => r.length > 2 && (r[0] === "S" || r[0] !== r[0]!.toUpperCase()));
  const nested = (await findRepositories(dir, raw, () => true)).repositories.size > 0;
  return { clean: changes === 0 && !hidden && !nested, ordinary: changes > 0 && !other && !hidden && !nested && inner.length === 0, inner };
}

/**
 * Does the submodule record submodules of its own, in its index or at `commit`? A `commit` not fetched yet
 * cannot be read and adds nothing. Throws when the index cannot be read.
 */
async function recordsSubmodules(raw: RawGit, commit: string): Promise<boolean> {
  const holdsGitlink = (out: string) => out.split("\0").some((r) => r.startsWith(`${GITLINK_MODE} `));
  if (holdsGitlink(await raw(["ls-files", "-s", "-z"]))) return true;
  try { await raw(["cat-file", "-e", `${commit}^{commit}`]); }
  catch { return false; }
  return holdsGitlink(await raw(["ls-tree", "-r", "-z", "--full-tree", "--end-of-options", commit]));
}

/**
 * Could checking out `to` in the submodule overwrite an ignored file? `status` does not list those. When `to` is
 * not there yet, any ignored file counts.
 */
async function mayOverwriteIgnored(dir: string, raw: RawGit, from: string, to: string): Promise<boolean> {
  const ignored = (await raw(["ls-files", "-o", "-i", "-z", "--exclude-standard", "--directory"])).split("\0").filter(Boolean);
  if (ignored.length === 0) return false;
  let fields: string[];
  try { fields = (await raw(["diff", "--raw", "--no-color", "--no-renames", "--no-abbrev", "-z", "--end-of-options", from, to])).split("\0"); }
  catch { return true; }
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i]!.endsWith(" A") && lstatOrNull(path.join(dir, fields[i + 1]!))) return true;
  }
  return false;
}

/** Is the submodule checked out at `recorded`, with nothing changed, hidden or nested inside? Unreadable = no. */
export async function submoduleIsAsRecorded(dir: string, submoduleRaw: (dir: string) => RawGit, recorded: string): Promise<boolean> {
  try {
    if (lstatOrNull(dir)?.isSymbolicLink()) return false;
    // An uninitialised submodule is an empty folder.
    if (!lstatOrNull(path.join(dir, ".git"))) return fs.readdirSync(dir).length === 0;
    const raw = submoduleRaw(dir);
    return (await checkedOut(raw)) === recorded && (await readInside(dir, raw)).clean;
  } catch {
    return false;
  }
}

/** Does the submodule hold what no status shows and a recursing merge could overwrite: a hidden edit or an ignored file? */
export async function submoduleHoldsUnseenWork(dir: string, submoduleRaw: (dir: string) => RawGit, incoming: string): Promise<boolean> {
  try {
    const raw = submoduleRaw(dir);
    const at = await checkedOut(raw);
    if ((await raw(["ls-files", "-v", "-z"])).split("\0").some((r) => r.length > 2 && (r[0] === "S" || r[0] !== r[0]!.toUpperCase()))) return true;
    return at !== incoming && await mayOverwriteIgnored(dir, raw, at, incoming);
  } catch {
    return true;
  }
}

async function classifySubmodule(input: ClassifyInput, trees: Trees, p: string): Promise<SubmodulePath> {
  const { worktreePath, raw, submoduleRaw } = input;
  const dir = path.join(worktreePath, p);
  const inHead = trees.head.get(p);
  const recorded = inHead?.[0] === GITLINK_MODE ? inHead[1] : undefined;
  const main = trees.main.get(p)?.[1] ?? "nothing";
  const facts: SubmodulePath = { path: p, kind: "stop", main, ...(recorded ? { recorded } : {}) };
  const stop = (what: string, more: Partial<SubmodulePath> = {}): SubmodulePath => ({ ...facts, ...more, kind: "stop", what });
  try {
    const dotGit = lstatOrNull(dir)?.isSymbolicLink() ? null : lstatOrNull(path.join(dir, ".git"));
    if (dotGit) facts.linked = !dotGit.isDirectory();
    if (!recorded) return stop("HEAD records no submodule here");
    if (!dotGit) return stop("its folder holds no repository");
    const inSubmodule = submoduleRaw(dir);
    const at = facts.at = await checkedOut(inSubmodule);
    const inside = await readInside(dir, inSubmodule);
    const changed = inside.inner.length > 0 ? { inner: inside.inner } : {};
    if (at === recorded) {
      if (inside.ordinary && main === recorded) return { ...facts, kind: "inside" };
      return stop(inside.inner.length > 0 ? "a submodule inside it is changed" : "changed, at the commit HEAD records", changed);
    }
    // Asked before ancestry: main may have stepped the submodule BACK, and the checkout then contains `recorded`.
    const older = (await raw(["log", "-1", "-m", "--no-show-signature", "--no-color", "--format=%H", `--find-object=${at}`, "--end-of-options", "HEAD", "--", p])).trim() !== "";
    const base = older ? "" : (await inSubmodule(["merge-base", "--end-of-options", recorded, at])).trim();
    const behind = older || base === at;
    if (!behind && base !== recorded) return stop("checked out on another line of commits than HEAD records", changed);
    const kind = behind ? "at an older commit" : "moved forward";
    if (!inside.clean) return stop(`${kind}, with changes inside`, changed);
    // main moved it when what it records is neither HEAD's commit nor what a common ancestor holds.
    if (main !== recorded && !trees.bases.some((b) => (b.get(p)?.[1] ?? "nothing") === main)) return stop(`${kind}, and main moved it as well`);
    // The update command recurses, and ignored files in nested submodules are not looked at.
    if (behind && await recordsSubmodules(inSubmodule, recorded)) return stop("at an older commit, and it records submodules of its own", changed);
    if (behind && await mayOverwriteIgnored(dir, inSubmodule, at, recorded)) return stop("at an older commit, with ignored files that an update could overwrite");
    return { ...facts, kind: behind ? "left-behind" : "own-step" };
  } catch {
    // A missing object, a folder that is not its own repository, a timeout.
    return stop("Loom could not read it");
  }
}

export async function classifyDirty(input: ClassifyInput): Promise<DirtyPaths> {
  const out: DirtyPaths = { plain: [], submodules: [] };
  const paths = [...new Set(input.paths.map((p) => p.replace(/\/$/, "")))];
  const dirty = new Set(paths);
  const under = (entry: string) => dirty.has(entry) || ancestors(entry).some((a) => dirty.has(a));
  let repositories = new Map<string, boolean>();
  let listed: Set<string>;
  let trees: Trees;
  try {
    ({ repositories, listed } = await findRepositories(input.worktreePath, input.raw, under));
    if (!input.mainSha) throw new Error("main could not be resolved");
    trees = await readTrees(input.raw, input.mainSha);
  } catch {
    let points = true;
    try { points = repositories.size > 0 || input.hasSubmodules(); } catch { /* cannot tell */ }
    if (points) out.submodules = paths.map((p) => ({ path: p, kind: "stop", what: "Loom could not read what is there" }));
    else out.unchecked = paths;
    return out;
  }
  const aboveGitlink = new Set([...trees.gitlinks].flatMap(ancestors));
  const repositoriesBelow = new Map<string, string[]>();
  for (const repo of repositories.keys()) {
    for (const folder of [...ancestors(repo), repo]) repositoriesBelow.set(folder, [...repositoriesBelow.get(folder) ?? [], repo]);
  }
  const folderHasGit = new Map<string, boolean>();
  const reported = new Set<string>();
  const add = (s: SubmodulePath) => { if (!reported.has(s.path)) { reported.add(s.path); out.submodules.push(s); } };
  let looked = 0;
  for (const p of paths) {
    if (++looked % SCAN_YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      if (trees.gitlinks.has(p)) { add(await classifySubmodule(input, trees, p)); continue; }
      const inRepository = ancestors(p).some((a) => {
        if (trees.gitlinks.has(a)) return true;
        let has = folderHasGit.get(a);
        if (has === undefined) folderHasGit.set(a, has = lstatOrNull(path.join(input.worktreePath, a, ".git")) !== null);
        return has;
      });
      if (inRepository) { add({ path: p, kind: "stop", what: "inside a submodule or another repository" }); continue; }
      const found = repositoriesBelow.get(p);
      if (found) {
        for (const repo of found) add({ path: repo, kind: "stop", what: "a repository that HEAD does not record", linked: repositories.get(repo)!, main: trees.main.get(repo)?.[1] ?? "nothing" });
        continue;
      }
      if (aboveGitlink.has(p)) { add({ path: p, kind: "stop", what: "a folder that holds submodules" }); continue; }
      // A folder `status` calls dirty, that no tree holds and git lists nothing in.
      if (!trees.head.has(p) && !trees.index.has(p) && !listed.has(p) && lstatOrNull(path.join(input.worktreePath, p))?.isDirectory()) {
        add({ path: p, kind: "stop", what: "Loom could not read what is there" });
        continue;
      }
      out.plain.push(p);
    } catch {
      add({ path: p, kind: "stop", what: "Loom could not read what is there" });
    }
  }
  return out;
}

/** One stop path and what is known about it. */
function facts(s: SubmodulePath): string {
  const known = [
    s.what,
    s.recorded && `HEAD records ${s.recorded}`,
    s.at && `checked out ${s.at}`,
    s.main && `main records ${s.main}`,
    s.inner && `changed inside: ${formatPaths(s.inner)}`,
    s.linked && LINKED_REPOSITORY_FACT,
  ].filter(Boolean);
  return `${formatPaths([s.path])}: ${known.join(", ")}`;
}

/**
 * The advice for a dirty worktree with submodule paths in it (or that could not be checked for them), or
 * `undefined` when every path is proven to have nothing to do with one: the caller then keeps its own text.
 * `noGitWrites`: whoever reads this cannot run a git command that writes, so no command is given at all.
 */
export function dirtyRemedy({ plain, submodules, unchecked }: DirtyPaths, noGitWrites = false): string | undefined {
  if (unchecked && unchecked.length > 0) {
    return `Loom could not check these for submodules: ${formatPaths(unchecked)}. ` +
      (noGitWrites ? "Call worker_report with status blocked, naming them." : `If this project has none, commit or remove them by name; if it has some, leave them and call worker_report with status blocked. ${SHELL_NAME_FACT}${bashNames(unchecked)} ${LINK_CHECK_FACT} ${MOVE_HOW}`);
  }
  if (submodules.length === 0) return undefined;
  const of = (kind: SubmodulePathKind) => submodules.filter((s) => noGitWrites ? kind === "stop" : s.kind === kind);
  const names = (entries: readonly SubmodulePath[]) => formatPaths(entries.map((e) => e.path));
  const parts: string[] = [];
  const own = of("own-step");
  if (own.length > 0) parts.push(`Submodule moved forward by you, nothing changed inside: ${names(own)}. Commit each by name: \`git --literal-pathspecs add -- '<path>'\`, then \`git --literal-pathspecs commit -- '<path>'\`.`);
  const behind = of("left-behind");
  if (behind.length > 0) parts.push(`Submodule left at an older commit, nothing changed inside: ${names(behind)}. Do not commit these. Run \`git --literal-pathspecs restore --staged -- '<path>'\` if you added it, then \`git --literal-pathspecs submodule update --init --recursive --checkout -- '<path>'\`. If you moved it back on purpose, leave it and report blocked instead.`);
  const inside = of("inside");
  if (inside.length > 0) parts.push(`Submodule with changed files inside: ${names(inside)}. Commit them there by name (\`git -C '<path>' --literal-pathspecs add -- '<file>'\`, \`git -C '<path>' commit\`) and then the path by name (\`git --literal-pathspecs add -- '<path>'\`, \`git --literal-pathspecs commit -- '<path>'\`), or remove the changes there. ${LINK_CHECK_FACT}`);
  const stop = of("stop");
  if (stop.length > 0) {
    const shown = stop.slice(0, BLOCK_MAX_PATHS).map(facts).join("; ");
    parts.push(`Leave these paths exactly as they are: do not commit, remove, move, update or merge them. ${noGitWrites ? "Call" : "Commit your other changes by name and call"} worker_report with status blocked, naming these paths. For whoever decides: ${shown}${stop.length > BLOCK_MAX_PATHS ? `; and ${stop.length - BLOCK_MAX_PATHS} more` : ""}.`);
  }
  if (plain.length > 0) parts.push(noGitWrites || stop.length > 0 ? `Your other changes: ${formatPaths(plain)}.` : `Commit or remove the other changes by name, never all at once: ${formatPaths(plain)}. ${LINK_CHECK_FACT}`);
  // The names that may get a command, in the form to type; a path to leave as it is never gets one.
  const typed = [...own, ...behind, ...inside].map((e) => e.path).concat(noGitWrites || stop.length > 0 ? [] : plain);
  if (typed.length > 0) parts.push(`${SHELL_NAME_FACT}${bashNames(typed)}`);
  // The link check can ask for a folder to be moved away.
  if (parts.some((p) => p.includes(LINK_CHECK_FACT))) parts.push(MOVE_HOW);
  return parts.join(" ");
}

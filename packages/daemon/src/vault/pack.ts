/**
 * Git's cleanup in a vault. Every vault git call has automatic gc and maintenance off; Loom runs `gc --auto`
 * itself, after a commit, and only in a repository that is positively clean: cleanup deletes and writes
 * through links in the git folder, and runs or follows several repository settings.
 *
 * @decision 81ed9147 — never pack a repository that holds a link in its git folder or an unlisted `gc.*`,
 *  `maintenance.*`, `repack.*` or `pack.*` setting of its own, and never one that cannot be read.
 */
import fs from "node:fs";
import path from "node:path";
import { inertText, locateDotGit, quoteInertPath } from "../git/toplevel.js";
import { maskedTail } from "../git/shown-text.js";
import { isOwnerScope, parseConfigListing, REPO_CONFIG_LIST_ARGS, type ConfigEntry } from "./repo-config.js";

const PACK_INTERVAL_MS = 24 * 60 * 60_000;

/** The call that packs. Its settings must leave automatic gc on. */
const PACK_ARGS = ["gc", "--auto"];

const NUMBER = /^-?\d+[kmg]?$/i;
const BOOLEAN = /^(true|false|yes|no|on|off|0|1|)$/i;
const NUMBER_KEYS = /^(gc\.(auto|autopacklimit|aggressivedepth|aggressivewindow|bigpackthreshold|maxcruftsize)|pack\.(window|depth|windowmemory|threads|compression|deltacachesize|deltacachelimit|packsizelimit)|maintenance\.[a-z-]+\.auto)$/;
const BOOLEAN_KEYS = /^(gc\.(autodetach|writecommitgraph|cruftpacks|packrefs)|maintenance\.(auto|autodetach|[a-z-]+\.enabled)|repack\.(writebitmaps|usedeltabaseoffset)|pack\.(usebitmaps|writereverseindex))$/;
const STRATEGIES = new Set(["gc", "incremental", "none", "geometric"]);
const CLEANUP_SECTION = /^(gc|maintenance|repack|pack)\./;

/** The most each number may ask of one packing. A key not listed costs no more when it is larger. */
const CAPS: Record<string, number> = {
  "gc.aggressivedepth": 250, "gc.aggressivewindow": 250, "pack.window": 250, "pack.depth": 250, "pack.threads": 32,
  "pack.windowmemory": 1024 ** 3,"pack.deltacachesize": 1024 ** 3, "pack.deltacachelimit": 65_535,
};
const UNITS: Record<string, number> = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
const amount = (value: string): number => parseInt(value, 10) * (UNITS[value.slice(-1).toLowerCase()] ?? 1);

/** May this repository-scope setting stand in a repository Loom packs? Capped numbers and booleans only; no
 *  key that names a program or a path, and no expiry: `gc.pruneExpire=now` deletes fresh objects. */
function harmless(key: string, value: string): boolean {
  if (key === "maintenance.strategy") return STRATEGIES.has(value);
  if (key === "gc.packrefs" && value === "notbare") return true;
  if (NUMBER_KEYS.test(key)) return NUMBER.test(value) && amount(value) <= (CAPS[key] ?? Infinity);
  return BOOLEAN_KEYS.test(key) && BOOLEAN.test(value);
}

/** `maintenance.auto=false` or `gc.auto=0`, in any scope: whoever set it wants no automatic cleanup. */
function optedOut(entries: ConfigEntry[]): boolean {
  return entries.some((e) => (e.key === "maintenance.auto" && /^(false|no|off|0|)$/i.test(e.value))
    || (e.key === "gc.auto" && /^0+[kmg]?$/i.test(e.value)));
}

/**
 * The first link or junction below `dir`, never following one. `lfs`, link or folder, is left alone: gc does
 * not touch it, and people move that store. Throws on what cannot be read.
 *
 * @decision 81ed9147 — never pack through a linked `objects`: it can be another repository's store, and gc
 *  deletes the objects only that one reaches.
 */
async function firstLink(dir: string, top: boolean): Promise<string | null> {
  for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
    if (top && entry.name === "lfs") continue;
    const at = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) return at;
    if (entry.isDirectory()) {
      const found = await firstLink(at, false);
      if (found) return found;
    }
  }
  return null;
}

/** Why `root` must not be packed, or `null`. */
async function unclean(root: string, entries: ConfigEntry[]): Promise<string | null> {
  const strange = entries.find((e) => !isOwnerScope(e.scope) && CLEANUP_SECTION.test(e.key) && !harmless(e.key, e.value));
  if (strange) return `its own git config sets ${inertText(strange.key)}`;
  const dot = locateDotGit(root);
  if (dot.kind !== "found") return "its git folder cannot be read";
  // `dot` holds real paths, so a linked `.git` would not show in the walk.
  const own = path.join(root, ".git");
  if ((await fs.promises.lstat(own)).isSymbolicLink()) return `${quoteInertPath(own)} is a link`;
  for (const dir of new Set([dot.commonDir, dot.gitDir])) {
    const link = await firstLink(dir, true);
    if (link) return `${quoteInertPath(link)} is a link`;
  }
  return null;
}

const lastTried = new Map<string, number>();
const logged = new Set<string>();

/**
 * Pack `root` if it is due, at most once a day per vault and daemon run. `run` must carry every vault safety
 * setting except the two that switch automatic cleanup off. Never throws: the commit is already made.
 */
export async function packVault(root: string, run: (args: string[]) => Promise<string>, now: number = Date.now()): Promise<void> {
  if (now - (lastTried.get(root) ?? -Infinity) < PACK_INTERVAL_MS) return;
  lastTried.set(root, now);
  let why: string | null;
  try {
    const entries = parseConfigListing(await run(REPO_CONFIG_LIST_ARGS));
    if (optedOut(entries)) return;
    why = await unclean(root, entries);
    if (why === null) await run(PACK_ARGS);
  } catch (e) {
    // git's last line says what went wrong; its first is often only "Auto packing …".
    // Masked before the line is taken (decision 9a7fe016).
    const said = maskedTail(String((e as Error)?.message ?? e)).split(/\r?\n/).filter((l) => l.trim() !== "").pop() ?? "";
    why = `the cleanup could not be run or checked (${inertText(said)})`;
  }
  if (why === null || logged.has(`${root}\0${why}`)) return;
  logged.add(`${root}\0${why}`);
  console.warn(`[vault-versioner] ${root} committed, but not packing this repository: ${why}`);
}

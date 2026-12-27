/**
 * What a vault repository's OWN git config would make the automatic vault commit run or write. The one
 * place that decides it: a pure judgement over `git config --list --show-scope --show-origin -z`.
 *
 * @decision 81ed9147 — decide from the definitions, never from `.gitattributes`: `vault_write` can write
 *  that file, so an attribute check can be flipped after it passed.
 */
import fs from "node:fs";
import path from "node:path";
import { hookNameOff } from "../git/no-programs.js";
import { inertText, quoteInertPath } from "../git/toplevel.js";
import { maskedHead } from "../git/shown-text.js";
import { canonicalizeForContainment } from "../projects/vault-path.js";

/** The listing this module reads. */
export const REPO_CONFIG_LIST_ARGS = ["config", "--list", "--show-scope", "--show-origin", "-z"];

export interface ConfigEntry { scope: string; origin: string; key: string; value: string }

/** The scopes the owner controls. Everything else, an unknown one included, counts as the repository's. */
const OWNER_SCOPES = new Set(["system", "global", "command"]);
export const isOwnerScope = (scope: string): boolean => OWNER_SCOPES.has(scope);

/** `scope NUL origin NUL key LF value NUL`; a key with no value has no LF. Throws on any other shape. */
export function parseConfigListing(listing: string): ConfigEntry[] {
  const fields = listing.split("\0");
  if (fields.pop() !== "" && listing !== "") throw new Error("git config listing is cut off");
  if (fields.length % 3 !== 0) throw new Error("git config listing has an unexpected shape");
  const entries: ConfigEntry[] = [];
  for (let i = 0; i < fields.length; i += 3) {
    const pair = fields[i + 2]!;
    const lf = pair.indexOf("\n");
    entries.push({ scope: fields[i]!, origin: fields[i + 1]!, key: lf < 0 ? pair : pair.slice(0, lf), value: lf < 0 ? "" : pair.slice(lf + 1) });
  }
  return entries;
}

const FILTER_PROGRAM_KEY = /^filter\.(.*)\.(clean|process)$/s;
const LFS_EXTENSION_KEY = /^lfs\.extension\./s;
const HOOK_KEY = /^hook\.(.*)\.(command|event)$/s;
const PROMISOR_KEY = /^extensions\.partialclone$|^remote\..*\.(promisor|partialclonefilter)$/s;

const comparable = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);

/** Is `p` the folder `root` or below it, links resolved? A path that cannot be compared counts as inside. */
function atOrUnder(p: string, root: string): boolean {
  const a = canonicalizeForContainment(p);
  const b = canonicalizeForContainment(root);
  if (!a.ok || !b.ok) return true;
  const rel = path.relative(comparable(b.value), comparable(a.value));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Where the shell git starts finds `program` (`file: null`: nowhere, so there is nothing to run and the name
 * passes), or `null` when the answer could be a planted file: any hit through a relative (or empty) `PATH`
 * entry, or through one inside the repository, disqualifies the name.
 *
 * @decision 81ed9147 — never accept the first hit without looking at every entry: which entry wins depends
 *  on the shell, and a relative one is resolved inside the work tree.
 */
function programOnPath(program: string, root: string, env: Record<string, string | undefined>): { file: string | null } | null {
  const raw = env.PATH ?? env.Path ?? "";
  const exts = process.platform === "win32"
    ? ["", ...new Set([".exe", ".cmd", ".bat", ".com", ...(env.PATHEXT ?? "").split(";").filter(Boolean)].map((e) => e.toLowerCase()))]
    : [""];
  let first: string | null = null;
  for (const spelled of raw.split(path.delimiter)) {
    const entry = process.platform === "win32" ? spelled.replace(/"/g, "") : spelled;
    const dir = path.resolve(root, entry || ".");
    for (const ext of exts) {
      const file = path.join(dir, program + ext);
      let isFile = false;
      try { isFile = fs.statSync(file).isFile(); } catch { /* not there */ }
      if (!isFile) continue;
      if (!path.isAbsolute(entry) || atOrUnder(dir, root) || atOrUnder(file, root)) return null;
      first ??= file;
    }
  }
  return { file: first };
}

/** Is `value` one of the clean commands git-lfs and git-crypt write themselves, running the program on `PATH`? */
function isKnownForm(filter: string, kind: string, value: string, root: string, env: Record<string, string | undefined>): boolean {
  if (filter === "lfs") {
    // `clean %f` is what older git-lfs wrote. Never accept `git lfs …`: a repository alias could steer it.
    const known = kind === "clean" ? value === "git-lfs clean -- %f" || value === "git-lfs clean %f" : value === "git-lfs filter-process" || value === "git-lfs filter-process --skip";
    return known && programOnPath("git-lfs", root, env) !== null;
  }
  const crypt = /^git-crypt(?:-([A-Za-z0-9_.-]+))?$/.exec(filter);
  if (!crypt || kind !== "clean") return false;
  const tail = crypt[1] === undefined ? "" : ` --key-name=${crypt[1]}`;
  // git-crypt quotes its own path, escaping `"`, `\`, `$` and a backquote.
  const form = /^"((?:\\["\\$`]|[^"\\$`])*)" clean( --key-name=[A-Za-z0-9_.-]+)?$/.exec(value);
  if (!form || (form[2] ?? "") !== tail) return false;
  const spelled = form[1]!.replace(/\\(["\\$`])/g, "$1");
  const found = programOnPath("git-crypt", root, env);
  if (found === null) return false;
  if (spelled === "git-crypt") return true;
  if (!path.isAbsolute(spelled) || found.file === null || atOrUnder(spelled, root)) return false;
  const a = canonicalizeForContainment(spelled);
  const b = canonicalizeForContainment(found.file);
  return a.ok && b.ok && comparable(a.value) === comparable(b.value);
}

export interface RepoConfigJudgement {
  /** What the repository's config asks for that Loom will not do. Empty: go on. */
  refused: ConfigEntry[];
  /** A partial clone: git would fetch a missing object from a remote this config names. */
  promisor: boolean;
  /** `key=value` settings that switch every configured hook off by name, for each git call that follows. */
  hookOff: string[];
}

/**
 * Judge one repository's config. `commonDir` is asked for only when the repository sets `lfs.storage`.
 *
 * A repository value passes when it equals one the owner's own config sets for the same key, or is a known
 * git-lfs / git-crypt clean command. `lfs.extension.*` never passes.
 */
export function judgeRepoConfig(
  entries: ConfigEntry[],
  root: string,
  commonDir: () => string,
  env: Record<string, string | undefined> = process.env,
): RepoConfigJudgement {
  const owner = new Map<string, Set<string>>();
  const repo = new Map<string, ConfigEntry[]>();
  const hooks = new Set<string>();
  let promisor = false;
  for (const e of entries) {
    const hook = HOOK_KEY.exec(e.key);
    if (hook) hooks.add(hook[1]!);
    if (PROMISOR_KEY.test(e.key)) promisor = true;
    if (OWNER_SCOPES.has(e.scope)) {
      const values = owner.get(e.key) ?? new Set<string>();
      values.add(e.value);
      owner.set(e.key, values);
    } else repo.set(e.key, [...(repo.get(e.key) ?? []), e]);
  }
  const refused: ConfigEntry[] = [];
  const hookOff: string[] = [];
  for (const name of hooks) {
    const off = hookNameOff(name);
    if (off === null) refused.push(entries.find((e) => HOOK_KEY.exec(e.key)?.[1] === name)!);
    else hookOff.push(off);
  }
  const isOwners = (e: ConfigEntry): boolean => !e.value.includes("\uFFFD") && (owner.get(e.key)?.has(e.value) ?? false);
  for (const [key, values] of repo) {
    // Every key judged here is read once, last wins.
    const entry = values[values.length - 1]!;
    if (LFS_EXTENSION_KEY.test(key)) {
      refused.push(entry);
      continue;
    }
    if (isOwners(entry)) continue;
    const filter = FILTER_PROGRAM_KEY.exec(key);
    if (filter && !isKnownForm(filter[1]!, filter[2]!, entry.value, root, env)) refused.push(entry);
    // git-lfs writes every cleaned file's bytes below `lfs.storage`.
    if (key === "lfs.storage") {
      const base = commonDir();
      if (entry.value.startsWith("~") || !atOrUnder(path.resolve(base, entry.value), base)) refused.push(entry);
    }
  }
  return { refused, hookOff, promisor };
}

const SHOWN_KEYS = 3;

/** The owner-facing text and the episode's cause. Names keys and files, never a value or a command to paste:
 *  a planted value must not be easy to make global. */
export function repoConfigRefusalText(root: string, refused: ConfigEntry[]): { message: string; cause: string } {
  const where = (e: ConfigEntry): string => (e.origin.startsWith("file:") ? quoteInertPath(path.resolve(root, e.origin.slice(5))) : inertText(e.origin));
  const list = (some: ConfigEntry[]): string =>
    `${some.slice(0, SHOWN_KEYS).map((e) => `${inertText(e.key)} (in ${where(e)})`).join(", ")}${some.length > SHOWN_KEYS ? ` and ${some.length - SHOWN_KEYS} more` : ""}`;
  // Masked like the message: both go into one stored event. Two keys that differ only in a secret are one cause.
  const cause = `repo-config ${refused.map((e) => `${maskedHead(e.key)}@${e.origin}`).sort().join(" ")}`;
  // Only a hook name that cannot be switched off is refused out of the owner's own config.
  const repo = refused.filter((e) => !OWNER_SCOPES.has(e.scope));
  if (repo.length === 0) {
    return { message: `Loom cannot switch off the hook ${list(refused)}, because its name holds "=" or a control character, so nothing is committed in ${quoteInertPath(root)}. Rename that hook in that file.`, cause };
  }
  const advice = repo.some((e) => LFS_EXTENSION_KEY.test(e.key))
    ? "An lfs.extension setting is never taken from a repository: remove it there; your own global git config may hold one."
    : repo.some((e) => e.key === "lfs.storage")
      ? "A shared LFS store belongs in your own global git config; remove it from that file."
      : "If you, or a tool you installed, set this up, define the same setting in your own global git config; otherwise remove it from that file.";
  return {
    message: `the git config of ${quoteInertPath(root)} sets ${list(repo)}. Loom does not run or follow it, because it stands only in this repository's config (or differs from your own). ${advice}`,
    cause,
  };
}

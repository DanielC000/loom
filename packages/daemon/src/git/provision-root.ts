import fsp from "node:fs/promises";
import path from "node:path";
import { readBoundedRegularFile } from "../fs-bounded-read.js";
import { isAnthropicSpawnEnvKey } from "../pty/anthropic-env-key.js";
import { isOpenAiSpawnEnvKey } from "../pty/resolve-bin.js";
import { isAlwaysScrubbedEnvKey, isClaudeConfigDirEnvKey } from "../pty/spawn-env-scrub.js";
import { linkDestination } from "./provision-links.js";
import { isPassedToInstall, isYarnProtection, RESTATED_DEFAULTS } from "./provision-npm-env.js";
import { npmrcAboveRefusal } from "./provision-npmrc.js";
import { scrub } from "./provision-mask.js";
import { gatedReader, PlanStopped, type Read } from "./provision-reads.js";
import { isHarmlessYarnVariable, yarnRcRefusal, yarnUserRcFiles, yarnUserRcRefusal } from "./provision-yarnrc.js";

/**
 * Where a package manager would find its root, and whether that is the worktree. npm, pnpm and yarn search
 * UPWARD, and a root above the worktree is where they install, and delete, while still exiting 0.
 */

export type PackageManager = "pnpm" | "npm" | "yarn";

/** What provisioning may do in one worktree. `isolationArg` goes BEFORE the manager's command. */
export type ProvisionPlan =
  | { action: "run"; isolationArg?: "--ignore-workspace" }
  | { action: "skip"; reason: string }
  | { action: "refuse"; reason: string };

/** How long {@link planProvision} waits for the folders above a worktree before it refuses. */
export const PROVISION_PLAN_TIMEOUT_MS = 10_000;
const PACKAGE_JSON_MAX_BYTES = 4 * 1024 * 1024;
const PNPM_WORKSPACE = "pnpm-workspace.yaml";

/** `other` is anything that is there and is not a regular file; `error` is a stat that failed for another
 *  reason than absence. */
async function kind(file: string, read: Read): Promise<"file" | "other" | "absent" | "error"> {
  try {
    return (await read(path.dirname(file), () => fsp.stat(file))).isFile() ? "file" : "other";
  } catch (err) {
    if (err instanceof PlanStopped) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "error";
  }
}

type Workspaces =
  | { state: "none" | "unreadable" | "not-file" }
  | { state: "declared"; field: unknown };

/** The `workspaces` field of `dir`'s `package.json`. */
async function workspaces(dir: string, read: Read): Promise<Workspaces> {
  const manifest = path.join(dir, "package.json");
  const found = await kind(manifest, read);
  if (found === "absent") return { state: "none" };
  if (found !== "file") return { state: found === "other" ? "not-file" : "unreadable" };
  try {
    // the bounded reader does not follow a link: resolve first
    const content = await read(dir, async () => readBoundedRegularFile(await fsp.realpath(manifest), PACKAGE_JSON_MAX_BYTES));
    if (!content.ok) return { state: "unreadable" };
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content.bytes);
    const pkg: unknown = JSON.parse(text);
    if (typeof pkg !== "object" || pkg === null || !Object.hasOwn(pkg, "workspaces")) return { state: "none" };
    return { state: "declared", field: (pkg as { workspaces: unknown }).workspaces };
  } catch (err) {
    if (err instanceof PlanStopped) throw err;
    return { state: "unreadable" };
  }
}

/** The directories above `dir`, once each: above the path as given and above the one it resolves to, since a
 *  manager may see either. */
async function above(dir: string, read: Read): Promise<string[]> {
  const found = new Set<string>();
  const resolved = await read(dir, () => fsp.realpath(dir)).catch((err: unknown) => {
    if (err instanceof PlanStopped) throw err;
    return dir;
  });
  for (let at of [path.resolve(dir), resolved]) {
    while (path.dirname(at) !== at) found.add((at = path.dirname(at)));
  }
  return [...found];
}

/** yarn 1 takes the worktree as its own workspace root, and looks no further, only for a `packages` ARRAY
 *  (`extractWorkspaces`): `workspaces: [...]` or `workspaces: { packages: [...] }`. */
function isOwnYarnRoot(own: Workspaces): boolean {
  if (own.state !== "declared") return false;
  const field = own.field;
  return Array.isArray(field)
    || (typeof field === "object" && field !== null && Array.isArray((field as { packages?: unknown }).packages));
}

const claimed = (manager: PackageManager): ProvisionPlan => ({
  action: "refuse",
  reason: `a package.json above the worktree declares workspaces (or cannot be read), and ${manager} may install there`,
});

async function walk(
  worktreePath: string, manager: PackageManager, env: NodeJS.ProcessEnv, read: Read,
): Promise<ProvisionPlan> {
  // @decision 4339f94a — never run a manager without a REGULAR `package.json` beside its lockfile: npm walks
  // past a directory of that name and takes the nearest one above as the project.
  if ((await kind(path.join(worktreePath, "package.json"), read)) !== "file") {
    return { action: "skip", reason: "no package.json beside the lockfile, so there is nothing to provision" };
  }
  // @decision 4b4d0194 — yarn reads `.npmrc` in every folder above; its answer does not show what one there
  // makes it run.
  if (manager === "yarn") {
    const reason = await npmrcAboveRefusal(await above(worktreePath, read), env, read);
    if (reason) return { action: "refuse", reason };
  }
  if (manager === "pnpm") {
    // pnpm takes only a FILE as its workspace manifest, here as above.
    if ((await kind(path.join(worktreePath, PNPM_WORKSPACE), read)) === "file") return { action: "run" };
    for (const at of await above(worktreePath, read)) {
      const found = await kind(path.join(at, PNPM_WORKSPACE), read);
      if (found === "file" || found === "error") return { action: "run", isolationArg: "--ignore-workspace" };
    }
    return { action: "run" };
  }
  // @decision 4339f94a — never keep npm or yarn inside with an argument (`--workspaces=false`, `--prefix`):
  // the first installs only a monorepo root's own dependencies and exits 0. Refuse instead.
  const ownRoot = manager === "yarn" && isOwnYarnRoot(await workspaces(worktreePath, read));
  for (const at of await above(worktreePath, read)) {
    if (manager === "yarn") {
      const reason = await yarnRcRefusal(at, read);
      if (reason) return { action: "refuse", reason };
    }
    if (ownRoot) continue;
    const { state } = await workspaces(at, read);
    // npm ignores a `package.json` that is not a file; yarn reads it, so what it declares is unknown.
    if (state === "declared" || state === "unreadable" || (state === "not-file" && manager === "yarn")) {
      return claimed(manager);
    }
  }
  if (manager === "yarn") {
    const reason = await yarnUserRcRefusal(yarnUserRcFiles(env, worktreePath), read);
    if (reason) return { action: "refuse", reason };
  }
  return { action: "run" };
}

/**
 * Decide what provisioning may run in `worktreePath`, given the environment its child will get. Never rejects.
 * Reads are asynchronous, size-capped and gated (`provision-reads.ts`); after `timeoutMs` the answer is a
 * refusal and the walk starts no further read.
 */
export function planProvision(
  worktreePath: string, manager: PackageManager, env: NodeJS.ProcessEnv, timeoutMs: number = PROVISION_PLAN_TIMEOUT_MS,
): Promise<ProvisionPlan> {
  const refuse = (reason: string): ProvisionPlan => ({ action: "refuse", reason });
  let abandoned = false;
  let reading = worktreePath;
  const read = gatedReader(timeoutMs, () => abandoned, (folder) => { reading = folder; });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      abandoned = true;
      resolve(refuse(`the folders above the worktree could not be checked within ${timeoutMs}ms, at ${scrub(reading)}`));
    }, timeoutMs);
    walk(worktreePath, manager, env, read).then(
      (plan) => { clearTimeout(timer); resolve(plan); },
      (err: Error) => {
        clearTimeout(timer);
        resolve(refuse(err instanceof PlanStopped
          ? err.message
          : `the folders above the worktree could not be checked: ${scrub(String(err?.message))}`));
      },
    );
  });
}

/** A Loom, model-billing or engine-credential name, by the session spawn's own predicates (and every
 *  `LOOM_*`). `CODEX_HOME` has no predicate: it holds a codex session's login, which an install never needs. */
function isWithheldFromInstall(key: string, platform: string): boolean {
  const name = platform === "win32" ? key.toUpperCase() : key;
  return name.startsWith("LOOM_") || name === "CODEX_HOME" || isAlwaysScrubbedEnvKey(key, platform)
    || isClaudeConfigDirEnvKey(key, platform) || isAnthropicSpawnEnvKey(key) || isOpenAiSpawnEnvKey(key);
}

/** Set on win32 so `cmd.exe` does not look for a program in its working directory, which is the worktree. */
const NO_CWD_SEARCH = "NoDefaultCurrentDirectoryInExePath";

/**
 * Is a `PATH` entry independent of the directory a program runs in? win32: a drive with a separator (`C:\x`)
 * or a UNC or device path (`\\server\share`, `\\?\C:\x`). Drive-relative (`C:x`, `C:`), root-relative (`\x`,
 * `/x`: it takes the drive of the working directory) and plain relative entries are not. POSIX: a leading `/`.
 */
function isAbsoluteEntry(entry: string, platform: string): boolean {
  return platform === "win32" ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(entry) : entry.startsWith("/");
}

/** `value` without its relative and empty entries. On win32 a quoted stretch may hold `;`; the entry is kept
 *  as written, and one with an unmatched quote is dropped. */
function absoluteSearchPath(value: string, platform: string): string {
  const entries = platform === "win32" ? (value.match(/(?:"[^"]*"?|[^;"])+/g) ?? []) : value.split(":");
  return entries.filter((entry) => {
    if (platform !== "win32") return isAbsoluteEntry(entry, platform);
    return entry.split('"').length % 2 === 1 && isAbsoluteEntry(entry.replaceAll('"', ""), platform);
  }).join(platform === "win32" ? ";" : ":");
}

const searchPathKeys = (env: NodeJS.ProcessEnv, platform: string): string[] =>
  Object.keys(env).filter((key) => (platform === "win32" ? key.toUpperCase() === "PATH" : key === "PATH")).sort();

/** How long ALL of a `PATH`'s entries together may take to resolve: one bound, so an entry waiting for a free
 *  thread is not dropped for the wait. */
export const PATH_RESOLVE_TIMEOUT_MS = 10_000;
const LATE = Symbol("late");

/** Every place the absolute path `file` passes on its way ({@link linkDestination}), and last where it leads,
 *  there or not; null when that cannot be found out; {@link LATE} when `deadline` came first. */
function resolved(file: string, deadline: Promise<typeof LATE>): Promise<string[] | null | typeof LATE> {
  // @decision 55071a06 — never take a path with nothing at it as written: a folder an install has yet to make, or
  // a dangling link, may lead into the worktree. And never judge only where it ends: a link or `..` inside the
  // worktree that leads out again is the repository's to replace.
  const answer = (async (): Promise<string[]> => {
    const there = await fsp.realpath(file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
      return null;
    });
    const passed: string[] = [];
    const led = await linkDestination(file, passed);
    return [...passed, there ?? led];
  })().catch(() => null);
  return Promise.race([answer, deadline]);
}

/** `entry` as cmd.exe reads it: Windows drops the dots and spaces that end a name, in any part of a path. */
const asTheShellReads = (entry: string): string => entry.split(/[\\/]/)
  .map((name) => (name === "." || name === ".." ? name : name.replace(/[. ]+$/, ""))).join("\\");

/** Is `entry` the worktree or inside it, or does it pass through it, as written or once links are resolved? */
async function placeInWorktree(
  entry: string, roots: string[], platform: string, deadline: Promise<typeof LATE>,
): Promise<"inside" | "outside" | "unknown" | "late"> {
  const written = entry.replace(/^\\\\\?\\(?=[a-z]:)/i, "");
  const plain = path.resolve(written);
  // `plain` drops `..` by its spelling, as Windows does; POSIX follows the link before it first
  const forms = [...new Set([
    plain, written, ...(platform === "win32" ? [path.resolve(asTheShellReads(written))] : []),
  ])];
  const ways = await Promise.all(forms.map((form) => resolved(form, deadline)));
  if (ways.includes(LATE)) return "late";
  const places = [...forms, ...ways.flatMap((way) => (Array.isArray(way) ? way : []))];
  // Windows and macOS do not tell `WT` from `wt`
  const fold = (file: string): string => (platform === "linux" ? file : file.toLowerCase());
  const inside = places.some((candidate) => roots.some((root) => {
    const from = path.relative(fold(root), fold(candidate));
    return from !== ".." && !from.startsWith(`..${path.sep}`) && !path.isAbsolute(from);
  }));
  if (inside) return "inside";
  return ways.includes(null) ? "unknown" : "outside";
}

/** Did {@link provisionEnv} leave anything to find a program on? */
function hasSearchPath(env: NodeJS.ProcessEnv, platform: string): boolean {
  return searchPathKeys(env, platform).some((key) => !!env[key]);
}

/**
 * {@link provisionEnv} for one worktree, and the only environment an install or build is started with: `PATH`
 * also loses every entry that is the worktree or lies inside it, whose programs the repository chose, and every
 * entry that could not be told apart from one. `refusal` says why nothing may be started: none is left.
 */
export async function installEnv(
  base: NodeJS.ProcessEnv, worktreePath: string, platform: string = process.platform,
  timeoutMs: number = PATH_RESOLVE_TIMEOUT_MS,
): Promise<{ env: NodeJS.ProcessEnv; refusal: string | null }> {
  const env: NodeJS.ProcessEnv = { ...provisionEnv(base, platform), ...RESTATED_DEFAULTS };
  const [key] = searchPathKeys(env, platform);
  let late = 0;
  if (key !== undefined && env[key]) {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<typeof LATE>((resolve) => { timer = setTimeout(() => resolve(LATE), timeoutMs); });
    const root = path.resolve(worktreePath);
    const realRoot = await resolved(root, deadline);
    const roots = Array.isArray(realRoot) ? [root, realRoot.at(-1)!] : [root];
    // splits what `absoluteSearchPath` already filtered, so a quoted `;` stays inside its entry
    const entries = platform === "win32" ? (env[key].match(/(?:"[^"]*"|[^;"])+/g) ?? []) : env[key].split(":");
    const places = await Promise.all(entries.map((entry) =>
      placeInWorktree(platform === "win32" ? entry.replaceAll("\"", "") : entry, roots, platform, deadline)));
    clearTimeout(timer);
    late = places.filter((place) => place === "late").length;
    env[key] = entries.filter((_, at) => places[at] === "outside").join(platform === "win32" ? ";" : ":");
  }
  if (hasSearchPath(env, platform)) return { env, refusal: null };
  const why = late > 0
    ? `${late} PATH entries could not be resolved within ${timeoutMs}ms and none other is left`
    : "PATH holds no absolute entry";
  return { env, refusal: `${why}, so no program can be found safely` };
}

/**
 * The environment of an install or a build: `base` without the Loom, model-billing and engine-credential
 * names, and without the variables that move a manager's root or writes out of the worktree. yarn takes any
 * setting from `YARN_<NAME>`, so those pass on the same rule as an rc line above the worktree, or when they
 * switch a protection on; `npm_config_*` and `pnpm_config_*` pass but for a closed list
 * (`provision-npm-env.ts`). Registry tokens and proxies pass. `PATH` keeps only its absolute entries, under one
 * spelling: the one Node's spawn would pick (the first in sorted order).
 *
 * @decision ba498d47 — a repository's scripts run here: never pass them a Loom or billing name, never let the
 * `LOOM_PASS_*` hatches apply, and never let a program be looked up in the worktree.
 */
export function provisionEnv(base: NodeJS.ProcessEnv, platform: string = process.platform): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(base).filter(([key, value]) => {
    if (isWithheldFromInstall(key, platform) || !isPassedToInstall(key)) return false;
    if (!/^yarn_/i.test(key)) return true;
    const setting = key.slice("yarn_".length);
    return isHarmlessYarnVariable(setting) || isYarnProtection(setting, value ?? "");
  }));
  const [path, ...others] = searchPathKeys(env, platform);
  if (path !== undefined) env[path] = absoluteSearchPath(env[path] ?? "", platform);
  for (const key of others) delete env[key];
  if (platform === "win32") {
    for (const key of Object.keys(env)) if (key.toUpperCase() === NO_CWD_SEARCH.toUpperCase()) delete env[key];
    env[NO_CWD_SEARCH] = "1";
  }
  return env;
}

import fsp from "node:fs/promises";
import path from "node:path";
import { readBoundedRegularFile } from "../fs-bounded-read.js";
import { gatedReader, PlanStopped, scrub, type Read } from "./provision-reads.js";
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

/**
 * The environment of an install or a build: `base` without the variables that move a manager's root or settings
 * out of the worktree. pnpm takes its workspace from `NPM_CONFIG_WORKSPACE_DIR` over anything it finds, and
 * yarn takes any setting from `YARN_<NAME>`, so those pass on the same rule as an rc line above the worktree.
 */
export function provisionEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([key]) => {
    if (/^npm_config_workspace_dir$/i.test(key)) return false;
    return !/^yarn_/i.test(key) || isHarmlessYarnVariable(key.slice("yarn_".length));
  }));
}

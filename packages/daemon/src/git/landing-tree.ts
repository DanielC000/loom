/**
 * The merge a landing will make, made BESIDE the owner's checkout: the checkout only ever moves to its result.
 *
 * @decision cb762c4b — never run a merge that needs both sides in the owner's checkout: when its checkout step
 * fails, git hard-resets and restores only the edits it can see.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { killableCanonicalRaw } from "./bounded.js";
import { nonInteractiveEnv } from "./writer.js";
import { scratchSquashArgs, type MergeStrategy } from "./merge-args.js";

type GitFactory = Parameters<typeof killableCanonicalRaw>[4];
interface Ctx { repoPath: string; timeoutMs: number; gitFactory?: GitFactory }

/** Who the never-published commit is by, so that preparing it needs no identity of the owner's. */
const PREPARED_IDENTITY = {
  GIT_AUTHOR_NAME: "Loom", GIT_AUTHOR_EMAIL: "loom@localhost",
  GIT_COMMITTER_NAME: "Loom", GIT_COMMITTER_EMAIL: "loom@localhost",
};

/** A throwaway worktree is `<temp>/loom-landing-XXXXXX/wt`; beside it, who made it and an empty hooks folder. */
const PREFIX = "loom-landing-";
const HOLDER_RE = /^loom-landing-[A-Za-z0-9]{6}$/;
const TREE = "wt";
const MARKER = "loom-landing.json";
const NO_HOOKS = "no-hooks";
const SMALL_FILE_BYTES = 4096;

const run = (ctx: Ctx, cwd: string, args: string[], label: string, config?: string[]): Promise<string> =>
  killableCanonicalRaw(cwd, args, ctx.timeoutMs, label, ctx.gitFactory, { ...nonInteractiveEnv(), ...PREPARED_IDENTITY }, undefined, ctx.repoPath, config);

/** A commit of `tree` on `head`, referenced by nothing: what `merge --squash --ff-only` moves the checkout to. */
export async function prepareLandingCommit(ctx: Ctx, tree: string, head: string): Promise<string> {
  return (await run(ctx, ctx.repoPath, ["commit-tree", tree, "-p", head, "-m", "Loom landing (prepared, never published)"], "git commit-tree (landing)")).trim();
}

const same = (a: string, b: string): boolean => {
  const of = (p: string) => { const real = fs.realpathSync.native(p); return process.platform === "win32" ? real.toLowerCase() : real; };
  return of(a) === of(b);
};

/** The text of a small regular file; throws for anything else. */
function smallFile(file: string): string {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > SMALL_FILE_BYTES) throw new Error(`${path.basename(file)} is not a small plain file`);
  return fs.readFileSync(file, "utf8");
}

/** Signal 0 reaches nothing: only ESRCH says there is no such process. */
function gone(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

async function commonDir(ctx: Ctx): Promise<string> {
  return path.resolve(ctx.repoPath, (await run(ctx, ctx.repoPath, ["rev-parse", "--git-common-dir"], "git rev-parse --git-common-dir (landing preview)")).trim());
}

/**
 * The holder of the registered worktree `admin`, when it is provably a throwaway of this repository that a daemon
 * no longer running made: our name, directly in the temp folder, real folders, nothing beside what we put there,
 * and our marker. Anything that cannot be read is not proof.
 */
function deadThrowaway(admin: string, common: string): string | undefined {
  try {
    const tree = path.dirname(path.resolve(smallFile(path.join(admin, "gitdir")).trim()));
    const holder = path.dirname(tree);
    if (path.basename(tree) !== TREE || !HOLDER_RE.test(path.basename(holder)) || !same(path.dirname(holder), path.resolve(os.tmpdir()))) return undefined;
    if (![holder, tree].every((p) => fs.lstatSync(p).isDirectory())) return undefined;
    if (!fs.readdirSync(holder).every((name) => name === TREE || name === MARKER || name === NO_HOOKS)) return undefined;
    const owner = JSON.parse(smallFile(path.join(holder, MARKER))) as { pid?: unknown; common?: unknown };
    if (!Number.isInteger(owner.pid) || (owner.pid as number) <= 0 || !gone(owner.pid as number)) return undefined;
    return typeof owner.common === "string" && same(owner.common, common) ? holder : undefined;
  } catch {
    return undefined;
  }
}

async function removeThrowaway(ctx: Ctx, holder: string, config: string[]): Promise<void> {
  const dir = path.join(holder, TREE);
  try { await run(ctx, ctx.repoPath, ["worktree", "remove", "--force", dir], "git worktree remove (landing preview)", config); }
  catch (e) { console.warn(`[git] could not remove the landing preview worktree ${dir}: ${(e as Error).message}`); }
  try { fs.rmSync(holder, { recursive: true, force: true }); } catch { /* left for the temp dir's own cleanup */ }
}

/** Clear what a killed daemon left of its throwaway worktrees. Never fails the landing. */
async function clearDeadThrowaways(ctx: Ctx, common: string, config: string[]): Promise<void> {
  let admins: string[];
  try { admins = fs.readdirSync(path.join(common, "worktrees")); } catch { return; }
  for (const name of admins) {
    const holder = deadThrowaway(path.join(common, "worktrees", name), common);
    if (holder) await removeThrowaway(ctx, holder, config);
  }
}

/**
 * The merged tree for a git that cannot preview one (older than 2.38): the same squash, with the same pinned
 * config, in a throwaway worktree of `head`. Nothing there is anyone's to lose.
 *
 * @decision cb762c4b — the owner's hooks stay OFF there, and a leftover one is removed only with our marker of a
 * dead process: never by its name or place alone.
 */
export async function mergeInThrowawayTree(ctx: Ctx, head: string, tip: string, strategy: MergeStrategy): Promise<{ tree: string; conflict: boolean; said?: string }> {
  const common = await commonDir(ctx);
  // Resolved: git would read a relative temp folder from the owner's checkout.
  const holder = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), PREFIX));
  const dir = path.join(holder, TREE);
  const hooks = path.join(holder, NO_HOOKS);
  const config = ["-c", `core.hooksPath=${hooks}`];
  try {
    fs.writeFileSync(path.join(holder, MARKER), JSON.stringify({ pid: process.pid, common }));
    fs.mkdirSync(hooks);
    await clearDeadThrowaways(ctx, common, config);
    await run(ctx, ctx.repoPath, ["worktree", "add", "--detach", dir, head], "git worktree add (landing preview)", config);
    let failed: unknown;
    let said = "";
    try { said = await run(ctx, dir, scratchSquashArgs(strategy, tip), "git merge --squash (landing preview)", config); }
    catch (e) { failed = e; }
    if ((await run(ctx, dir, ["ls-files", "--unmerged"], "git ls-files (landing preview)", config)).trim() !== "") return { tree: "", conflict: true };
    if (failed) throw failed;
    return { tree: (await run(ctx, dir, ["write-tree"], "git write-tree (landing preview)", config)).trim(), conflict: false, said };
  } finally {
    await removeThrowaway(ctx, holder, config);
  }
}

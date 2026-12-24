// Shared fixture for the worktree-forward-*.mjs tests (card 6e50f704): real git on temp repos, no claude, no
// daemon. Dynamic-import it after useOwnLoomHome().
import { execFileSync } from "node:child_process";
import { env } from "./_in-progress-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

requireHermeticEnv();

const fixture = await import("./_in-progress-fixture.mjs");
export const { check, failureCount, git, tryGit, noProvision, register, service, confirm, finish, db } = fixture;
const { createWorktree, mergeMainIntoWorktree } = await import("../dist/git/worktrees.js");
export { createWorktree, mergeMainIntoWorktree };

export const put = (dir, file, body) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), body); };
/** The file's bytes, or `null` when it is gone. */
export const read = (dir, file) => { try { return fs.readFileSync(path.join(dir, file), "utf8"); } catch { return null; } };
// No shell between a name and git: on Linux `x$y` would expand.
export const commit = (dir, file, body, msg = "c") => { put(dir, file, body); execFileSync("git", ["add", "-f", "--", file], { cwd: dir, env, stdio: "pipe" }); execFileSync("git", ["commit", "-qm", msg], { cwd: dir, env, stdio: "pipe" }); };
export const ignore = (s, ...patterns) => fs.appendFileSync(path.join(s.repo, ".git", "info", "exclude"), `${patterns.join("\n")}\n`);
export const hook = (s, name, body) => { const p = path.join(s.repo, ".git", "hooks", name); put(s.repo, `.git/hooks/${name}`, `#!/bin/sh\n${body}\n`); fs.chmodSync(p, 0o755); };
export const head = (dir) => git(dir, "rev-parse HEAD");
export const hasMain = (s) => tryGit(s.wt, "merge-base HEAD main") === head(s.repo);
export const advanceMain = (s, file = "b.txt", body = "MAIN-b\n") => commit(s.repo, file, body, "main");

let n = 0;
/** A repo with `a.txt`/`b.txt` on main; `seed` adds more to the first commit. */
export function initRepo(seed) {
  const repo = mkdtempManaged("lm-fwdr-");
  git(repo, "init -qb main");
  git(repo, "config core.autocrlf false");
  git(repo, "config user.name fwd");
  git(repo, "config user.email fwd@loom");
  put(repo, "a.txt", "base-a\n"); put(repo, "b.txt", "base-b\n"); git(repo, "add ."); git(repo, "commit -qm init");
  seed?.(repo);
  return repo;
}
/** One worker worktree off `repo`. `ahead:false` leaves the branch with no commit of its own. */
export async function addWorker(repo, { ahead = true } = {}) {
  const task = `fwd${String(++n).padStart(5, "0")}-aaaa`;
  const first = await createWorktree(repo, "pFWD", task, noProvision);
  const s = { repo, wt: first.worktreePath, task, branch: first.branch };
  if (ahead) commit(s.wt, `w${n}.txt`, "worker\n", "work");
  return s;
}
export const setup = async (opts = {}) => addWorker(initRepo(opts.seed), opts);
/** Respawn onto the retained worktree: the real reuse path. */
export const reuse = (s) => createWorktree(s.repo, "pFWD", s.task, noProvision);

/** A nested repository at `<worktree>/<dir>` holding a file no other repository has. */
export function nestedRepo(s, dir, file = "v.txt", body = "LOCAL-ONLY\n") {
  const at = path.join(s.wt, dir);
  fs.mkdirSync(at, { recursive: true });
  git(at, "init -qb main");
  git(at, "config user.name fwd"); git(at, "config user.email fwd@loom"); git(at, "config core.autocrlf false");
  commit(at, file, body, "nested");
  return at;
}
/** A repo whose first commit records a gitlink at `sub`, its source kept at `<repo>/sub`. */
export function seedSubmodule(repo) {
  const sub = path.join(repo, "sub");
  fs.mkdirSync(sub);
  git(sub, "init -qb main");
  git(sub, "config user.name fwd"); git(sub, "config user.email fwd@loom"); git(sub, "config core.autocrlf false");
  commit(sub, "s.txt", "sub\n", "s");
  git(repo, `update-index --add --cacheinfo 160000,${head(sub)},sub`);
  git(repo, "commit -qm sub");
}
/** main replaces the gitlink `sub` with a regular file. */
export function replaceSubmoduleWithFile(s) {
  git(s.repo, "rm -q --cached sub");
  fs.rmSync(path.join(s.repo, "sub"), { recursive: true, force: true });
  commit(s.repo, "sub", "now-a-file\n", "file");
}

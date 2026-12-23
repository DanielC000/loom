// Shared fixture for the worktree-in-progress-op*.mjs tests (card fba7a773): real git on temp repos, no claude, no
// daemon. Dynamic-import it after useOwnLoomHome(), which it also calls itself before loading dist.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { settleTracked } from "./_settle-tracked.mjs";

useOwnLoomHome("lm-ipf-"); // reuses the importing test's home
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const { createWorktree } = await import("../dist/git/worktrees.js");
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

let failures = 0;
export const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

export const failureCount = () => failures;

export const env ={ ...process.env, GIT_AUTHOR_NAME: "ipo", GIT_AUTHOR_EMAIL: "ipo@loom", GIT_COMMITTER_NAME: "ipo", GIT_COMMITTER_EMAIL: "ipo@loom", GIT_EDITOR: "true" };
export const git = (cwd, args) => execSync(`git ${args}`, { cwd, env, stdio: "pipe" }).toString().trim();
export const tryGit = (cwd, args) => { try { return git(cwd, args); } catch { return undefined; } };
export const put = (dir, file, body) => fs.writeFileSync(path.join(dir, file), body);
export const commit = (dir, file, body, msg) => { put(dir, file, body); git(dir, `add ${file}`); git(dir, `commit -qm ${msg}`); };
export const noProvision = { provision: async () => ({ ok: true }) };
/** The kickoff a respawn would compose from createWorktree's result `r`. */
export const promptFor = (s, r) => composeWorkerStartupPrompt(undefined, "task", s.wt, undefined, r.reusedDirtyWorktree, r.staleBase, undefined, undefined, r.discardedOnRecut, undefined, r.inProgress);

export const gitDirOf = (wt) => git(wt, "rev-parse --absolute-git-dir");
const MARKERS = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "BISECT_LOG"];
/** Everything the card says must survive: file bytes, markers, HEAD and the index. */
export const snapshot = (wt) => JSON.stringify({
  files: ["a.txt", "b.txt"].map((f) => fs.readFileSync(path.join(wt, f), "utf8")),
  markers: MARKERS.filter((m) => fs.existsSync(path.join(gitDirOf(wt), m))),
  head: git(wt, "rev-parse HEAD"),
  status: git(wt, "status --porcelain"),
});
export const resolveA = (wt) => put(wt, "a.txt", "RESOLVED-a\n");

let n = 0;
function initRepo() {
  const repo = mkdtempManaged("lm-ipor-");
  git(repo, "init -qb main");
  git(repo, "config core.autocrlf false");
  git(repo, "config user.name ipo");
  git(repo, "config user.email ipo@loom");
  return repo;
}
const nextTask = () => `ipo${String(++n).padStart(5, "0")}-aaaa`;

/** A worker worktree on loom/<key> behind main. `ahead:false` leaves the branch with no commit of its own. */
export async function setup({ ahead = true } = {}) {
  const repo = initRepo();
  put(repo, "a.txt", "base\n"); put(repo, "b.txt", "base\n"); git(repo, "add ."); git(repo, "commit -qm init");
  const task = nextTask();
  const first = await createWorktree(repo, "pIPO", task, noProvision);
  const wt = first.worktreePath;
  if (ahead) { commit(wt, "a.txt", "worker-a\n", "wa"); commit(wt, "b.txt", "worker-b\n", "wb"); }
  git(repo, "checkout -qb side"); commit(repo, "a.txt", "side-a\n", "sa"); commit(repo, "a.txt", "side-a2\n", "sa2"); git(repo, "checkout -q main");
  commit(repo, "a.txt", "main-a\n", "ma"); commit(repo, "b.txt", "main-b\n", "mb");
  return { repo, wt, task, branch: first.branch };
}

/** A repo with one worker worktree per file name, each holding one commit of its own, main not moved. */
export async function cleanRepo(files, projectId = "pIPO") {
  const repo = initRepo();
  put(repo, "a.txt", "base\n"); git(repo, "add ."); git(repo, "commit -qm init");
  const workers = [];
  for (const file of files) {
    const task = nextTask();
    const first = await createWorktree(repo, projectId, task, noProvision);
    commit(first.worktreePath, file, `${file}\n`, "work");
    workers.push({ repo, wt: first.worktreePath, task, branch: first.branch });
  }
  return workers;
}

/** Pause a rebase and commit on the detached HEAD; `git status` stays clean. Returns what must survive. */
export function pauseRebaseWithCommit(wt) {
  tryGit(wt, "rebase --exec false HEAD~1");
  commit(wt, "d.txt", "detached\n", "det");
  return { head: git(wt, "rev-parse HEAD"), marker: path.join(gitDirOf(wt), "rebase-merge") };
}
export const survived = (wt, kept) => fs.existsSync(kept.marker) && fs.existsSync(path.join(wt, "d.txt")) && git(wt, "rev-parse HEAD") === kept.head;

export const now = new Date().toISOString();
export const db = new Db();
let c = 0;
/** A project, a live manager and an exited worker on `s`'s worktree. A spawn path needs the project id the worktree was cut under. */
export function register(s, orchestration, workerFields = {}, projectId = undefined) {
  const k = `ipo-${++c}`;
  const ids = { mgr: `m-${k}`, worker: `w-${k}`, project: projectId ?? `p-${k}` };
  db.insertProject({ id: ids.project, name: "IPO", repoPath: s.repo, vaultPath: s.repo, config: { orchestration }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `am-${k}`, projectId: ids.project, name: "t", startupPrompt: "", position: 0 });
  db.insertAgent({ id: `aw-${k}`, projectId: ids.project, name: "t", startupPrompt: "", position: 1 });
  db.insertSession({ id: ids.mgr, projectId: ids.project, agentId: `am-${k}`, engineSessionId: null, title: null, cwd: s.repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  db.insertTask({ id: s.task, projectId: ids.project, title: "test(git): ipo", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  db.insertSession({ id: ids.worker, projectId: ids.project, agentId: `aw-${k}`, engineSessionId: null, title: null, cwd: s.wt, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: ids.mgr, taskId: s.task, worktreePath: s.wt, branch: s.branch, ...workerFields });
  return ids;
}
const pty = { stop() {}, isAlive() { return false; }, enqueueStdin() { return { delivered: true }; }, getPid() { return undefined; } };
export const service = (over) => new SessionService(db, pty, new OrchestrationControl(), { syncAttachBudgetMs: 60_000, reapWorktreeProcesses: async () => ({ killedPids: [] }), ...over });
export const confirm = async (sessions, ids, force) => (await settleTracked(() => sessions.confirmWorkerMergeTracked(ids.mgr, ids.worker, force), { label: "confirm" })).value;

/** Print the verdict and exit with it. */
export function finish() {
  db.close();
  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

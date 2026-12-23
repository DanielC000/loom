import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 75336269 — worker_merge_confirm on an EXITED worker whose dir is a killed `git worktree add`'s residue
// (admin record `locked initializing`) is refused BEFORE the union-merge and the gate would run in it. Companion of
// worktree-reuse-refuses-initializing-residue.mjs (resume / unpark / boot / recycle + the reader's own unit legs).
//   (A) residue: `merged:false`, `worktreeReuseRefused:"worktree-initializing-residue"`, the dir/branch/main untouched, a
//       `merge_rejected` event with the typed kind, NEVER cached (a re-confirm mints a fresh op and refuses again);
//   (B) unreadable lock state (a directory where `locked` should be): the TRANSIENT kind; once it clears, the SAME
//       worker confirms and lands (a transient failure never refuses a healthy merge forever);
//   (C) a link escaping the repo's admin root: `worktree-link-invalid`;
// The controls (a healthy and a human-locked worktree both land through the same call) are in
// worktree-reuse-merge-confirm-controls.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup, useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("wrirmc-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=wrirmc@loom -c user.name=wrirmc";
const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
const now = new Date().toISOString();
const PASS_GATE = process.platform === "win32" ? "node -e \"process.exit(0)\"" : "true";
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {}, getPid() { return undefined; } };
const adminOf = (wt) => fs.readFileSync(path.join(wt, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();

async function buildFixture(label) {
  const sfx = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const projId = `wrirmc-proj-${sfx}`, agentId = `wrirmc-agent-${sfx}`, taskId = `wrirmc-task-${sfx}`;
  const mgrId = `wrirmc-mgr-${sfx}`, workerId = `wrirmc-wkr-${sfx}`;
  const repo = path.join(os.tmpdir(), `wrirmc-repo-${sfx}`);
  fs.mkdirSync(repo, { recursive: true });
  registerForCleanup(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "# wrirmc\n");
  fs.writeFileSync(path.join(repo, "other.txt"), "other\n");
  execSync(`git init -q && git config user.email wrirmc@loom && git config user.name wrirmc`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);
  const db = new Db();
  const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: async () => ({ killedPids: [] }), gitOpMs: 5_000, syncAttachBudgetMs: 60_000 });
  const { worktreePath, branch } = await createWorktree(repo, projId, taskId);
  registerForCleanup(worktreePath);
  fs.writeFileSync(path.join(worktreePath, "feat.txt"), "feature work\n");
  commitAll(worktreePath, "feat: add feature", GIT_ID);
  db.insertProject({ id: projId, name: "WRIRMC", repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: PASS_GATE } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
  db.insertTask({ id: taskId, projectId: projId, title: "WRIRMC-TASK", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  db.insertSession({ id: mgrId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  db.insertSession({ id: workerId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId, worktreePath, branch });
  return { db, sessions, repo, projId, taskId, mgrId, workerId, worktreePath, branch };
}
/** The killed-add shape on a real worktree: git's own `initializing` lock, a leftover admin index.lock. */
const makeResidue = (wt) => { const a = adminOf(wt); fs.writeFileSync(path.join(a, "locked"), "initializing\n"); fs.writeFileSync(path.join(a, "index.lock"), ""); };
const treeOf = (dir) => fs.readdirSync(dir).sort().join(",");

const dbs = [];
try {
  // (A) residue — refused before the union-merge / gate; never cached
  {
    const f = await buildFixture("A");
    dbs.push(f.db);
    makeResidue(f.worktreePath);
    const headBefore = git(f.repo, "rev-parse HEAD");
    const branchTip = git(f.repo, `rev-parse ${f.branch}`);
    const treeBefore = treeOf(f.worktreePath);
    const r1 = await f.sessions.confirmWorkerMergeTracked(f.mgrId, f.workerId);
    check("(A) settles ok:true (the refusal is a RESULT)", r1.settled === true && r1.ok === true);
    check("(A) merged:false with the TYPED kind", r1.ok && r1.value.merged === false && r1.value.worktreeReuseRefused === "worktree-initializing-residue");
    check("(A) the text names the dir and the re-dispatch remedy", r1.ok && (r1.value?.detailText ?? "").includes(f.worktreePath) && /worker_spawn/.test(r1.value?.detailText ?? "") && /never ran/.test(r1.value?.detailText ?? ""));
    check("(A) main HEAD, the branch tip and the dir listing are unchanged (no union-merge ran in it)", git(f.repo, "rev-parse HEAD") === headBefore && git(f.repo, `rev-parse ${f.branch}`) === branchTip && treeOf(f.worktreePath) === treeBefore);
    check("(A) the admin lock is untouched (this reuser never heals or sets aside)", fs.readFileSync(path.join(adminOf(f.worktreePath), "locked"), "utf8").trim() === "initializing");
    check("(A) task stays in_progress", f.db.getTask(f.taskId)?.columnKey === "in_progress");
    const rej = f.db.listEventsForWorker(f.workerId).filter((e) => e.kind === "merge_rejected" && e.detail?.reason === "worktree_reuse_refused");
    check("(A) a merge_rejected event carries the typed kind", rej.length === 1 && rej[0]?.detail?.kind === "worktree-initializing-residue");
    const r2 = await f.sessions.confirmWorkerMergeTracked(f.mgrId, f.workerId);
    check("(A) a re-confirm is NOT served from a cache (fresh op, no cacheHit) and refuses again", r2.ok && r2.cacheHit === undefined && r2.value?.opId !== r1.value?.opId && r2.value?.worktreeReuseRefused === "worktree-initializing-residue");
  }

  // (B) unreadable lock state — transient, self-healing
  {
    const f = await buildFixture("B");
    dbs.push(f.db);
    const lock = path.join(adminOf(f.worktreePath), "locked");
    fs.mkdirSync(lock); // a directory where the lock file should be: unreadable
    const r1 = await f.sessions.confirmWorkerMergeTracked(f.mgrId, f.workerId);
    check("(B) refused with the TRANSIENT kind", r1.ok && r1.value.merged === false && r1.value.worktreeReuseRefused === "worktree-lock-state-unreadable" && /transient: retry/.test(r1.value.detailText) && !/repeats until/.test(r1.value.detailText));
    fs.rmSync(lock, { recursive: true });
    const r2 = await f.sessions.confirmWorkerMergeTracked(f.mgrId, f.workerId);
    check("(B) once the condition clears the SAME worker lands (never refused forever)", r2.ok && r2.value.merged === true && r2.value.worktreeReuseRefused === undefined);
  }

  // (C) the worker-writable `.git` link cannot hide a residue: repointed outside the repo, or removed, the TRUSTED admin entry still refuses
  {
    const f = await buildFixture("C");
    dbs.push(f.db);
    makeResidue(f.worktreePath);
    const outside = mkdtempManaged("wrirmc-outside-");
    const link = path.join(f.worktreePath, ".git");
    fs.rmSync(link); fs.writeFileSync(link, `gitdir: ${outside}\n`);
    const r1 = await f.sessions.confirmWorkerMergeTracked(f.mgrId, f.workerId);
    check("(C) a link repointed OUTSIDE the repo still refuses the residue (the verdict comes from the trusted admin entry)", r1.ok && r1.value.merged === false && r1.value.worktreeReuseRefused === "worktree-initializing-residue");
    fs.rmSync(link);
    const r2 = await f.sessions.confirmWorkerMergeTracked(f.mgrId, f.workerId);
    check("(C) a MISSING link still refuses it too", r2.ok && r2.value.merged === false && r2.value.worktreeReuseRefused === "worktree-initializing-residue");
  }
} finally {
  for (const d of dbs) { try { d.close(); } catch { /* best-effort */ } }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

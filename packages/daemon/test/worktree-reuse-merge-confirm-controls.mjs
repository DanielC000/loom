import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 75336269 — CONTROLS for worktree-reuse-refuses-initializing-residue-merge-confirm.mjs: the same
// `worker_merge_confirm` call on an exited worker still LANDS when its worktree is healthy, and when it carries a
// HUMAN's lock (any reason but git's own `initializing`). Split from that file so the refusal legs (the ones that go
// RED without the check) stay fast enough to prove with negative-control.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("wrirmcc-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=wrirmc@loom -c user.name=wrirmc";
const now = new Date().toISOString();
const PASS_GATE = process.platform === "win32" ? "node -e \"process.exit(0)\"" : "true";
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {}, getPid() { return undefined; } };
const adminOf = (wt) => fs.readFileSync(path.join(wt, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();

async function buildFixture(label) {
  const sfx = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const projId = `wrirmcc-proj-${sfx}`, agentId = `wrirmcc-agent-${sfx}`, taskId = `wrirmcc-task-${sfx}`;
  const mgrId = `wrirmcc-mgr-${sfx}`, workerId = `wrirmcc-wkr-${sfx}`;
  const repo = path.join(os.tmpdir(), `wrirmcc-repo-${sfx}`);
  fs.mkdirSync(repo, { recursive: true });
  registerForCleanup(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "# wrirmcc\n");
  execSync(`git init -q && git config user.email wrirmc@loom && git config user.name wrirmc`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);
  const db = new Db();
  const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: async () => ({ killedPids: [] }), gitOpMs: 5_000, syncAttachBudgetMs: 60_000 });
  const { worktreePath, branch } = await createWorktree(repo, projId, taskId);
  registerForCleanup(worktreePath);
  fs.writeFileSync(path.join(worktreePath, "feat.txt"), "feature work\n");
  commitAll(worktreePath, "feat: add feature", GIT_ID);
  db.insertProject({ id: projId, name: "WRIRMCC", repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: PASS_GATE } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
  db.insertTask({ id: taskId, projectId: projId, title: "WRIRMCC-TASK", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  db.insertSession({ id: mgrId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  db.insertSession({ id: workerId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId, worktreePath, branch });
  return { db, sessions, mgrId, workerId, worktreePath };
}

const dbs = [];
try {
  const f = await buildFixture("D1");
  dbs.push(f.db);
  const r = await f.sessions.confirmWorkerMergeTracked(f.mgrId, f.workerId);
  check("(D control) a healthy worktree confirms and lands", r.ok && r.value.merged === true && r.value.worktreeReuseRefused === undefined);
  const g = await buildFixture("D2");
  dbs.push(g.db);
  fs.writeFileSync(path.join(adminOf(g.worktreePath), "locked"), "kept for a human\n");
  const r2 = await g.sessions.confirmWorkerMergeTracked(g.mgrId, g.workerId);
  check("(D control) a human-locked worktree is not mistaken for residue and lands", r2.ok && r2.value.merged === true && r2.value.worktreeReuseRefused === undefined);
} finally {
  for (const d of dbs) { try { d.close(); } catch { /* best-effort */ } }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5d392e49: recycleWorker captured `managerSessionId` as a parameter and stamped the fresh successor worker's
// parentSessionId from it AFTER up to three awaits (predecessor exit poll, verifyRootDeadOrForceKill,
// retireSiblingSessionsForTask). A manager recycle completing in that window left the row under the RETIRED manager:
// invisible to the successor's worker_list (exact-parent query) and uncounted in its cap.
//
// DETERMINISTIC + CLAUDE-FREE: a REAL Db + SessionService, a FAKE pty (createSeamHost), a real temp git repo behind
// createWorktree. The manager recycle is interleaved at recycleWorker's LAST await (retireSiblingSessionsForTask),
// which is after every await that precedes the insert.
//
// Proves:
//   (A) a REAL recycleManager completing in the window: the new worker is parented to the SUCCESSOR, listed and
//       counted there, its recycle_complete event is filed under the successor, and a cap-queue entry queued under the
//       successor is DRAINED by recycleWorker's final drain (the owner drain).
//   (B) a HALTED manager recycle (predecessor stays the owner): the row stays on the predecessor.
//   (C) a 3-generation chain P -> Q -> R: the row goes to the head R.
//   (D) control: no recycle, the row is parented to the caller.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, registerForCleanup } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("loom-wrsm-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree, removeWorktree } = await import("../dist/git/worktrees.js");

const GIT_ID = "-c user.email=wrsm@loom -c user.name=wrsm";
const repo = path.join(os.tmpdir(), `loom-wrsm-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
registerForCleanup(repo);
fs.writeFileSync(path.join(repo, "README.md"), "# wrsm\n");
execSync(`git init -q && git config user.email wrsm@loom && git config user.name wrsm`, { cwd: repo });
commitAll(repo, "init", GIT_ID);

const now = new Date().toISOString();
const db = new Db();
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const host = new (createSeamHost(PtyHost))(events);
const svc = new SessionService(db, host, new OrchestrationControl(), { reapWorktreeProcesses: async () => ({ killedPids: [] }) });

const P = "pWrsm";
db.insertProject({ id: P, name: "Wrsm", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 3 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: P, name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: P, name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
const mkManager = (id) => db.insertSession({ id, projectId: P, agentId: "agentMgr", engineSessionId: `eng-${id}`, title: null,
  cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });

const worktrees = [];
// A live worker with a real worktree + a fake live pty, parented to `mgrId`, on its own task.
const mkWorker = async (workerId, mgrId, taskId) => {
  const { worktreePath, branch } = await createWorktree(repo, P, taskId);
  worktrees.push(worktreePath);
  db.insertTask({ id: taskId, projectId: P, title: `task ${taskId}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  db.insertSession({ id: workerId, projectId: P, agentId: "agentDev", engineSessionId: null, title: null, cwd: worktreePath, processState: "live",
    resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId, worktreePath, branch });
  host.spawn({ sessionId: workerId, cwd: worktreePath, permission: "default", geometry: { cols: 80, rows: 24 }, role: "worker" });
};

// The same two calls recycleManager makes back-to-back (link the successor, then reparent); `halt` makes one step
// fail permanently, which is what makes recycleManager HALT (files recycle_ownership_transfer_failed).
const recycleNow = (oldId, freshId, { halt = false } = {}) => {
  db.insertRecycleSuccessor({ id: freshId, projectId: P, agentId: "agentMgr", engineSessionId: null, title: null, cwd: repo,
    processState: "starting", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: "manager", gen: 1, recycledFrom: oldId }, oldId);
  db.setProcessState(freshId, "live");
  const orig = Db.prototype.reparentWakes;
  if (halt) Db.prototype.reparentWakes = function () { throw new Error("injected permanent failure"); };
  let res;
  try { res = svc.attemptManagerOwnershipTransfer(oldId, freshId); } finally { Db.prototype.reparentWakes = orig; }
  if (halt) {
    db.appendEvent({ id: `halt-${freshId}`, ts: new Date().toISOString(), managerSessionId: freshId, workerSessionId: oldId,
      kind: "recycle_ownership_transfer_failed", detail: { recycledFrom: oldId, gen: 1, failedSteps: res.failedSteps } });
    db.clearRecycleSettlePending(oldId);
  }
  return res;
};

// Run `fn` inside recycleWorker's await window: after its LAST await (the sibling sweep), before the insert.
const inWindow = (fn) => {
  const original = svc.retireSiblingSessionsForTask.bind(svc);
  svc.retireSiblingSessionsForTask = async (taskId, keepId) => {
    svc.retireSiblingSessionsForTask = original;
    const r = await original(taskId, keepId);
    await fn();
    return r;
  };
};

try {
  // ===================== (A) a REAL recycleManager completes in the window =====================
  mkManager("mgrA");
  await mkWorker("wA", "mgrA", "taskA");
  let succA = null;
  inWindow(async () => {
    succA = await svc.recycleManager("mgrA", "continuation for the real recycle");
    // A cap-queue entry under the SUCCESSOR: only an owner drain can fire it (the original id's queue is empty).
    svc.capQueue.record(succA.id, "agentDev", null, "queued taskless kickoff");
  });
  const freshA = await svc.recycleWorker("mgrA", "wA", "handoff A");
  check("(A) setup: the real recycleManager ran inside the window", !!succA && db.hasSuccessor("mgrA"));
  check("(A) the recycled worker is parented to the SUCCESSOR manager, not the retired one", db.getSession(freshA.id)?.parentSessionId === succA.id);
  check("(A) db.listWorkers(successor) lists it (live)", db.listWorkers(succA.id).some((w) => w.id === freshA.id && w.processState === "live"));
  check("(A) the retired manager lists no live worker", db.listWorkers("mgrA").filter((w) => w.processState === "live").length === 0);
  check("(A) the recycle_complete event is filed under the successor",
    db.listEventsForWorker(freshA.id).some((e) => e.kind === "recycle_complete" && e.managerSessionId === succA.id));
  // The owner drain: the successor's queued entry fires once recycleWorker's finally runs.
  let drained = true;
  try { await waitUntil(() => svc.listCapQueuedSpawns(succA.id).length === 0 && db.listWorkers(succA.id).filter((w) => w.processState === "live").length === 2, { timeoutMs: 20000, label: "owner drain fired the successor's queued entry" }); }
  catch { drained = false; }
  check("(A) the cap-queue entry queued under the successor was DRAINED by the owner drain (a 2nd live worker exists)", drained);
  for (const w of db.listWorkers(succA.id)) if (w.worktreePath) worktrees.push(w.worktreePath);
  check("(A) the successor's capacity counts both live workers (live 2)", svc.getWorkerCapacity(succA.id).live === 2);

  // ===================== (B) a HALTED manager recycle: the predecessor stays the owner =====================
  mkManager("mgrB");
  await mkWorker("wB", "mgrB", "taskB");
  inWindow(() => { recycleNow("mgrB", "mgrB2", { halt: true }); });
  const freshB = await svc.recycleWorker("mgrB", "wB", "handoff B");
  check("(B) setup: the halted recycle ran", db.hasSuccessor("mgrB"));
  check("(B) the row STAYS on the halted predecessor", db.getSession(freshB.id)?.parentSessionId === "mgrB");

  // ===================== (C) a 3-generation chain P -> Q -> R =====================
  mkManager("mgrP");
  await mkWorker("wP", "mgrP", "taskP");
  inWindow(() => { recycleNow("mgrP", "mgrQ"); recycleNow("mgrQ", "mgrR"); });
  const freshC = await svc.recycleWorker("mgrP", "wP", "handoff P");
  check("(C) the row is parented to the head of the chain (R), not the retired caller (P) nor the superseded middle (Q)",
    db.getSession(freshC.id)?.parentSessionId === "mgrR");
  check("(C) R's capacity counts it", svc.getWorkerCapacity("mgrR").live === 1);

  // ===================== (D) control: no recycle =====================
  mkManager("mgrD");
  await mkWorker("wD", "mgrD", "taskD");
  const freshD = await svc.recycleWorker("mgrD", "wD", "handoff D");
  check("(D) with no manager recycle the row is parented to the caller", db.getSession(freshD.id)?.parentSessionId === "mgrD");
} finally {
  for (const wt of [...new Set(worktrees.filter(Boolean))]) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

db.close(); // free the WAL handle before removing the temp dir (Windows)
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(failures === 0
  ? "\n✅ ALL PASS — a recycled worker settling across a manager recycle is parented to the successor (listed, counted, event + drain under the owner); a halted recycle keeps it on the predecessor."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

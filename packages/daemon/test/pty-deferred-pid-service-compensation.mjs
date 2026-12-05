import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Service-level consequences of node-pty >= 1.2's deferred win32 pid (the pid is not known right after spawn()):
//
//  A. recycleWorker FAILS CLOSED when the predecessor's pid is unknown and it is still alive after the hard
//     stop poll — it must REFUSE (throw + recycle_failed), never proceed as "dead" without the OS-level verify.
//     Negative control: the same recycle with the predecessor genuinely gone (isAlive false) proceeds.
//  B. an ASYNC spawn failure (the fresh pty exits with spawnFailed:true, no pid ever reported) runs the same
//     compensation a synchronous spawn throw runs: the companion in-place recycle restores the previous engine
//     id + resumability; a worker successor's row is exited, its slot freed, and no spawn mutex is left held.
//     Negative control: an ordinary exit (no spawnFailed) does NOT run the restore.
//
// Hermetic: temp LOOM_HOME + sandboxed HOME, real Db + SessionService against seam hosts, real temp git repo.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-dps-${Date.now().toString(36)}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_GRACEFUL_GAP_MS = "50";
process.env.LOOM_GRACEFUL_RETRY_MS = "150";
process.env.LOOM_GRACEFUL_KILL_MS = "300";

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree, removeWorktree } = await import("../dist/git/worktrees.js");

const repo = path.join(os.tmpdir(), `loom-dps-repo-${Date.now().toString(36)}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# pty-deferred-pid-service-compensation\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=dps@loom -c user.name=dps");

const now = new Date().toISOString();
const db = new Db();
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};

// Worker host: stop() is controllable, and getPid is always unknown (deferred pid never arrived).
class WorkerHost extends createSeamHost(PtyHost) {
  gone = new Set(); stubborn = new Set();
  stop(id) { if (!this.stubborn.has(id)) this.gone.add(id); }
  isAlive(id) { return !this.gone.has(id); }
  getPid() { return undefined; }
}
const workerHost = new WorkerHost(events);
const wsvc = new SessionService(db, workerHost, new OrchestrationControl());

db.insertProject({ id: "pD", name: "D", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 2 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pD", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pD", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
db.insertSession({ id: "mgrD", projectId: "pD", agentId: "agentMgr", engineSessionId: null, title: null,
  cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
const taskId = "taskD1";
db.insertTask({ id: taskId, projectId: "pD", title: "task D1", body: "", columnKey: "in_progress", position: 1, priority: "p2", createdAt: now, updatedAt: now });
const { worktreePath } = await createWorktree(repo, "pD", taskId);

const mkWorker = (id) => db.insertSession({ id, projectId: "pD", agentId: "agentDev", engineSessionId: `eng-${id}`, title: null,
  cwd: worktreePath, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role: "worker", parentSessionId: "mgrD", taskId, worktreePath, branch: `loom/${id}` });

try {
  // ===== A. unknown predecessor pid + still alive after the stop poll => REFUSE
  {
    mkWorker("oldStubborn");
    workerHost.stubborn.add("oldStubborn"); // stop() does nothing; isAlive stays true for the whole poll
    let err = null;
    try { await wsvc.recycleWorker("mgrD", "oldStubborn", "handoff"); } catch (e) { err = e; }
    check("A1 recycle of a still-alive predecessor with an UNKNOWN pid is REFUSED (fail closed)", err !== null && /could not be confirmed dead/.test(String(err.message)));
    check("A2 a recycle_failed event was recorded", db.listEventsForSession("mgrD").some((e) => e.kind === "recycle_failed" && e.workerSessionId === "oldStubborn"));
    check("A3 no successor row was minted", !db.hasSuccessor("oldStubborn"));
    check("A4 the spawn mutex was released by the refusal", wsvc.inFlightSpawnTaskIds.has(taskId) === false);
  }
  // A negative control: the predecessor IS gone (isAlive false) with no pid => proceeds as before.
  {
    db.setProcessState("oldStubborn", "exited"); // free the task's live-worker claim for the control below
    mkWorker("oldGone");
    const fresh = await wsvc.recycleWorker("mgrD", "oldGone", "handoff");
    check("A5 (control) a predecessor that is genuinely gone recycles fine with no pid", !!fresh && fresh.processState === "live");

    // ===== B. the successor's spawn fails ASYNCHRONOUSLY (exit with spawnFailed, no pid) =====
    check("B1 before the async failure the successor is live and holds a worker slot", db.getSession(fresh.id)?.processState === "live" && db.listWorkers("mgrD").some((w) => w.id === fresh.id));
    wsvc.onPtyExit(fresh.id, { spawnFailed: true, code: -1 });
    const after = db.getSession(fresh.id);
    check("B2 the successor row is exited", after?.processState === "exited");
    check("B3 its last error names the failed spawn", /spawn failed before it could start/.test(after?.lastError ?? ""));
    check("B4 its slot is freed (no live worker counted for the successor)", !db.listWorkers("mgrD").some((w) => w.id === fresh.id && w.processState === "live"));
    check("B5 no spawn mutex / task claim is left held", wsvc.inFlightSpawnTaskIds.has(taskId) === false);
  }

  // ===== B'. companion in-place recycle: async spawn failure restores the previous engine id
  {
    class CompanionHost extends createSeamHost(PtyHost) {}
    const chost = new CompanionHost({ ...events, onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); const row = db.getSession(id); if (row && row.role !== "run") csvc.archiveOnExit(row); } });
    const csvc = new SessionService(db, chost, new OrchestrationControl());
    const profileId = randomUUID();
    db.insertProfile({ id: profileId, name: "Companion", role: "assistant", description: "", allowDelta: [], skills: null, model: null, icon: null,
      browserTesting: false, documentConversion: false, restrictedTools: false, noCommit: false, connections: [], capabilities: [] });
    const agentId = randomUUID();
    db.insertAgent({ id: agentId, projectId: "pD", name: "Juno", startupPrompt: "You are Juno.", position: 2, profileId, endpoint: false, ioSchema: null });
    const mkCompanion = (sid, eng) => {
      db.insertSession({ id: sid, projectId: "pD", agentId, engineSessionId: eng, title: null, cwd: repo,
        processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null,
        role: "assistant", browserTesting: false, documentConversion: false, restrictedTools: false, noCommit: false, skills: null, connections: [], capabilities: [] });
      chost.spawn({ sessionId: sid, cwd: repo, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, resumeId: eng, role: "assistant", capabilities: [], skills: null });
      db.setContextExhausted(sid, new Date().toISOString(), "Prompt is too long"); // recycleCompanion only recovers an exhausted companion
    };

    mkCompanion("cmpFail", "eng-old-fail");
    const res = await csvc.recycleCompanion("cmpFail");
    check("B6 the companion recycle itself succeeded (fresh engine spawned, engine id detached)", !!res && db.getSession("cmpFail")?.engineSessionId == null);
    csvc.onPtyExit("cmpFail", { spawnFailed: true, code: -1 });
    const rowF = db.getSession("cmpFail");
    check("B7 async spawnFailed RESTORES the previous engine id", rowF?.engineSessionId === "eng-old-fail");
    check("B8 ... and its resumability", rowF?.resumability === "resumable");
    check("B9 ... and the row is exited with the spawn-failed error", rowF?.processState === "exited" && /spawn failed before it could start/.test(rowF?.lastError ?? ""));

    // negative control: an ordinary (non-spawnFailed) exit of a recycled companion must NOT run the restore.
    mkCompanion("cmpOk", "eng-old-ok");
    await csvc.recycleCompanion("cmpOk");
    csvc.onPtyExit("cmpOk", { spawnFailed: false, code: 0 });
    check("B10 (control) an ordinary exit does NOT restore the previous engine id", db.getSession("cmpOk")?.engineSessionId == null);
  }
} finally {
  try { await removeWorktree(repo, worktreePath); } catch { /* best-effort */ }
  db.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);

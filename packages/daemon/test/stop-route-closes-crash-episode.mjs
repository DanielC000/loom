import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision 586507f1 — REST `/stop` of a non-worker closes its open crash-recovery episode via the SAME
// `recordIntendedStop` chokepoint as `stopSession` (`SessionService.recordHumanStop`).
// Before: a dead manager's stop never reached onExit, so the watcher kept resuming a session a human stopped.
//
// Real Fastify app (buildServer) + REAL Db + REAL SessionService + fake-pty PtyHost, driven by app.inject()
// (no bound port), plus a real CrashRecoveryWatcher with a recording resume stub on the SAME db.
//   (1) DEAD manager mid-episode: route stop files session_recovered{reason:"intended-stop"} exactly ONCE and
//       the watcher tick does NOT resume it — while an identical un-stopped dead manager (control) IS resumed.
//   (2) LIVE manager mid-episode: one close; a second stop files no second one (no double close).
//   (3) WORKER: one worker_retired + one close (unchanged worker path).
//   (4) no open episode: a stop files nothing.
// HERMETIC — no claude, no network, no git.
// Run: build first, then node test/stop-route-closes-crash-episode.mjs
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

const TMP = mkdtempManaged("loom-stopep-");
process.env.LOOM_HOME = TMP;
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { CrashRecoveryWatcher } = await import("../dist/orchestration/crash-recovery-watcher.js");
const { buildServer } = await import("../dist/gateway/server.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const exitCbs = new Map();
class TestPtyHost extends PtyHost {
  sweepOrphanedDescendants(_rootPid) {}
  createPty(opts) {
    return {
      pid: 4242,
      write: () => {},
      onData: () => ({ dispose() {} }),
      onExit(cb) { exitCbs.set(opts.sessionId, cb); return { dispose() {} }; },
      kill() { const cb = exitCbs.get(opts.sessionId); if (cb) cb({ exitCode: 0 }); },
      resize: () => {},
      writes: [],
    };
  }
  reapExitedDescendants(_rootPid) {} async probeRootSurvival(_rootPid, _sessionId) { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow(_pid) { return null; }
}

const db = new Db(path.join(TMP, "loom.db"));
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onContextStats() {}, onRateLimited() {}, onBusy(id, busy) { db.setBusy(id, busy); },
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const host = new TestPtyHost(events);
const control = new OrchestrationControl();
const sessions = new SessionService(db, host, control);

const now = new Date().toISOString();
const P = "stopep-p";
const repoDir = path.join(TMP, "repo");
fs.mkdirSync(repoDir, { recursive: true });
db.insertProject({ id: P, name: P, repoPath: repoDir, vaultPath: repoDir, config: {}, createdAt: now, archivedAt: null });
const agentId = `${P}-agent`;
db.insertAgent({ id: agentId, projectId: P, name: "Agent", startupPrompt: "", position: 0 });

const insert = (id, role, processState, parentSessionId = null) => db.insertSession({
  id, projectId: P, agentId, engineSessionId: `eng-${id}`, title: null, cwd: repoDir,
  processState, resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
  lastError: null, role, parentSessionId,
});
const spawnLive = (id, role, parent = null) => {
  insert(id, role, "live", parent);
  host.spawn({ sessionId: id, cwd: repoDir, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
};
const openEpisode = (id) => {
  const s = db.getSession(id);
  db.appendEvent({
    id: randomUUID(), ts: new Date().toISOString(),
    managerSessionId: s.parentSessionId ?? id, workerSessionId: id, taskId: null,
    kind: "session_died", detail: { role: s.role },
  });
};
const evs = (id, kind) => db.listEventsForWorker(id).filter((e) => e.kind === kind);
const closes = (id) => evs(id, "session_recovered").filter((e) => e.detail?.reason === "intended-stop");

const resumes = [];
const watcher = new CrashRecoveryWatcher({
  db, control, pty: { enqueueStdin: () => ({ delivered: true }) },
  resume: (id) => { resumes.push(id); db.setProcessState(id, "live"); return true; },
  stabilityMs: 120_000, enqueueDurableNudge: () => {},
});

const stub = {};
const app = await buildServer({
  db, pty: host, sessions, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub,
  userAuditMcp: stub, setupMcp: stub, operatorMcp: stub, runMcp: stub, control: stub, usageStatus: stub,
  requestShutdown: () => {},
});
const stop = (id) => app.inject({ method: "POST", url: `/api/sessions/${id}/stop`, payload: { mode: "hard" } });

try {
  // ==================== (1) DEAD manager mid-episode ====================
  {
    insert("ep-dead", "manager", "exited"); openEpisode("ep-dead");
    insert("ep-ctl", "manager", "exited"); openEpisode("ep-ctl"); // control: identical, never stopped
    const r = await stop("ep-dead");
    check("(1) 200 OK for a stop of an already-dead manager", r.statusCode === 200);
    check("(1) exactly ONE session_recovered{reason:intended-stop} filed", closes("ep-dead").length === 1);
    watcher.tick(new Date(Date.now() + 5_000));
    check("(1) the watcher did NOT resume the stopped manager", !resumes.includes("ep-dead") && evs("ep-dead", "session_resume_attempt").length === 0);
    check("(1 control) the identical un-stopped dead manager IS resumed (the tick can see an open episode)", resumes.includes("ep-ctl"));
  }

  // ==================== (2) LIVE manager mid-episode: no double close ====================
  {
    spawnLive("ep-live", "manager"); openEpisode("ep-live");
    const r = await stop("ep-live");
    check("(2) 200 OK", r.statusCode === 200 && host.isAlive("ep-live") === false);
    check("(2) exactly one close for a live-manager stop", closes("ep-live").length === 1);
    await stop("ep-live");
    check("(2) a repeat stop files no second close (idempotent)", closes("ep-live").length === 1);
  }

  // ==================== (3) WORKER: unchanged — one retirement, one close ====================
  {
    spawnLive("ep-mgr", "manager");
    spawnLive("ep-wkr", "worker", "ep-mgr"); openEpisode("ep-wkr");
    const r = await stop("ep-wkr");
    check("(3) 200 OK", r.statusCode === 200);
    check("(3) exactly one worker_retired (reason human_stop)", evs("ep-wkr", "worker_retired").length === 1 && evs("ep-wkr", "worker_retired")[0].detail?.reason === "human_stop");
    check("(3) exactly one close", closes("ep-wkr").length === 1);
  }

  // ==================== (4) no open episode: files nothing ====================
  {
    insert("ep-none", "manager", "exited");
    const r = await stop("ep-none");
    check("(4) 200 OK", r.statusCode === 200);
    check("(4) NO session_recovered filed when no episode is open", evs("ep-none", "session_recovered").length === 0);
  }
} finally {
  await app.close();
  db.close();
}
await finishAndExit(failures === 0 ? 0 : 1);

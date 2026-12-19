import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 586507f1 (round 2) — a DELIBERATE stop of an already-DEAD session never reaches onExit
// (PtyHost.stop() returns early on a session that is not alive), so the stop's own durable intent must
// close the open crash-recovery episode:
//   (1) worker: crash -> auto-resume -> re-crash (exited) -> manager worker_stop WHILE DEAD -> later ticks
//       make NO resume attempt, file no abandoned event, set no banner and page nobody.
//   (2) manager: an exited manager with an open episode -> stopSession -> same.
//   (3) CONTROL: the same dead worker WITHOUT a stop is resumed again (the watcher is live in this harness).
// HERMETIC: real Db + SessionService + CrashRecoveryWatcher, a PtyHost with no spawned sessions (every
// session is not alive), temp LOOM_HOME. No claude, no git, no network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-cris-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { CrashRecoveryWatcher } = await import("../dist/orchestration/crash-recovery-watcher.js");

class TestPtyHost extends PtyHost {
  sweepOrphanedDescendants(_rootPid) {}
  reapExitedDescendants(_rootPid) {}
  async probeRootSurvival(_rootPid, _sessionId) { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow(_pid) { return null; }
}

let n = 0;
function makeHarness() {
  const tag = `h${++n}`;
  const db = new Db(path.join(tmpHome, `${tag}.db`));
  const host = new TestPtyHost({
    onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onBusy() {}, onExit() {},
  });
  const sessions = new SessionService(db, host, new OrchestrationControl());
  const now = new Date().toISOString();
  const P = `cris-${tag}`;
  const repoDir = path.join(tmpHome, `repo-${tag}`);
  fs.mkdirSync(repoDir, { recursive: true });
  db.insertProject({ id: P, name: P, repoPath: repoDir, vaultPath: repoDir, config: {}, createdAt: now, archivedAt: null });
  const agentId = `${P}-agent`;
  db.insertAgent({ id: agentId, projectId: P, name: "A", startupPrompt: "", position: 0 });
  const insert = (id, role, parentSessionId, processState) => db.insertSession({
    id, projectId: P, agentId, engineSessionId: `eng-${id}`, title: null, cwd: repoDir,
    processState, resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role, parentSessionId,
  });
  const resumeCalls = [];
  const paged = [];
  const watcher = new CrashRecoveryWatcher({
    db, control: new OrchestrationControl(),
    // Counting wrapper around the REAL resume: a retired/unresumable session throws, which the tick
    // still counts as an attempt — exactly the production false-page path.
    resume: (id) => { resumeCalls.push(id); sessions.resume(id); return true; },
    pty: { enqueueStdin: (id, text) => { paged.push({ id, text }); return { delivered: true }; } },
    stabilityMs: 120_000,
  });
  const died = (id) => db.appendEvent({
    id: randomUUID(), ts: new Date(Date.now() - 5000).toISOString(),
    managerSessionId: db.getSession(id).parentSessionId ?? id, workerSessionId: id, taskId: null,
    kind: "session_died", detail: { role: db.getSession(id).role },
  });
  const kinds = (id, kind) => db.listEventsForWorker(id).filter((e) => e.kind === kind);
  const ticksLater = () => { for (let i = 1; i <= 6; i++) watcher.tick(new Date(Date.now() + i * 10 * 60_000)); };
  return { db, sessions, watcher, insert, died, kinds, ticksLater, resumeCalls, paged };
}

try {
  // ============ (1) worker_stop on a worker that is already DEAD ============
  {
    const h = makeHarness();
    h.insert("mgr1", "manager", null, "live");
    h.insert("w1", "worker", "mgr1", "exited");
    h.died("w1");           // crash #1 (episode opens)
    h.db.appendEvent({ id: randomUUID(), ts: new Date(Date.now() - 4000).toISOString(), managerSessionId: "mgr1", workerSessionId: "w1", taskId: null, kind: "session_resume_attempt", detail: { attempt: 1 } });
    h.died("w1");           // re-crash: exited again, the next tick would resume it
    const res = await h.sessions.stopWorker("mgr1", "w1", "graceful");
    check("(1) precondition: the worker was NOT alive, so no pty exit can have closed the episode", h.db.getSession("w1").processState === "exited" && typeof res === "object");
    check("(1) the open episode is closed with an intended-stop marker", h.kinds("w1", "session_recovered").some((e) => e.detail?.reason === "intended-stop"));
    h.ticksLater();
    check("(1) later ticks make NO resume attempt at all", h.resumeCalls.length === 0 && h.kinds("w1", "session_resume_attempt").length === 1);
    check("(1) no session_recovery_abandoned, no crash-loop banner", h.kinds("w1", "session_recovery_abandoned").length === 0 && h.db.getSession("w1").lastError === null);
    check("(1) the manager that stopped it is never paged", h.paged.length === 0);
  }

  // ============ (2) stopSession on an exited MANAGER with an open episode ============
  {
    const h = makeHarness();
    h.insert("m2", "manager", null, "exited");
    h.died("m2");
    h.sessions.stopSession("m2", "graceful");
    check("(2) stopSession closes the open episode of an exited manager", h.kinds("m2", "session_recovered").some((e) => e.detail?.reason === "intended-stop"));
    h.ticksLater();
    check("(2) later ticks never resume it, no abandoned, no banner", h.resumeCalls.length === 0 && h.kinds("m2", "session_recovery_abandoned").length === 0 && h.db.getSession("m2").lastError === null);
  }

  // ============ (3) CONTROL: no stop → the same dead worker IS attempted again ============
  {
    const h = makeHarness();
    h.insert("mgr3", "manager", null, "live");
    h.insert("w3", "worker", "mgr3", "exited");
    h.died("w3");
    h.ticksLater();
    check("(3) CONTROL (no stop): the watcher does try to resume the dead worker", h.resumeCalls.length >= 1);
  }
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS — a deliberate stop of an already-dead session closes its open crash-recovery episode (worker_stop via retireWorkerSession, stopSession for a manager); control without a stop is still resumed." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

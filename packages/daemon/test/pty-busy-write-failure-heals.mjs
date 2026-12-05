import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 9249904c. SessionService.handleBusyEdge swallows a failed db.setBusy (so the manager idle nudge
// still fires — f18a2201), but PtyHost.persistBusy only marks `busyPersistDirty` when onBusy THROWS, so
// reconcile()'s heal never ran and the busy column stayed stale for an idle session.
// THE FIX: handleBusyEdge tells the host (markBusyPersistDirty) and reconcile() heals through the
// WRITE-ONLY events.onBusyRepersist, never re-running onBusy (which would re-fire the nudge).
// HERMETIC: real PtyHost (fake pty) + real Db (one monkey-patched setBusy) + real SessionService.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-bwf-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
// A fresh codex spawn scans codexSessionsRoot() before createCodexPty is reached — sandbox it (card 7664f6b3).
const { mkdtempManaged } = await import("./_tmp-fixture.mjs");
process.env.CODEX_HOME = mkdtempManaged("loom-bwf-codex-home-");

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

class TestPtyHost extends createSeamHost(PtyHost) {}

let sessions;
let onBusyCalls = 0;
let throwAfterBusyFalseFor = null; // when set, onBusy runs the real handler THEN throws once (a non-DB throw)
const events = {
  onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
  onBusy: (sessionId, busy) => {
    onBusyCalls++;
    sessions.handleBusyEdge(sessionId, busy);
    if (throwAfterBusyFalseFor === sessionId && busy === false) {
      throwAfterBusyFalseFor = null;
      throw new Error("simulated non-DB onBusy throw");
    }
  },
  onBusyRepersist: (sessionId, busy) => sessions.repersistBusyColumn(sessionId, busy),
};

const db = new Db(path.join(tmpHome, "bwf.db"));
const now = new Date().toISOString();
const projId = "bwf-proj", agentId = "bwf-agent";
db.insertProject({ id: projId, name: "BWF", repoPath: projId, vaultPath: projId, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: agentId, projectId: projId, name: "Manager", startupPrompt: "", position: 0 });
const mgrId = "bwf-mgr";
db.insertSession({
  id: mgrId, projectId: projId, agentId, engineSessionId: `eng-${mgrId}`, title: null, cwd: projId,
  processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
  lastError: null, role: "manager",
});
function addWorker(wkrId) {
  const taskId = `tk-${wkrId}`;
  db.insertTask({ id: taskId, projectId: projId, title: "T-" + taskId, body: "", columnKey: "in_progress", position: 0, createdAt: now, updatedAt: now });
  db.insertSession({
    id: wkrId, projectId: projId, agentId, engineSessionId: `eng-${wkrId}`, title: null, cwd: projId,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role: "worker", parentSessionId: mgrId, taskId,
  });
}

const host = new TestPtyHost(events);
function spawnReady(sessionId) {
  host.spawn({
    sessionId, cwd: tmpHome,
    permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 },
    geometry: { cols: 120, rows: 40 }, sessionEnv: {},
  });
  host.deliverHook(sessionId, { hook_event_name: "SessionStart" });
}
sessions = new SessionService(db, host, new OrchestrationControl());
const nudgesFor = (wkrId) => host.getPendingEntries(mgrId).filter((e) => e.text.startsWith(`[loom:worker-idle] worker ${wkrId} `)).length;

try {
  const w1 = "bwf-w1", w2 = "bwf-w2";
  addWorker(w1); addWorker(w2);
  spawnReady(mgrId); spawnReady(w1); spawnReady(w2);
  // Keep the manager busy so the nudges QUEUE (inspectable) instead of delivering.
  await sessions.workerReport(w1, { status: "progress", summary: "step 1" });
  check("setup: manager is busy", db.getSession(mgrId).busy === true);

  // ── A: a failed db.setBusy (swallowed by handleBusyEdge) must still be healed by reconcile() ──
  const realSetBusy = db.setBusy.bind(db);
  let armed = true, failing = true;
  db.setBusy = (id, busy) => {
    if (failing && armed && id === w1 && busy === false) { armed = false; throw new Error("simulated SQLITE_BUSY"); }
    return realSetBusy(id, busy);
  };
  // worker w1 must be busy in the DB first: a delivered report to it is not needed — drive its turn directly.
  host.deliverHook(w1, { hook_event_name: "UserPromptSubmit" });
  check("A setup: w1 busy row true", db.getSession(w1).busy === true);
  host.deliverHook(w1, { hook_event_name: "Stop" });
  check("A: the failing write was exercised", armed === false);
  check("A: the row is left stale busy=true", db.getSession(w1).busy === true);
  check("A: the manager idle nudge still fired exactly once", nudgesFor(w1) === 1);
  const callsBefore = onBusyCalls;
  host.reconcile();
  check("A: reconcile() repairs the column to busy=false", db.getSession(w1).busy === false);
  check("A: the heal did NOT re-run onBusy (write-only path)", onBusyCalls === callsBefore);
  check("A: no duplicate manager nudge after the heal", nudgesFor(w1) === 1);

  // ── B: a non-DB onBusy throw: heal must not duplicate the nudge either ──
  host.deliverHook(w2, { hook_event_name: "UserPromptSubmit" });
  throwAfterBusyFalseFor = w2;
  host.deliverHook(w2, { hook_event_name: "Stop" });
  check("B: nudge fired once", nudgesFor(w2) === 1);
  const callsB = onBusyCalls;
  host.reconcile();
  check("B: reconcile() did not re-run onBusy", onBusyCalls === callsB);
  check("B: no duplicate nudge after the heal", nudgesFor(w2) === 1);
  check("B: row reads busy=false", db.getSession(w2).busy === false);

  // ── C: the dirty mark is a no-op for a session with no live entry ──
  let threw = false;
  try { host.markBusyPersistDirty("bwf-ghost"); } catch { threw = true; }
  check("C: markBusyPersistDirty on a non-live session does not throw", !threw);
  check("C: ...and creates no live entry", !host.live.has("bwf-ghost") && !host.liveCodex.has("bwf-ghost"));

  // ── D: a heal that itself fails keeps the mark and retries next tick ──
  host.deliverHook(w1, { hook_event_name: "UserPromptSubmit" });
  armed = true;
  host.deliverHook(w1, { hook_event_name: "Stop" });
  check("D setup: stale again", db.getSession(w1).busy === true);
  failing = true; armed = false;
  const healFails = db.setBusy;
  db.setBusy = () => { throw new Error("still failing"); };
  host.reconcile();
  check("D: failed heal leaves the row stale", db.getSession(w1).busy === true);
  db.setBusy = healFails;
  host.reconcile();
  check("D: next tick heals once the fault lifts", db.getSession(w1).busy === false);

  // ── E: a failed RISING-edge write also skips clearContextExhaustedOnResume (same try) — the heal closes both ──
  const w3 = "bwf-w3";
  addWorker(w3);
  spawnReady(w3);
  db.setContextExhausted(w3, now, "context exhausted (test)");
  let armedE = true;
  db.setBusy = (id, busy) => {
    if (armedE && id === w3 && busy === true) { armedE = false; throw new Error("simulated SQLITE_BUSY (rising)"); }
    return realSetBusy(id, busy);
  };
  host.deliverHook(w3, { hook_event_name: "UserPromptSubmit" });
  check("E: the rising-edge write failure was exercised", armedE === false);
  check("E: busy column stale (false) on a turning session", db.getSession(w3).busy === false);
  check("E: context_exhausted_at stale (still set)", !!db.getSession(w3).contextExhaustedAt);
  host.reconcile();
  check("E: reconcile() heals busy=true", db.getSession(w3).busy === true);
  check("E: reconcile() clears the stale exhaustion mark", !db.getSession(w3).contextExhaustedAt);

  // ── F: the same through the CODEX heal site (reconcile's liveCodex loop) ──
  class FakeCodexHost extends PtyHost {
    sweepOrphanedDescendants(_rootPid) {}
    reapExitedDescendants(_rootPid) {}
    async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
    async captureRootCreationRow() { return null; }
    fakes = new Map();
    createCodexPty(opts) {
      const f = {
        pid: 6162, write() {}, resize() {}, kill() { const c = this.exitCb; this.exitCb = null; c?.({ exitCode: 0 }); },
        onData(cb) { this.cb = cb; return { dispose() {} }; },
        onExit(cb) { this.exitCb = cb; return { dispose() { this.exitCb = null; } }; },
        push(t) { this.cb?.(t); },
      };
      this.fakes.set(opts.sessionId, f);
      return f;
    }
  }
  const cxId = "bwf-codex";
  db.insertSession({
    id: cxId, projectId: projId, agentId, engineSessionId: `eng-${cxId}`, title: null, cwd: projId,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role: "worker", harness: "codex",
  });
  db.setContextExhausted(cxId, now, "context exhausted (test)");
  let cxSessions;
  let cxRepersists = 0;
  const cxEvents = {
    onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
    onBusy: (id, busy) => cxSessions.handleBusyEdge(id, busy),
    onBusyRepersist: (id, busy) => { cxRepersists++; cxSessions.repersistBusyColumn(id, busy); },
  };
  const cxHost = new FakeCodexHost(cxEvents);
  cxSessions = new SessionService(db, cxHost, new OrchestrationControl());
  cxHost.spawn({ sessionId: cxId, cwd: "/fake/codex/worktree", permission: {}, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker", harness: "codex" });
  const cxLive = () => cxHost.liveCodex.get(cxId);
  cxHost.fakes.get(cxId).push("OpenAI Codex (v1.2.3)\n│ model:     gpt-6-astra medium                          │\n›  Ask Codex to do anything\n");
  let armedF = true;
  db.setBusy = (id, busy) => {
    if (armedF && id === cxId && busy === true) { armedF = false; throw new Error("simulated SQLITE_BUSY (codex rising)"); }
    return realSetBusy(id, busy);
  };
  const enq = cxHost.enqueueStdin(cxId, "message one", "system", undefined, undefined, "agent");
  check("F setup: codex message delivered, live busy", enq.delivered === true && cxLive().busy === true);
  check("F: the rising-edge write failure was exercised", armedF === false);
  check("F: codex busy column stale (false) + exhaustion mark stale", db.getSession(cxId).busy === false && !!db.getSession(cxId).contextExhaustedAt);
  cxHost.reconcile();
  check("F: the codex heal ran through onBusyRepersist", cxRepersists === 1);
  check("F: codex column healed busy=true and exhaustion mark cleared", db.getSession(cxId).busy === true && !db.getSession(cxId).contextExhaustedAt);
} finally {
  try { db.close(); } catch { /* best-effort */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

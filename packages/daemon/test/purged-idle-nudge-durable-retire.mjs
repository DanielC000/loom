import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A purged worker idle nudge must not come back after a restart (card e9ee87c6).
//
// The give-up path sends `[loom:worker-spawn-broken]` / `[loom:kickoff-confirm-pending]` through
// `enqueueDurableMessage`, which persists a `session_message_queued` row when the manager is busy. The
// stale-nudge purge used to splice the live queue only, so the row stayed unresolved and boot recovery
// re-enqueued the notice the purge had declared stale. `SessionService.purgeQueuedWorkerIdleNudges` now
// resolves each purged entry ("obsolete") and any durable row of that worker's idle notices.
//
// HERMETIC: a REAL PtyHost (fake pty via the createSeamHost seam) + REAL Db + REAL SessionService; the
// "restart" is a second PtyHost + SessionService over the SAME Db running the real boot recovery.
//   (A) manager LIVE + busy: the notice is held; the re-engage purge resolves it; recovery re-enqueues nothing
//       of it, but DOES still re-enqueue an unrelated durable message and another worker's notice (positive
//       control: the retire is worker-scoped and prefix-scoped, not a blanket).
//   (B) manager NOT live: the purge cannot touch a live queue; the durable row is still resolved, including
//       a possible-duplicate-framed re-mint (the incident's shape); a mid-text quote of the prefix survives.
//   (C) scope: a non-"system" sender's row quoting the same text, and another recipient's row, are untouched.
//
// Run: 1) build, 2) node test/purged-idle-nudge-durable-retire.mjs
import fs from "node:fs";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const { useOwnLoomHome } = await import("./_tmp-fixture.mjs");
const tmpHome = useOwnLoomHome("pidn-"); // a managed temp LOOM_HOME, swept at exit; set before any ../dist import
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });

const { PtyHost, framePossibleDuplicate } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

const makeHost = () => {
  const fakes = new Map();
  class TestPtyHost extends createSeamHost(PtyHost) {
    createPty(opts) {
      const base = super.createPty(opts);
      const writes = [];
      const fake = { ...base, write: (d) => { writes.push(d); }, writes };
      fakes.set(opts.sessionId, fake);
      return fake;
    }
  }
  const host = new TestPtyHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
  // Spawn a ready session and make it BUSY (an immediate submit starts a turn), so later enqueues are held.
  const spawnBusy = (sid) => {
    host.spawn({ sessionId: sid, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
    host.deliverHook(sid, { hook_event_name: "SessionStart" });
    host.enqueueStdin(sid, "turn in flight");
  };
  return { host, fakes, spawnBusy };
};

const db = new Db(path.join(tmpHome, "pidn.db"));
const now = new Date().toISOString();
const sfx = `${Date.now()}`;
const projId = `pidn-proj-${sfx}`, agentId = `pidn-agent-${sfx}`;
db.insertProject({ id: projId, name: "PIDN", repoPath: projId, vaultPath: projId, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: agentId, projectId: projId, name: "A", startupPrompt: "", position: 0 });
const mkSession = (id, role, parentSessionId, processState = "live") => db.insertSession({
  id, projectId: projId, agentId, engineSessionId: `eng-${id}`, title: null, cwd: tmpHome,
  processState, resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
  lastError: null, role, parentSessionId: parentSessionId ?? null, taskId: null, worktreePath: null, branch: null,
});
const unresolvedTexts = (recipient) => db.listUnresolvedQueuedMessagesForWorker(recipient).map((e) => e.detail.text);
const obsoleteMarkers = (recipient) => db.listEventsForWorker(recipient).filter((e) => e.kind === "session_message_delivered" && e.detail?.reason === "obsolete").length;

const brokenFor = (w) => `[loom:worker-spawn-broken] worker ${w} went idle WITHOUT ever starting a turn (test)`;
const pendingFor = (w) => `[loom:kickoff-confirm-pending] worker ${w}'s turn-1 kickoff has not yet been confirmed (test)`;
const UNRELATED = "[loom:merge-done] unrelated durable notice (test)";

// Simulate the restart: a fresh host + service over the same Db, manager resumed live and busy (not-ready).
const restartAndRecover = (mgr) => {
  const h = makeHost();
  h.spawnBusy(mgr);
  const svc = new SessionService(db, h.host, new OrchestrationControl());
  const m = svc.recoverUndeliveredMessagesOnBoot();
  return { ...h, m, queued: h.host.getPending(mgr) };
};

try {
  // ---------------- (A) manager live + busy ----------------
  {
    const mgr = `pidn-a-mgr-${sfx}`, w1 = `pidn-a-w1-${sfx}`, w2 = `pidn-a-w2-${sfx}`;
    mkSession(mgr, "manager", null); mkSession(w1, "worker", mgr); mkSession(w2, "worker", mgr);
    const pre = makeHost();
    pre.spawnBusy(mgr);
    const sessions = new SessionService(db, pre.host, new OrchestrationControl());
    sessions.enqueueSystemNudge(mgr, brokenFor(w1), { kind: "warning" });
    sessions.enqueueSystemNudge(mgr, pendingFor(w1), { kind: "warning" });
    sessions.enqueueSystemNudge(mgr, brokenFor(w2), { kind: "warning" });
    sessions.enqueueSystemNudge(mgr, UNRELATED, { kind: "warning" });
    check("(A) setup: 4 durable rows held for the manager", unresolvedTexts(mgr).length === 4 && pre.host.getPending(mgr).length === 4);

    sessions.purgeStaleIdleNudgeForReengagedWorker(w1); // the worker's own busy(false->true) edge
    check("(A) w1's two notices left the live queue", pre.host.getPending(mgr).length === 2 && !pre.host.getPending(mgr).some((t) => t.includes(w1)));
    check("(A) w1's two durable rows are resolved (not still unresolved)", !unresolvedTexts(mgr).some((t) => t.includes(w1)) && unresolvedTexts(mgr).length === 2);
    check("(A) resolved as 'obsolete' (exactly 2 markers), never as a delivery", obsoleteMarkers(mgr) === 2);

    const r = restartAndRecover(mgr);
    check("(A) after restart, recovery re-enqueues exactly the 2 non-purged messages", r.m.reEnqueued === 2 && r.queued.length === 2);
    check("(A) after restart, NOTHING of w1 is re-enqueued", !r.queued.some((t) => t.includes(w1)));
    check("(A) positive control: w2's notice and the unrelated notice ARE still re-enqueued", r.queued.some((t) => t.includes(w2)) && r.queued.some((t) => t.includes("unrelated durable notice")));
  }

  // ---------------- (B) manager NOT live in the host ----------------
  {
    const mgr = `pidn-b-mgr-${sfx}`, w1 = `pidn-b-w1-${sfx}`;
    mkSession(mgr, "manager", null, "exited"); mkSession(w1, "worker", mgr);
    const pre = makeHost(); // the manager is never spawned in this host
    const sessions = new SessionService(db, pre.host, new OrchestrationControl());
    sessions.enqueueSystemNudge(mgr, brokenFor(w1), { kind: "warning" });
    // The incident's exact shape: handleGiveUpExhausted's re-mint persists the notice wrapped in a
    // possible-duplicate tag, so only the stripped text starts with the worker's prefix.
    const framed = framePossibleDuplicate(brokenFor(w1), "0123abcd-0000-4000-8000-000000000000");
    sessions.enqueueDurableMessage(mgr, framed, { sender: "system", kind: "warning" });
    // A system row that merely QUOTES the prefix mid-text is not that notice: it must survive.
    const quoted = `[loom:note] an earlier notice read: ${brokenFor(w1)}`;
    sessions.enqueueSystemNudge(mgr, quoted, { kind: "warning" });
    check("(B) setup: the framed row really is possible-duplicate-tagged (its raw text does not start with the prefix)", framed !== brokenFor(w1) && !framed.startsWith("[loom:worker-spawn-broken]"));
    check("(B) setup: three durable rows though no live queue holds them", unresolvedTexts(mgr).length === 3 && pre.host.getPending(mgr).length === 0);

    sessions.purgeStaleIdleNudgeForReengagedWorker(w1);
    check("(B) the plain AND the possible-duplicate-framed rows are resolved though the live purge had nothing to splice", obsoleteMarkers(mgr) === 2 && !unresolvedTexts(mgr).includes(framed) && !unresolvedTexts(mgr).includes(brokenFor(w1)));
    check("(B) the mid-text quote survives (only a start-anchored match retires)", unresolvedTexts(mgr).length === 1 && unresolvedTexts(mgr)[0] === quoted);

    db.setProcessState(mgr, "live"); // the manager is resumed
    const r = restartAndRecover(mgr);
    check("(B) recovery re-enqueues only the surviving quote; neither the plain nor the framed notice", r.m.reEnqueued === 1 && r.queued.length === 1 && r.queued[0].includes("an earlier notice read:") && !r.queued.some((t) => t.includes("went idle WITHOUT") && !t.includes("an earlier notice read:")));
  }

  // ---------------- (C) scope ----------------
  {
    const mgr = `pidn-c-mgr-${sfx}`, other = `pidn-c-other-${sfx}`, w1 = `pidn-c-w1-${sfx}`, human = `pidn-c-human-${sfx}`;
    mkSession(mgr, "manager", null); mkSession(other, "manager", null); mkSession(w1, "worker", mgr);
    // Neither manager is spawned: the live purge (which matches on text alone, whoever sent it) has nothing
    // to splice, so only the durable retire's own sender/recipient scoping is exercised here.
    const pre = makeHost();
    const sessions = new SessionService(db, pre.host, new OrchestrationControl());
    // Same text, but authored by a session (not Loom's own "system" sender) -> must survive.
    sessions.enqueueDurableMessage(mgr, brokenFor(w1), { sender: human, kind: "agent" });
    // Same worker's notice addressed to a DIFFERENT manager -> a different recipient, must survive.
    sessions.enqueueSystemNudge(other, brokenFor(w1), { kind: "warning" });
    check("(C) setup: one row each for mgr and other", unresolvedTexts(mgr).length === 1 && unresolvedTexts(other).length === 1);

    sessions.purgeQueuedWorkerIdleNudges(mgr, w1);
    check("(C) a non-system sender's row quoting the text is NOT resolved", unresolvedTexts(mgr).length === 1);

    // (D) the same non-system row, but HELD in a live queue: the host purge matches on text alone, so it
    // splices the entry, and the per-entry resolve (not the system-only durable scan) must retire its row.
    const mgrD = `pidn-d-mgr-${sfx}`, wD = `pidn-d-w-${sfx}`;
    mkSession(mgrD, "manager", null); mkSession(wD, "worker", mgrD);
    pre.spawnBusy(mgrD);
    sessions.enqueueDurableMessage(mgrD, brokenFor(wD), { sender: human, kind: "agent" });
    check("(D) setup: the non-system notice is held live and durable", pre.host.getPending(mgrD).length === 1 && unresolvedTexts(mgrD).length === 1);
    sessions.purgeQueuedWorkerIdleNudges(mgrD, wD);
    check("(D) a live-spliced entry's durable row is resolved by its own onDeliver", pre.host.getPending(mgrD).length === 0 && unresolvedTexts(mgrD).length === 0);
    check("(C) another recipient's row for the same worker is NOT resolved", unresolvedTexts(other).length === 1);
  }
} finally {
  try { db.close?.(); } catch { /* ignore */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exitCode = failures === 0 ? 0 : 1;

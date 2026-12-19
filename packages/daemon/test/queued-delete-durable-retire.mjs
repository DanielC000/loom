import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A human-deleted queued message must not come back after a restart (card f45f3aaf).
//
// `PtyHost.deleteQueued` used to splice the live queue only. A durable entry (minted via
// `enqueueDurableMessage`) keeps a `session_message_queued` row, which stayed unresolved, so boot recovery
// re-enqueued the message the human had cleared. The delete now fires the entry's `onDeliver("deleted")`.
//
// HERMETIC: a REAL PtyHost (fake pty via createSeamHost) + REAL Db + REAL SessionService; the "restart" is
// a second PtyHost + SessionService over the SAME Db running the real boot recovery.
//   (A) delete a durable warning: row retired ("deleted" marker), recovery re-enqueues nothing of it.
//   (B) positive control: an identical, undeleted durable warning IS re-enqueued by the same recovery.
//   (C) a deleted human-source entry carrying an onDeliver is resolved too.
//   (D) a durable agent-kind entry is REFUSED (403 shape), its row stays unresolved and is still redriven.
//   (E) a non-durable warning: delete works, no marker, no throw.
//
// Run: 1) build, 2) node test/queued-delete-durable-retire.mjs
import fs from "node:fs";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const { useOwnLoomHome } = await import("./_tmp-fixture.mjs");
const tmpHome = useOwnLoomHome("qddr-"); // a managed temp LOOM_HOME, swept at exit; set before any ../dist import
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

const makeHost = () => {
  class TestPtyHost extends createSeamHost(PtyHost) {
    createPty(opts) {
      const base = super.createPty(opts);
      return { ...base, write: () => {} };
    }
  }
  const host = new TestPtyHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
  // Spawn a ready session and make it BUSY (an immediate submit starts a turn), so later enqueues are held.
  const spawnBusy = (sid) => {
    host.spawn({ sessionId: sid, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
    host.deliverHook(sid, { hook_event_name: "SessionStart" });
    host.enqueueStdin(sid, "turn in flight");
  };
  return { host, spawnBusy };
};

const db = new Db(path.join(tmpHome, "qddr.db"));
const now = new Date().toISOString();
const sfx = `${Date.now()}`;
const projId = `qddr-proj-${sfx}`, agentId = `qddr-agent-${sfx}`;
db.insertProject({ id: projId, name: "QDDR", repoPath: projId, vaultPath: projId, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: agentId, projectId: projId, name: "A", startupPrompt: "", position: 0 });
const mkSession = (id, role) => db.insertSession({
  id, projectId: projId, agentId, engineSessionId: `eng-${id}`, title: null, cwd: tmpHome,
  processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
  lastError: null, role, parentSessionId: null, taskId: null, worktreePath: null, branch: null,
});
const unresolvedTexts = (recipient) => db.listUnresolvedQueuedMessagesForWorker(recipient).map((e) => e.detail.text);
const deletedMarkers = (recipient) => db.listEventsForWorker(recipient).filter((e) => e.kind === "session_message_delivered" && e.detail?.reason === "deleted").length;
const entryIdOf = (host, sid, needle) => host.getPendingEntries(sid).find((e) => e.text.includes(needle))?.id;

// Simulate the restart: a fresh host + service over the same Db, session resumed live and busy.
const restartAndRecover = (sid) => {
  const h = makeHost();
  h.spawnBusy(sid);
  const svc = new SessionService(db, h.host, new OrchestrationControl());
  const m = svc.recoverUndeliveredMessagesOnBoot();
  return { ...h, m, queued: h.host.getPending(sid) };
};

try {
  // ---------------- (A) + (B) delete vs undeleted control ----------------
  {
    const mgr = `qddr-a-mgr-${sfx}`;
    mkSession(mgr, "manager");
    const pre = makeHost();
    pre.spawnBusy(mgr);
    const sessions = new SessionService(db, pre.host, new OrchestrationControl());
    sessions.enqueueSystemNudge(mgr, "[loom:note] DELETEME durable warning (test)", { kind: "warning" });
    sessions.enqueueSystemNudge(mgr, "[loom:note] KEEPME durable warning (test)", { kind: "warning" });
    check("(A) setup: two durable rows held live", unresolvedTexts(mgr).length === 2 && pre.host.getPending(mgr).length === 2);

    const r = pre.host.deleteQueued(mgr, entryIdOf(pre.host, mgr, "DELETEME"));
    check("(A) the delete succeeds and leaves the other entry", r.deleted === true && pre.host.getPending(mgr).length === 1);
    check("(A) the deleted entry's durable row is resolved with reason 'deleted' (exactly one marker)", deletedMarkers(mgr) === 1 && !unresolvedTexts(mgr).some((t) => t.includes("DELETEME")));

    const rec = restartAndRecover(mgr);
    check("(A) after restart, NOTHING of the deleted message is re-enqueued", !rec.queued.some((t) => t.includes("DELETEME")));
    check("(B) positive control: the undeleted durable warning IS re-enqueued by the same recovery", rec.m.reEnqueued === 1 && rec.queued.some((t) => t.includes("KEEPME")));
  }

  // ---------------- (C) human-source entry with an onDeliver ----------------
  {
    const sid = `qddr-c-s-${sfx}`;
    mkSession(sid, "manager");
    const pre = makeHost();
    pre.spawnBusy(sid);
    const calls = [];
    pre.host.enqueueStdin(sid, "human composed turn (test)", "human", (reason) => calls.push(reason));
    const id = entryIdOf(pre.host, sid, "human composed turn");
    check("(C) setup: the human entry is held", !!id && pre.host.getPending(sid).length === 1);
    const r = pre.host.deleteQueued(sid, id);
    check("(C) deleting a human entry fires onDeliver('deleted') exactly once", r.deleted === true && calls.length === 1 && calls[0] === "deleted");
  }

  // ---------------- (D) durable agent-kind entry is refused ----------------
  {
    const mgr = `qddr-d-mgr-${sfx}`;
    mkSession(mgr, "manager");
    const pre = makeHost();
    pre.spawnBusy(mgr);
    const sessions = new SessionService(db, pre.host, new OrchestrationControl());
    sessions.enqueueDurableMessage(mgr, "AGENTMSG durable direction (test)", { sender: `qddr-d-sender-${sfx}`, kind: "agent" });
    const r = pre.host.deleteQueued(mgr, entryIdOf(pre.host, mgr, "AGENTMSG"));
    check("(D) the agent-authored entry is refused and stays queued", r.deleted === false && r.refused === true && pre.host.getPending(mgr).length === 1);
    check("(D) its durable row stays unresolved (boundary unchanged)", deletedMarkers(mgr) === 0 && unresolvedTexts(mgr).some((t) => t.includes("AGENTMSG")));
    const rec = restartAndRecover(mgr);
    check("(D) and recovery still re-enqueues it", rec.queued.some((t) => t.includes("AGENTMSG")));
  }

  // ---------------- (E) non-durable warning ----------------
  {
    const sid = `qddr-e-s-${sfx}`;
    mkSession(sid, "manager");
    const pre = makeHost();
    pre.spawnBusy(sid);
    pre.host.enqueueStdin(sid, "[loom:note] plain non-durable warning (test)"); // no onDeliver, no row
    let r;
    let threw = false;
    try { r = pre.host.deleteQueued(sid, entryIdOf(pre.host, sid, "plain non-durable")); } catch { threw = true; }
    check("(E) a non-durable warning deletes cleanly, writes no marker", !threw && r?.deleted === true && pre.host.getPending(sid).length === 0 && deletedMarkers(sid) === 0);
  }
} finally {
  try { db.close?.(); } catch { /* ignore */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exitCode = failures === 0 ? 0 : 1;

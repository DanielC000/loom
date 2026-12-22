import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Trigger checklists — the SOFT turn-end nudge against a REAL PtyHost (seam harness: real PtyHost, fake pty underneath).
//
// WHY THIS EXISTS: `handleBusyEdge(manager, false)` runs inside the manager's own Stop-finalize window. A synchronous
// `enqueueStdin` there takes PtyHost's idle-submit path and throws its M2 invariant; the old nudge swallowed the throw AND had
// already flagged `nudged`, so a real manager NEVER got the nudge while the fake-pty unit test (trigger-checklist.mjs, a plain
// recording fake) stayed green. This file is the missing real-host proof.
//
//   (1) an idle manager whose carrying turn ends with the firing still open receives the `[loom:checklist-pending]` nudge on its pty;
//   (2) the enqueue is deferred (the nudge is NOT written during the synchronous Stop callback), and `nudged` is set only AFTER an
//       accepted enqueue — a refused enqueue leaves it false so the next turn end retries;
//   (3) an answered firing (open state re-checked when the deferred timer fires) never nudges.
//
// NOT COVERED: real claude, the busy-edge wiring in index.ts (this test calls the same `handleBusyEdge` the host callback does).
// Run: 1) build (turbo builds shared first), 2) node test/trigger-checklist-nudge-real-host.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-trgnudge-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sb = path.join(tmpHome, "sb");
fs.mkdirSync(sb, { recursive: true });
process.env.USERPROFILE = sb;
process.env.HOME = sb;
delete process.env.CLAUDE_CONFIG_DIR;

const { PtyHost } = await import("../dist/pty/host.js");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { recordFiring, answerChecklist } = await import("../dist/sessions/trigger-checklist.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

const writes = new Map();
class H extends createSeamHost(PtyHost) {
  createPty(o) {
    const base = super.createPty(o);
    const w = [];
    writes.set(o.sessionId, w);
    return { ...base, pid: 4242, write: (d) => w.push(d) };
  }
}
let sessions;
const thrown = [];
const host = new H({ onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onExit() {}, onBusy: (id, b) => sessions.handleBusyEdge(id, b) });
const origEnqueue = host.enqueueStdin.bind(host);
host.enqueueStdin = (...a) => { try { return origEnqueue(...a); } catch (e) { thrown.push(e.message); throw e; } };
const db = new Db(path.join(tmpHome, "p.db"));
sessions = new SessionService(db, host, new OrchestrationControl());
const now = new Date().toISOString();
db.insertProject({ id: "P", name: "P", repoPath: "P", vaultPath: "P", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "A", projectId: "P", name: "W", startupPrompt: "", position: 0 });
const cwd = (id) => { const d = path.join(tmpHome, `c-${id}`); fs.mkdirSync(d, { recursive: true }); return d; };
db.insertSession({ id: "M", projectId: "P", agentId: "A", engineSessionId: "eM", title: null, cwd: cwd("M"), processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
for (const id of ["W1", "W2"]) db.insertSession({ id, projectId: "P", agentId: "A", engineSessionId: `e${id}`, title: null, cwd: cwd(id), processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: "M", worktreePath: cwd(id), branch: `loom/${id}` });
for (const id of ["M", "W1", "W2"]) {
  host.spawn({ sessionId: id, cwd: cwd(id), permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(id, { hook_event_name: "SessionStart" });
}
const fire = (firingId, worker) => {
  recordFiring(db, { id: "attack", pattern: "x", file: "a.md", requiredFields: ["Lage"] }, { text: "", playbook: "file" }, { managerSessionId: "M", workerSessionId: worker, taskId: null, reportEventId: "r" }, firingId);
  // armed exactly as triggerChecklistBlocksFor arms it
  const watch = sessions.checklistNudgeWatch.get("M") ?? new Map();
  watch.set(firingId, { workerSessionId: worker, nudged: false });
  sessions.checklistNudgeWatch.set("M", watch);
};
const nudgeSeen = (firingId) => (writes.get("M") ?? []).join("").includes(firingId) && (writes.get("M") ?? []).join("").includes("[loom:checklist-pending]");
const turn = () => { host.deliverHook("M", { hook_event_name: "UserPromptSubmit" }); host.deliverHook("M", { hook_event_name: "Stop" }); };

try {
  const F1 = "f0000000-0000-4000-8000-000000000001";
  fire(F1, "W1");
  host.enqueueStdin("M", "[loom:worker-report] worker W1 — carried the block"); // the manager's carrying turn (idle manager: submitted at once)
  const beforeStop = (writes.get("M") ?? []).length;
  turn(); // Stop: handleBusyEdge(M,false) runs inside the finalize window
  const syncWrites = (writes.get("M") ?? []).slice(beforeStop).join("");
  check("(2) the nudge is NOT written synchronously inside the Stop callback (deferred one macrotask)", !syncWrites.includes("[loom:checklist-pending]"));
  await waitUntil(() => nudgeSeen(F1), { timeoutMs: 5000, label: "the nudge reaches the manager's pty" });
  check("(1) REAL PtyHost: the idle manager's pty receives the `[loom:checklist-pending]` nudge naming the firing", nudgeSeen(F1));
  check("(1) no enqueue threw (the old synchronous path threw the M2 invariant and swallowed it)", thrown.length === 0);
  check("(2) `nudged` is set only after the accepted enqueue", sessions.checklistNudgeWatch.get("M")?.get(F1)?.nudged === true);

  // (2b) a REFUSED enqueue leaves nudged=false so the next turn end retries
  const F2 = "f0000000-0000-4000-8000-000000000002";
  fire(F2, "W2");
  let refuse = true;
  const keep = host.enqueueStdin;
  let refusals = 0;
  host.enqueueStdin = (...a) => { if (refuse && String(a[1]).startsWith("[loom:checklist-pending]")) { refusals++; throw new Error("simulated M2 refusal"); } return keep(...a); };
  host.enqueueStdin("M", "[loom:worker-report] worker W2 — carried the block");
  turn();
  // the deferred timer has fired exactly when the (refused) nudge attempt has been made: wait on that witness, not a sleep
  await waitUntil(() => refusals >= 1, { timeoutMs: 5000, label: "the deferred nudge attempt was made and refused" });
  check("(2b) after a refused enqueue `nudged` is still false (retry stays possible)", sessions.checklistNudgeWatch.get("M")?.get(F2)?.nudged === false);
  refuse = false;
  turn();
  await waitUntil(() => nudgeSeen(F2), { timeoutMs: 5000, label: "retry nudge reaches the manager" });
  check("(2b) the next turn end retries and the nudge is delivered", nudgeSeen(F2) && sessions.checklistNudgeWatch.get("M")?.get(F2)?.nudged === true);

  // (3) answered before the deferred timer fires => no nudge
  const F3 = "f0000000-0000-4000-8000-000000000003";
  fire(F3, "W1");
  host.enqueueStdin("M", "[loom:worker-report] worker W1 — carried the block 3");
  turn();
  const r = answerChecklist(db, { id: "M", projectId: "P" }, F3, { Lage: "ok" }); // before the macrotask runs
  check("(3 setup) the answer was accepted", r.ok === true);
  await waitUntil(() => !sessions.checklistNudgeWatch.get("M")?.has(F3), { timeoutMs: 5000, label: "answered firing dropped from the watch" });
  check("(3) an answered firing never nudges (open state re-checked when the deferred timer fires)", !nudgeSeen(F3));
} finally {
  try { db.close(); } catch { /* best-effort */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "\n✅ ALL PASS — the soft nudge reaches a real PtyHost manager" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

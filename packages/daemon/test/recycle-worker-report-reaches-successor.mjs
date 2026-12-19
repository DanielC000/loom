import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 94b49b50: a worker_report held behind a recycling manager must reach the SUCCESSOR, exactly once, as
// its own turn — and never reach the retired manager. The rust-port judge saw one such report reach neither
// within 60 s; this pins the real daemon path end to end, with the successor's kickoff genuinely CONFIRMED
// (UserPromptSubmit) so no give-up recovery path is involved.
//
// HERMETIC — a REAL PtyHost over the shared fake-pty seam, a REAL Db + SessionService, and the REAL
// `workerReport`, `redirectManagerForEmergencyRecycle` and `recycleManager`. No claude, no daemon.
//
//   (A) report queued BEFORE the recycle (behind the busy predecessor, after an emergency redirect and an
//       ordinary context nudge): the successor receives it exactly once, only after its kickoff turn ENDS,
//       as its own turn; the retired manager never gets it; the durable record is resolved.
//   (B) report filed WHILE the successor's kickoff turn is busy (the judge's window): it queues behind that
//       turn, is not written mid-turn, and drains once, as its own turn, when the kickoff turn ends.
//
// NOT covered: a real engine (the fake pty confirms nothing on its own — the hooks are injected), and a
// duplicate that only a later, unrelated trigger could cause (the once-only checks are point-in-time).
//
// Run: 1) build daemon, 2) node test/recycle-worker-report-reaches-successor.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-rwr-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
// A SIBLING of tmpHome (never os.tmpdir() itself) and absolute, so no vault-path-invalid note is prepended.
const repo = path.join(os.tmpdir(), `loom-rwr-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

const writesBy = new Map();
class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const base = super.createPty(opts);
    const writes = [];
    writesBy.set(opts.sessionId, writes);
    return { ...base, write: (d) => { writes.push(d); }, writes };
  }
}
const events = { onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} };
const db = new Db(path.join(tmpHome, "rwr.db"));
const now = new Date().toISOString();
db.insertProject({ id: "p", name: "P", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "Manager", startupPrompt: "", position: 0 });
const ins = (id, o) => db.insertSession({ id, projectId: "p", agentId: "a", engineSessionId: `eng-${id}`, title: null, cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, ...o });
const host = new TestPtyHost(events);
const spawnReady = (sessionId) => {
  host.spawn({ sessionId, cwd: tmpHome, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(sessionId, { hook_event_name: "SessionStart" });
};
const sessions = new SessionService(db, host, new OrchestrationControl());
const written = (id) => (writesBy.get(id) ?? []).join("");
const countIn = (id, needle) => written(id).split(needle).length - 1;
const pendingHas = (id, needle) => host.getPending(id).some((t) => t.includes(needle));
const turn = (id) => { host.deliverHook(id, { hook_event_name: "UserPromptSubmit" }); }; // the engine accepted the prompt
const endTurn = (id) => { host.deliverHook(id, { hook_event_name: "Stop" }); };

/** Boot a recycled successor to the point where its kickoff turn is CONFIRMED and running (busy). */
async function confirmKickoff(freshId, kickoffNeedle, label) {
  host.deliverHook(freshId, { hook_event_name: "SessionStart" });
  await waitUntil(() => countIn(freshId, kickoffNeedle) === 1, { timeoutMs: 45000, label: `${label}: kickoff body written to the successor` }); // the seam shows no footer, so delivery waits out logLandedMode's own settle (~17 s measured)
  turn(freshId); // confirming hook — the kickoff turn is now genuinely running
}

try {
  // ============================ (A) report queued BEFORE the recycle ============================
  {
    ins("a-mgr", { role: "manager" });
    ins("a-wkr", { role: "worker", parentSessionId: "a-mgr", taskId: "a-task" });
    spawnReady("a-mgr"); spawnReady("a-wkr");
    check("(A) setup: primer delivered, predecessor busy", host.enqueueStdin("a-mgr", "PRIMER").delivered === true);
    const em = sessions.redirectManagerForEmergencyRecycle("a-mgr", "Your context is ~92% — the EMERGENCY floor");
    host.enqueueStdin("a-mgr", "[loom:context] ordinary nudge ~85%", "system", undefined, undefined, "warning");
    const r = await sessions.workerReport("a-wkr", { status: "done", summary: "A-REPORT-MARK", noChanges: true });
    check("(A) setup: emergency held, report HELD ('queued') behind the busy predecessor", em.fired === true && r.deliveryStatus === "queued" && pendingHas("a-mgr", "A-REPORT-MARK"));

    const fresh = await sessions.recycleManager("a-mgr", "A-KICKOFF-MARK successor handoff");
    check("(A) the successor's queue is EXACTLY [the report] — stale context nudges purged, report carried", host.getPending(fresh.id).length === 1 && pendingHas(fresh.id, "A-REPORT-MARK"));
    check("(A) the predecessor's queue is empty (flushed, not left behind)", host.getPending("a-mgr").length === 0);

    await confirmKickoff(fresh.id, "A-KICKOFF-MARK", "(A)");
    check("(A) kickoff confirmed; the report is NOT written mid-kickoff-turn", countIn(fresh.id, "A-REPORT-MARK") === 0 && pendingHas(fresh.id, "A-REPORT-MARK"));
    endTurn(fresh.id);
    await waitUntil(() => countIn(fresh.id, "A-REPORT-MARK") === 1, { label: "(A) report drained to the successor as its own turn after the kickoff turn ended" });
    check("(A) the report is written exactly once on the successor", countIn(fresh.id, "A-REPORT-MARK") === 1);
    const pastes = written(fresh.id).split("\u001b[200~");
    check("(A) the report is its own bracketed paste (never coalesced into the kickoff's)",
      pastes.filter((s) => s.includes("A-REPORT-MARK")).length === 1 && !pastes.find((s) => s.includes("A-REPORT-MARK")).includes("A-KICKOFF-MARK"));
    turn(fresh.id); endTurn(fresh.id);
    check("(A) the retired manager never received the report", countIn("a-mgr", "A-REPORT-MARK") === 0 && !pendingHas("a-mgr", "A-REPORT-MARK"));
    check("(A) the successor's queue is drained", !pendingHas(fresh.id, "A-REPORT-MARK"));
    check("(A) the predecessor's durable record is resolved and the successor's re-mint is too (nothing left unresolved for either)",
      !db.listUnresolvedQueuedMessagesForWorker("a-mgr").some((x) => String(x.detail?.text).includes("A-REPORT-MARK"))
      && !db.listUnresolvedQueuedMessagesForWorker(fresh.id).some((x) => String(x.detail?.text).includes("A-REPORT-MARK")));
  }

  // ============================ (B) report filed WHILE the successor's kickoff turn is busy ============================
  {
    ins("b-mgr", { role: "manager" });
    ins("b-wkr", { role: "worker", parentSessionId: "b-mgr", taskId: "b-task" });
    spawnReady("b-mgr"); spawnReady("b-wkr");
    host.enqueueStdin("b-mgr", "PRIMER");
    const fresh = await sessions.recycleManager("b-mgr", "B-KICKOFF-MARK successor handoff");
    check("(B) setup: the worker was re-parented onto the successor", db.getSession("b-wkr")?.parentSessionId === fresh.id);
    await confirmKickoff(fresh.id, "B-KICKOFF-MARK", "(B)");

    const r = await sessions.workerReport("b-wkr", { status: "done", summary: "B-REPORT-MARK", noChanges: true });
    check("(B) a report filed during the successor's kickoff turn is HELD ('queued') on the SUCCESSOR", r.deliveryStatus === "queued" && pendingHas(fresh.id, "B-REPORT-MARK"));
    check("(B) it is not written mid-turn", countIn(fresh.id, "B-REPORT-MARK") === 0);
    endTurn(fresh.id);
    await waitUntil(() => countIn(fresh.id, "B-REPORT-MARK") === 1, { label: "(B) report drained once the kickoff turn ended" });
    check("(B) written exactly once, on the successor only", countIn(fresh.id, "B-REPORT-MARK") === 1 && countIn("b-mgr", "B-REPORT-MARK") === 0);
    turn(fresh.id); endTurn(fresh.id);
    check("(B) nothing left queued or unresolved for it", !pendingHas(fresh.id, "B-REPORT-MARK")
      && !db.listUnresolvedQueuedMessagesForWorker(fresh.id).some((x) => String(x.detail?.text).includes("B-REPORT-MARK")));
  }
} finally {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a worker report held behind a recycling manager (or filed during its successor's kickoff turn) reaches the SUCCESSOR exactly once as its own turn after a confirmed kickoff, and never the retired manager."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

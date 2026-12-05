import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// M2 finalize marker is PER SESSION, not host-global (card 1cfe617c).
//
// The bug: PtyHost.finalizingTurn was ONE host-wide flag, set by a worker's Stop while it lowered busy and
// drained. Inside that window the worker's busy edge synchronously ran notifyManagerOfIdleWorker, whose
// enqueueStdin(<parent manager>) saw the WORKER's flag, tripped the M2 "await leaked" guard for an IDLE manager
// and threw — and every call site swallowed it, so the `[loom:worker-idle]` nudge was silently lost. A busy
// manager only queues (never reaches the guard), which is why it only dropped for an idle one.
//
// HERMETIC — a REAL PtyHost (fake pty backend) + REAL Db + REAL SessionService wired with index.ts's own
// onBusy / onPasteLengthLoss shapes. No real claude, no daemon, no network.
//
//   (A) idle manager, worker Stop -> the [loom:worker-idle] nudge reaches the manager (no throw, no drop).
//   (B) idle manager, worker Stop with an unexplained pasted-text placeholder in its transcript -> the REAL
//       handlePasteLengthLoss runs INSIDE the finalize window: deliverHook must not throw, the manager gets the
//       sender-half nudge, and the worker's OWN recipient-half nudge (same-session) still arrives (deferred one
//       macrotask, because a synchronous enqueue into the finalizing session is exactly what M2 forbids).
//   (C) THE TRIPWIRE STILL BITES: an enqueue into the FINALIZING session itself, from inside its own window,
//       still throws the M2 error; and the marker is cleared afterwards (no leak), also when the callback threw.
//   (D) the manager-nudge failure logger is content-safe and names the failure class.
//
// RUN: node test/pty-m2-per-session-finalize.mjs   (needs a built dist: `pnpm --filter @loom/daemon build`)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
// Poll an observable condition (bounded); resolves as soon as it holds, so no assertion hangs on a fixed sleep.
async function waitFor(cond, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}

const tmpHome = path.join(os.tmpdir(), `loom-m2ps-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
// @decision 668bc52c — transcript fixtures below go through engineTranscriptPath(): sandbox HOME first.
const sandboxHome = path.join(os.tmpdir(), `loom-m2ps-sbhome-${Date.now()}-${process.pid}`);
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_REDIRECT_SETTLE_MS = "40"; // read at host.js import: shrink interruptForRedirect's settle timer for (C2)

const { PtyHost } = await import("../dist/pty/host.js");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { logManagerNudgeFailure } = await import("../dist/sessions/manager-nudge-failure.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");

// Per-session write capture on top of the shared seam fixture.
const writesBySession = new Map();
class TestPtyHost extends createSeamHost(PtyHost) {
  createPty(opts) {
    const base = super.createPty(opts);
    const writes = [];
    writesBySession.set(opts.sessionId, writes);
    return { ...base, pid: 4242, write: (d) => { writes.push(d); }, writes };
  }
}
const wrote = (sid) => (writesBySession.get(sid) ?? []).join("");
// "Received" = written straight to the pty as a turn OR sitting in the FIFO (a manager the nudge's own
// delivery just made busy queues anything after the first).
const received = (host, sid, needle) => wrote(sid).includes(needle) || host.getPendingEntries(sid).some((e) => e.text.includes(needle));

// Capture console.error so a swallowed/loud failure is observable without noise.
const errLog = [];
const realError = console.error;
console.error = (...a) => { errLog.push(a.join(" ")); };
const realLog = console.log;

const dbFile = path.join(tmpHome, "m2ps.db");
const db = new Db(dbFile);
const now = new Date().toISOString();
const projId = "m2ps-proj", agentId = "m2ps-agent";
db.insertProject({ id: projId, name: "M2PS", repoPath: projId, vaultPath: projId, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: agentId, projectId: projId, name: "Worker", startupPrompt: "", position: 0 });

const cwdFor = (id) => { const d = path.join(tmpHome, "cwd-" + id); fs.mkdirSync(d, { recursive: true }); return d; };
function insertManager(id) {
  db.insertSession({ id, projectId: projId, agentId, engineSessionId: `eng-${id}`, title: null, cwd: cwdFor(id), processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
}
function insertWorker(id, parentId, taskId) {
  db.insertTask({ id: taskId, projectId: projId, title: "T-" + taskId, body: "", columnKey: "in_progress", position: 0, createdAt: now, updatedAt: now });
  db.insertSession({ id, projectId: projId, agentId, engineSessionId: `eng-${id}`, title: null, cwd: cwdFor(id), processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: parentId, taskId, worktreePath: cwdFor(id), branch: "loom/m2ps-x" });
}

let sessions;
const events = {
  onEngineSessionId() {},
  onContextStats() {}, onRateLimited() {}, onExit() {},
  // index.ts's own wiring: busy persistence + the manager idle notification (service.handleBusyEdge).
  onBusy: (sessionId, busy) => sessions.handleBusyEdge(sessionId, busy),
  onPasteLengthLoss: (sessionId, candidate) => sessions.handlePasteLengthLoss(sessionId, candidate),
  onPasteTripwireGiveUp: (sessionId, info) => sessions.handlePasteTripwireGiveUp(sessionId, info),
};
const host = new TestPtyHost(events);
sessions = new SessionService(db, host, new OrchestrationControl());

function spawnReady(sessionId, engineId) {
  host.spawn({ sessionId, cwd: cwdFor(sessionId), permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  host.deliverHook(sessionId, { hook_event_name: "SessionStart", ...(engineId ? { session_id: engineId } : {}) });
}

try {
  // ============ (A) idle manager + worker Stop -> [loom:worker-idle] reaches the manager ============
  {
    insertManager("a-mgr"); insertWorker("a-wkr", "a-mgr", "a-tk");
    spawnReady("a-mgr"); spawnReady("a-wkr");
    check("(A) setup: the manager is IDLE (not busy) when the worker's Stop lands", db.getSession("a-mgr").busy === false);
    host.deliverHook("a-wkr", { hook_event_name: "UserPromptSubmit" }); // a real turn starts...
    let threw = null;
    try { host.deliverHook("a-wkr", { hook_event_name: "Stop" }); } catch (e) { threw = e; } // ...and ends unreported
    check("(A) the worker's Stop did not throw", threw === null);
    check("(A) THE FIX: the idle manager RECEIVED the [loom:worker-idle] nudge for the worker", received(host, "a-mgr", "[loom:worker-idle] worker a-wkr"));
    check("(A) no '[nudge] ... THREW' loud-failure line was needed (nothing was lost)", !errLog.some((l) => l.includes("[nudge]") && l.includes("a-mgr")));
    check("(A) the per-session marker is cleared after the Stop (no leak)", host.isFinalizingTurn("a-wkr") === false);
  }

  // ============ (B) REAL handlePasteLengthLoss inside the worker's finalize window ============
  {
    insertManager("b-mgr"); insertWorker("b-wkr", "b-mgr", "b-tk");
    spawnReady("b-mgr"); spawnReady("b-wkr", "eng-b-wkr");
    host.deliverHook("b-wkr", { hook_event_name: "UserPromptSubmit" });
    const tp = engineTranscriptPath(cwdFor("b-wkr"), "eng-b-wkr");
    fs.mkdirSync(path.dirname(tp), { recursive: true });
    fs.writeFileSync(tp, [
      { type: "user", message: { content: "[Pasted text #9 +21 lines]" } },
      { type: "assistant", message: { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 100, output_tokens: 10 } } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");
    check("(B) setup: the manager is IDLE", db.getSession("b-mgr").busy === false);
    let threw = null;
    try { host.deliverHook("b-wkr", { hook_event_name: "Stop" }); } catch (e) { threw = e; }
    check("(B) THE FIX: deliverHook did NOT throw out of the paste-length-loss handler (pre-fix: the same-session recipient enqueue threw M2 out of it)", threw === null);
    check("(B) the manager received the paste-length-loss sender-half nudge", received(host, "b-mgr", "[loom:paste-length-loss] your session b-wkr"));
    // The recipient half is deferred one macrotask: wait on the observable event (it arriving), never a fixed sleep.
    await waitFor(() => received(host, "b-wkr", "[loom:paste-length-loss] this session's own recorded turn"));
    check("(B) the worker's OWN recipient-half nudge still arrives (deferred, not dropped)", received(host, "b-wkr", "[loom:paste-length-loss] this session's own recorded turn"));
    check("(B) no M2 invariant error was logged anywhere", !errLog.some((l) => l.includes("M2 invariant")));
    check("(B) the per-session marker is cleared (no leak)", host.isFinalizingTurn("b-wkr") === false);
  }

  // ============ (C) the same-session tripwire STILL fires, and the marker never leaks ============
  {
    const caught = [];
    let selfTarget = null;
    const ev = {
      onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
      onBusy(id, busy) {
        if (!busy && selfTarget === id) {
          // an enqueue into the session that is mid-finalize — what an `await` leak would look like
          try { h2.enqueueStdin(id, "SELF_ENQUEUE"); } catch (e) { caught.push(e); }
        }
      },
    };
    const h2 = new TestPtyHost(ev);
    h2.spawn({ sessionId: "c-self", cwd: cwdFor("c-self"), permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
    h2.deliverHook("c-self", { hook_event_name: "SessionStart" });
    h2.enqueueStdin("c-self", "WORK"); // idle -> submits -> busy
    selfTarget = "c-self";
    h2.deliverHook("c-self", { hook_event_name: "Stop" });
    check("(C) an enqueue into the FINALIZING session from inside its own window STILL throws the M2 guard", caught.length === 1 && /M2 invariant violated/.test(caught[0]?.message ?? ""));
    check("(C) the marker is cleared after the window (finally), even though the callback threw", h2.isFinalizingTurn("c-self") === false);
    selfTarget = null;
    const after = h2.enqueueStdin("c-self", "AFTER");
    check("(C) a LATER enqueue into that session works normally (the guard did not stick)", after.delivered === true || after.queued === true);
  }

  // ============ (C2) the redirect-settle twin arms the SAME per-session marker (withFinalizingTurn) ============
  {
    const caught = [];
    let armed = false;
    const ev = {
      onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
      onBusy(id, busy) {
        if (!busy && armed) { try { h3.enqueueStdin(id, "SETTLE_SELF"); } catch (e) { caught.push(e); } }
      },
    };
    const h3 = new TestPtyHost(ev);
    h3.spawn({ sessionId: "c2-self", cwd: cwdFor("c2-self"), permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
    h3.deliverHook("c2-self", { hook_event_name: "SessionStart" });
    h3.enqueueStdin("c2-self", "WORK"); // busy
    armed = true;
    h3.interruptForRedirect("c2-self"); // Esc, then after the settle timer: setBusy(false) + drain inside withFinalizingTurn
    // Observable event: the settle fired — either the guard threw (marker armed) or the enqueue went through as a turn.
    await waitFor(() => caught.length > 0 || wrote("c2-self").includes("SETTLE_SELF"));
    check("(C2) an enqueue into the session from inside the redirect-settle window throws the M2 guard (marker armed by withFinalizingTurn)", /M2 invariant violated/.test(caught[0]?.message ?? ""));
    check("(C2) the marker is cleared after the settle window", h3.isFinalizingTurn("c2-self") === false);
  }

  // ============ (E) REAL handlePasteTripwireGiveUp inside the worker's finalize window ============
  {
    insertManager("e-mgr"); insertWorker("e-wkr", "e-mgr", "e-tk");
    spawnReady("e-mgr"); spawnReady("e-wkr", "eng-e-wkr");
    const tp = engineTranscriptPath(cwdFor("e-wkr"), "eng-e-wkr");
    fs.mkdirSync(path.dirname(tp), { recursive: true });
    const record = (placeholder) => fs.writeFileSync(tp, [
      { type: "user", message: { content: placeholder } },
      { type: "assistant", message: { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 100, output_tokens: 10 } } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");
    // Turn 1: a long multi-line submit whose recorded turn collapsed to a bare placeholder -> detection + the
    // one-shot recovery re-injection (scheduled setTimeout(0)).
    host.enqueueStdin("e-wkr", "paste scenario line\n".repeat(4) + "final line");
    record("[Pasted text #22 +5 lines]");
    host.deliverHook("e-wkr", { hook_event_name: "Stop" });
    await waitFor(() => wrote("e-wkr").includes("[loom:paste-recovery]"));
    check("(E) setup: the one-shot recovery re-injection was written", wrote("e-wkr").includes("[loom:paste-recovery]"));
    // Turn 2: the RECOVERY turn collapses too -> onPasteTripwireGiveUp fires INSIDE this Stop's window.
    record("[Pasted text #23 +9 lines]");
    let threw = null;
    try { host.deliverHook("e-wkr", { hook_event_name: "Stop" }); } catch (e) { threw = e; }
    check("(E) deliverHook did NOT throw out of the real handlePasteTripwireGiveUp", threw === null);
    check("(E) the manager received the give-up sender-half nudge", received(host, "e-mgr", "[loom:paste-tripwire-giveup] your session e-wkr"));
    await waitFor(() => received(host, "e-wkr", "[loom:paste-tripwire-giveup] this session's own"));
    check("(E) the worker's OWN recipient-half nudge arrives (deferred, not dropped)", received(host, "e-wkr", "[loom:paste-tripwire-giveup] this session's own"));
    check("(E) no M2 invariant error was logged", !errLog.some((l) => l.includes("M2 invariant")));
    check("(E) the marker is cleared (no leak)", host.isFinalizingTurn("e-wkr") === false);
  }

  // ============ (D) the loud logger: class named, no content, never throws ============
  {
    errLog.length = 0;
    logManagerNudgeFailure("mgr-x", new Error("M2 invariant violated: enqueueStdin reached the idle-submit path mid turn-finalize"));
    logManagerNudgeFailure("mgr-x", new TypeError("SECRET-NUDGE-TEXT-SHOULD-NOT-APPEAR"));
    check("(D) an invariant throw is logged with its (content-free) message", errLog.some((l) => l.includes("mgr-x") && l.includes("M2 invariant violated")));
    check("(D) any OTHER throw logs the class only — never its message", errLog.some((l) => l.includes("TypeError")) && !errLog.some((l) => l.includes("SECRET-NUDGE-TEXT")));
    check("(D) both lines say the nudge was NOT delivered", errLog.length === 2 && errLog.every((l) => l.includes("NOT delivered")));
  }
} finally {
  console.error = realError;
  void realLog;
  for (const sid of ["a-mgr", "a-wkr", "b-mgr", "b-wkr", "e-mgr", "e-wkr"]) { try { host.stop(sid, "hard"); } catch { /* ignore */ } }
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(sandboxHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — M2 is per-session: a cross-session enqueue from another session's finalize window reaches an idle manager, the same-session tripwire still throws, and a failed manager nudge is logged loudly."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-wpmq-${Date.now()}-${process.pid}`);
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
const { WakeService } = await import("../dist/orchestration/wake.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
const { deriveCrashOrphanedWorkers } = await import("../dist/orchestration/crash-orphaned-workers.js");
const { snapshotAndArchiveRecovered } = await import("../dist/sessions/boot-backstop.js");
const { deriveAwaitingReview, REPORT_RESOLVED_EVENT_KINDS } = await import("../dist/orchestration/report-resolution.js");

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmpHome, "nogitconfig") };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" }).toString();

const exitCbs = new Map();
const writes = new Map();
const spawned = []; // every createPty call: { sessionId, resumeId }
function makeFakePty(sessionId) {
  return {
    pid: 4242, write: (d) => { (writes.get(sessionId) ?? writes.set(sessionId, []).get(sessionId)).push(String(d)); }, onData: () => ({ dispose() {} }),
    onExit(cb) { exitCbs.set(sessionId, cb); return { dispose() {} }; },
    kill() { const cb = exitCbs.get(sessionId); if (cb) cb({ exitCode: 0 }); },
    resize: () => {},
  };
}
class TestPtyHost extends PtyHost {
  sweepOrphanedDescendants(_rootPid) {}
  createPty(opts) { spawned.push({ sessionId: opts.sessionId, resumeId: opts.resumeId ?? null }); return makeFakePty(opts.sessionId); }
  reapExitedDescendants(_rootPid) {} async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow() { return null; }
}

function writeFakeTranscript(cwd, engineSessionId) {
  const engineDir = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(cwd)));
  fs.mkdirSync(engineDir, { recursive: true });
  fs.writeFileSync(path.join(engineDir, `${engineSessionId}.jsonl`), "");
}

let n = 0;
function makeHarness(cap = 5) {
  const tag = `h${++n}`;
  const dbFile = path.join(tmpHome, `${tag}.db`);
  const db = new Db(dbFile);
  let sessions;
  const events = {
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onContextStats() {}, onRateLimited() {},
    onBusy(id, busy) { sessions.handleBusyEdge(id, busy); },
    onExit(id) {
      db.setProcessState(id, "exited"); db.setBusy(id, false);
      const exited = db.getSession(id);
      if (exited) sessions.archiveOnExit(exited);
    },
  };
  const host = new TestPtyHost(events);
  // The fake pty has no engine to answer a graceful Ctrl-C, so every stop is a hard kill (the exit path under
  // test — archiveOnExit, the parked marker — is identical; only the escalation timing differs).
  const origStop = host.stop.bind(host);
  host.stop = (id, mode) => origStop(id, "hard");
  const control = new OrchestrationControl();
  sessions = new SessionService(db, host, control);
  const mkWakes = (s, h) => new WakeService({
    db, pty: h, resume: (id) => s.resumeForWake(id),
    enqueueDurable: (id, text, ctx) => s.enqueueSystemNudge(id, text, ctx),
  });
  const wakes = mkWakes(sessions, host);

  const now = new Date().toISOString();
  const P = `wpr-${tag}`;
  const repoDir = path.join(tmpHome, `repo-${tag}`);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-q");
  git(repoDir, "commit", "-q", "--allow-empty", "-m", "init");
  db.insertProject({ id: P, name: P, repoPath: repoDir, vaultPath: repoDir, config: {}, createdAt: now, archivedAt: null });
  const agentId = `${P}-agent`;
  db.insertAgent({ id: agentId, projectId: P, name: "Worker", startupPrompt: "", position: 0 });
  const setCap = (c) => db.setProjectConfig(P, { permission: { startupModeCycles: 0 }, orchestration: { maxConcurrentWorkers: c } });
  setCap(cap);

  const insertManager = (id, projectId = P) => db.insertSession({
    id, projectId, agentId, engineSessionId: `eng-${id}`, title: null, cwd: repoDir,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager",
  });
  const mkTask = (id, projectId = P, columnKey = "in_progress") => db.insertTask({ id, projectId, title: id, body: "", columnKey, position: 1, createdAt: now, updatedAt: now });
  /** A live, resumable worker with a real worktree dir, a real branch and a fake transcript. */
  const makeWorker = (id, parentId, { taskId = `T-${id}`, projectId = P, role = "worker", branch = true } = {}) => {
    const wt = path.join(tmpHome, `wt-${tag}-${id}`);
    fs.mkdirSync(wt, { recursive: true });
    if (taskId && !db.getTask(taskId)) mkTask(taskId, projectId);
    const br = `loom/${taskId}`;
    if (branch) { try { git(repoDir, "branch", br); } catch { /* exists */ } }
    db.insertSession({
      id, projectId, agentId, engineSessionId: null, title: null, cwd: wt, processState: "live", resumability: "resumable",
      busy: false, createdAt: now, lastActivity: now, lastError: null, role, parentSessionId: parentId,
      taskId, branch: br, worktreePath: wt,
    });
    host.spawn({ sessionId: id, cwd: wt, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
    host.deliverHook(id, { hook_event_name: "SessionStart", session_id: `eng-${id}` });
    writeFakeTranscript(wt, `eng-${id}`);
    db.incrementTurnSeq(id); // a worker that already completed a turn: past its kickoff-confirm window
    return id;
  };
  /** A fresh host + SessionService + WakeService over the SAME db: a daemon restart (the in-memory queue is gone). */
  const restart = () => {
    let s2;
    const ev2 = {
      onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
      onContextStats() {}, onRateLimited() {},
      onBusy(id, busy) { s2.handleBusyEdge(id, busy); },
      onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); const e = db.getSession(id); if (e) s2.archiveOnExit(e); },
    };
    const host2 = new TestPtyHost(ev2);
    const st = host2.stop.bind(host2);
    host2.stop = (id, mode) => st(id, "hard");
    s2 = new SessionService(db, host2, new OrchestrationControl());
    return { host: host2, sessions: s2, wakes: mkWakes(s2, host2) };
  };
  return { db, host, sessions, control, wakes, mkWakes, restart, P, repoDir, agentId, now, insertManager, makeWorker, mkTask, setCap, dbFile };
}
const asleep = (h, id) => h.host.isAlive(id) === false;
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const toolClient = async (h, sessionId, role = "manager") => {
  const server = new OrchestrationMcpRouter(h.db, h.sessions, {}, h.host).buildServer(sessionId, role);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "wpmq", version: "0" });
  await client.connect(c);
  return async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
};
const unresolved = (h, id) => h.db.listUnresolvedQueuedMessagesForWorker(id);
const textWrites = (id, needle) => (writes.get(id) ?? []).filter((w) => w.includes(needle)).length;
const writeIndex = (id, needle) => (writes.get(id) ?? []).findIndex((w) => w.includes(needle));
const queuedRows = (h, id) => h.db.listEventsForWorker(id).filter((e) => e.kind === "session_message_queued").length;
/** Resume (via the park's own timed wake, as in production), then let the fake engine boot so the held queue drains. */
const wakeAndReady = async (h, id, minutes = 11) => {
  await h.wakes.tick(new Date(Date.now() + minutes * 60000));
  h.host.markReady(id);
  await new Promise((r) => setTimeout(r, 400));
};

try {
  // ==================== (1) park -> worker_message -> wake resume: truthful result, delivered ONCE ====================
  {
    const h = makeHarness();
    h.insertManager("p1-mgr"); h.makeWorker("p1-w", "p1-mgr");
    const call = await toolClient(h, "p1-mgr");
    const pk = h.sessions.parkWorker("p1-mgr", "p1-w", { minutes: 10 });
    const res = await call("worker_message", { workerSessionId: "p1-w", text: "ATTACKPLAN-ONE" });
    check(`(1) result says parked/queued/on-resume (got ${JSON.stringify(res)})`,
      res.delivered === false && res.reason === "parked" && res.queued === true && res.landsAt === "on-resume" && res.deliveryState === "queued" && res.wakeAt === pk.wakeAt && typeof res.msgId === "string");
    check("(1) the durable session_message_queued row exists (one)", queuedRows(h, "p1-w") === 1 && unresolved(h, "p1-w").length === 1);
    check("(1) nothing was written yet (no pty)", textWrites("p1-w", "ATTACKPLAN-ONE") === 0);
    const st = await call("worker_status", { workerSessionId: "p1-w" });
    check(`(1/5) worker_status directive reads pending for the parked worker (got ${JSON.stringify(st.directive)})`, st.directive?.state === "pending" && st.directive?.msgId === res.msgId);
    await wakeAndReady(h, "p1-w");
    check("(1) after the park wake resumes it, the message is written EXACTLY once", textWrites("p1-w", "ATTACKPLAN-ONE") === 1);
    // park + wake again: the message must NOT come back a second time
    h.sessions.handleBusyEdge("p1-w", false);
    h.sessions.parkWorker("p1-mgr", "p1-w", { minutes: 10 });
    await wakeAndReady(h, "p1-w", 25);
    check("(1) a second park/resume cycle does not redeliver it", textWrites("p1-w", "ATTACKPLAN-ONE") === 1);
  }

  // ==================== (2) park -> message -> DAEMON RESTART -> resume: delivered once ====================
  {
    const h = makeHarness();
    h.insertManager("p2-mgr"); h.makeWorker("p2-w", "p2-mgr");
    h.sessions.parkWorker("p2-mgr", "p2-w", { minutes: 10 });
    const res = h.sessions.messageWorker("p2-mgr", "p2-w", "RESTART-MSG");
    check("(2) pre-restart result is parked", res.reason === "parked" && res.queued === true);
    const r2 = h.restart(); // the old host/queue is gone; only the db survives
    const nudgesToSender = [];
    const origEnq = r2.host.enqueueStdin.bind(r2.host);
    r2.host.enqueueStdin = (id, text, ...rest) => { if (id === "p2-mgr") nudgesToSender.push(String(text)); return origEnq(id, text, ...rest); };
    const boot = r2.sessions.recoverUndeliveredMessagesOnBoot();
    check(`(2) the real boot scan sends NO [loom:undelivered] re-send nudge to the sender for a parked worker's row (got ${JSON.stringify(nudgesToSender.map((t) => t.slice(0, 40)))}, ${JSON.stringify(boot)})`,
      nudgesToSender.length === 0 && boot.senderNudges === 0 && unresolved(h, "p2-w").length === 1);
    await r2.wakes.tick(new Date(Date.now() + 11 * 60000));
    r2.host.markReady("p2-w");
    await new Promise((r) => setTimeout(r, 400));
    check("(2) resumed on the NEW daemon, the message lands exactly once", r2.host.isAlive("p2-w") && textWrites("p2-w", "RESTART-MSG") === 1);
  }

  // ==================== (3) two messages while parked: both, in order, once each ====================
  {
    const h = makeHarness();
    h.insertManager("p3-mgr"); h.makeWorker("p3-w", "p3-mgr");
    h.sessions.parkWorker("p3-mgr", "p3-w", { minutes: 10 });
    const a = h.sessions.messageWorker("p3-mgr", "p3-w", "ORDER-FIRST");
    const b = h.sessions.messageWorker("p3-mgr", "p3-w", "ORDER-SECOND");
    check("(3) both report parked/queued", a.reason === "parked" && b.reason === "parked" && queuedRows(h, "p3-w") === 2);
    await wakeAndReady(h, "p3-w");
    const joined = (writes.get("p3-w") ?? []).join("");
    check("(3) both delivered exactly once", (joined.match(/ORDER-FIRST/g) ?? []).length === 1 && (joined.match(/ORDER-SECOND/g) ?? []).length === 1);
    check("(3) in send order", joined.indexOf("ORDER-FIRST") < joined.indexOf("ORDER-SECOND"));
  }

  // ==================== (4) worker_redirect to a parked worker: supersede, no interrupt ====================
  {
    const h = makeHarness();
    h.insertManager("p4-mgr"); h.makeWorker("p4-w", "p4-mgr");
    const call = await toolClient(h, "p4-mgr");
    h.sessions.parkWorker("p4-mgr", "p4-w", { minutes: 10 });
    await call("worker_message", { workerSessionId: "p4-w", text: "OLD-DIRECTION-A" });
    await call("worker_message", { workerSessionId: "p4-w", text: "OLD-DIRECTION-B" });
    let interrupts = 0;
    const origInt = h.host.interruptForRedirect.bind(h.host);
    h.host.interruptForRedirect = (id) => { interrupts++; return origInt(id); };
    const res = await call("worker_redirect", { workerSessionId: "p4-w", text: "NEW-REDIRECT" });
    check(`(4) redirect result: parked, on-resume, discarded exactly the 2 retired rows, no interrupt (got ${JSON.stringify(res)})`,
      res.delivered === false && res.reason === "parked" && res.queued === true && res.landsAt === "on-resume" && res.interrupting !== true && res.discarded === 2 && interrupts === 0);
    // Card d64cb262: the result names WHAT was discarded, not just how many, so the manager can re-send it.
    const dm = Array.isArray(res.discardedMessages) ? res.discardedMessages : [];
    check(`(4) the redirect result returns the discarded messages' TEXTS, oldest first, each with its msgId (got ${JSON.stringify(res.discardedMessages)})`,
      dm.length === 2 && dm[0].text.includes("OLD-DIRECTION-A") && dm[1].text.includes("OLD-DIRECTION-B") && dm.every((m) => typeof m.msgId === "string" && m.msgId !== res.msgId && m.truncated === undefined)
      && !JSON.stringify(dm).includes("NEW-REDIRECT"));
    check("(4) the advisory points at discardedMessages instead of asking the manager to remember the texts", /discardedMessages/.test(res.advisory ?? ""));
    check("(4) the superseded rows are resolved now; only the redirect remains unresolved", unresolved(h, "p4-w").length === 1);
    const redirectEvent = h.db.listEventsForWorker("p4-w").filter((e) => e.kind === "redirect_worker").pop();
    check(`(4) the redirect_worker event's superseded count is the same total as discarded (got ${redirectEvent?.detail?.superseded})`, redirectEvent?.detail?.superseded === 2);
    const st = await call("worker_status", { workerSessionId: "p4-w" });
    check("(4/5) directive tracks the redirect as pending", st.directive?.state === "pending" && st.directive?.msgId === res.msgId);
    await wakeAndReady(h, "p4-w");
    check("(4) on resume ONLY the redirect lands, once; the superseded messages never do",
      textWrites("p4-w", "NEW-REDIRECT") === 1 && textWrites("p4-w", "OLD-DIRECTION-A") === 0 && textWrites("p4-w", "OLD-DIRECTION-B") === 0);
  }

  // ==================== (4b) card d64cb262: discarded texts — empty-queue control + per-message cap ====================
  {
    const h = makeHarness();
    h.insertManager("p4b-mgr"); h.makeWorker("p4b-w", "p4b-mgr"); h.makeWorker("p4b-w2", "p4b-mgr");
    const call = await toolClient(h, "p4b-mgr");
    h.sessions.parkWorker("p4b-mgr", "p4b-w", { minutes: 10 });
    const empty = await call("worker_redirect", { workerSessionId: "p4b-w", text: "REDIRECT-INTO-EMPTY-QUEUE" });
    check(`(4b) empty queue: discarded 0 and NO discardedMessages key (got ${JSON.stringify(empty)})`, empty.reason === "parked" && empty.discarded === 0 && !("discardedMessages" in empty) && !("advisory" in empty));
    h.sessions.parkWorker("p4b-mgr", "p4b-w2", { minutes: 10 });
    await call("worker_message", { workerSessionId: "p4b-w2", text: "BIG-" + "x".repeat(6000) });
    const big = await call("worker_redirect", { workerSessionId: "p4b-w2", text: "SMALL-REDIRECT" });
    const m0 = big.discardedMessages?.[0];
    check(`(4b) an oversized discarded text is capped and flagged truncated (len ${m0?.text?.length}, truncated ${m0?.truncated})`, big.discarded === 1 && m0?.truncated === true && m0.text.length === 4000 && m0.text.includes("BIG-"));
  }

  // ==================== (5) a STOPPED (not parked) worker still answers session-dead/dropped ====================
  {
    const h = makeHarness();
    h.insertManager("p5-mgr"); h.makeWorker("p5-w", "p5-mgr");
    const call = await toolClient(h, "p5-mgr");
    await h.sessions.stopWorker("p5-mgr", "p5-w", "hard");
    const res = await call("worker_message", { workerSessionId: "p5-w", text: "TO-A-STOPPED-WORKER" });
    check(`(5) stopped worker: session-dead / dropped / queued:false, unchanged (got ${JSON.stringify(res)})`,
      res.delivered === false && res.reason === "session-dead" && res.queued === false && res.deliveryState === "dropped");
  }

  // ==================== (6) Platform Lead session_message to a parked worker: queued, not boarded ====================
  {
    const h = makeHarness();
    h.insertManager("p6-mgr"); h.makeWorker("p6-w", "p6-mgr");
    const pk = h.sessions.parkWorker("p6-mgr", "p6-w", { minutes: 10 });
    const tasksBefore = h.db.listTasks(h.P).length;
    const res = h.sessions.messageSessionAsPlatform("p6-w", "LEAD-NOTE", "lead-sess");
    check(`(6) session_message: queued/parked/on-resume, NOT boarded (got ${JSON.stringify(res)})`,
      res.deliveryStatus === "queued" && res.reason === "parked" && res.landsAt === "on-resume" && res.wakeAt === pk.wakeAt && res.taskId === undefined);
    check("(6) no board card was filed", h.db.listTasks(h.P).length === tasksBefore);
    await wakeAndReady(h, "p6-w");
    check("(6) the note lands on resume, exactly once", textWrites("p6-w", "LEAD-NOTE") === 1);
  }

  // ==================== (7) the card's live sequence: unpark -> park_me (timed) -> message -> wake ====================
  {
    const h = makeHarness();
    h.insertManager("p7-mgr"); h.makeWorker("p7-w", "p7-mgr");
    h.sessions.parkWorker("p7-mgr", "p7-w", { minutes: 10 });
    const up = await h.sessions.resumeWorkerForManager("p7-mgr", "p7-w", { source: "unpark", nudge: "round 2" });
    check("(7) unparked", up.resumed === true && !h.db.isWorkerParked("p7-w"));
    const s = h.sessions.parkSelf("p7-w", { minutes: 40, note: "park_me" });
    h.sessions.handleBusyEdge("p7-w", false); // its turn ends: it parks itself
    check("(7) self-parked at the idle edge", asleep(h, "p7-w") && h.db.isWorkerParked("p7-w"));
    const res = h.sessions.messageWorker("p7-mgr", "p7-w", "ATTACKPLAN-SCHEDULE");
    check("(7) message to the self-parked worker reports parked with the park_me wakeAt", res.reason === "parked" && res.queued === true && res.wakeAt === h.db.getWake(s.wakeId).wakeAt);
    await h.wakes.tick(new Date(Date.now() + 41 * 60000));
    h.host.markReady("p7-w");
    await new Promise((r) => setTimeout(r, 400));
    check("(7) the park_me wake resumes it and the schedule lands exactly once", textWrites("p7-w", "ATTACKPLAN-SCHEDULE") === 1);
  }

  // ==================== (8) a settle-wake auto-cancel never deletes a parked worker's OWN timed wake ====================
  {
    const h = makeHarness();
    h.insertManager("p8-mgr"); h.makeWorker("p8-w", "p8-mgr");
    const opStartedAt = new Date(Date.now() - 60000).toISOString();
    const pk = h.sessions.parkWorker("p8-mgr", "p8-w", { minutes: 10 });
    h.db.insertWake({ id: "p8-fallback", sessionId: "p8-w", wakeAt: new Date(Date.now() + 600000).toISOString(), note: "fallback wake_me", createdAt: new Date().toISOString() });
    h.sessions.autoCancelSettleWakes("p8-w", opStartedAt, "op-8");
    check("(8) the park's own wake survives the settle sweep (a park stays bounded)", !!h.db.getWake(pk.wakeId));
    check("(8 control) an unrelated fallback wake created after the op started IS still swept", !h.db.getWake("p8-fallback"));
  }
} catch (e) {
  console.error("UNEXPECTED", e);
  failures++;
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
process.exit(failures === 0 ? 0 : 1);

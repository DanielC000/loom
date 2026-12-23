import "./_guard.mjs";
// Card 4bd01bb0 — while the owner's pause (or a kill-all) stands, a manager must not bring a worker process up, the
// owner still can, and the cap queue neither restarts after a kill-all nor sits after a pause is lifted.
// Real Db + SessionService + git; fake pty. CLAUDE-FREE, NETWORK-FREE.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, cleanupPathSync, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("pausedres-");
requireHermeticEnv();
process.env.LOOM_MCP_READY_TIMEOUT_MS = "25";
process.env.LOOM_GRACEFUL_GAP_MS = "50";
process.env.LOOM_GRACEFUL_RETRY_MS = "150";
process.env.LOOM_GRACEFUL_KILL_MS = "300";
process.env.CODEX_HOME = path.join(process.env.LOOM_HOME, "codex-home");
// Engine transcripts (what a resume requires) live under the home dir.
const sandboxHome = path.join(process.env.LOOM_HOME, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { WakeService } = await import("../dist/orchestration/wake.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
const { UsageLimitError } = await import("../dist/orchestration/usage-awareness.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 400)}` : ""}`); if (!cond) failures++; };

const repo = path.join(os.tmpdir(), `loom-pausedres-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# paused-resume\n");
execSync(`git init -q && git config user.email pr@loom && git config user.name pr`, { cwd: repo });
commitAll(repo, "init", "-c user.email=pr@loom -c user.name=pr");

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "p", name: "P", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 40 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "p", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "p", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
db.insertSession({ id: "mgr", projectId: "p", agentId: "agentMgr", engineSessionId: "eng-mgr", title: null, cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });

class Host extends createSeamHost(PtyHost) {
  getPid() { return 4242; }
  async verifyRootDeadOrForceKill() {
    return { pid: 4242, dead: true, identityConfirmed: true, forceKilled: false, checkFailed: false, identity: "confirmed" };
  }
}
const host = new Host({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
});
const control = new OrchestrationControl();
const svc = new SessionService(db, host, control, {});

/** Every durable message/nudge Loom addressed to anyone. */
const notices = [];
for (const name of ["enqueueDurableMessage", "enqueueDurableNudge"]) {
  const orig = svc[name].bind(svc);
  svc[name] = (to, ...rest) => {
    notices.push({ to, text: rest.find((r) => typeof r === "string" && r.startsWith("[loom:")) ?? "" });
    return orig(to, ...rest);
  };
}

let n = 0;
const newTask = (title) => {
  const id = randomUUID();
  db.insertTask({ id, projectId: "p", title, body: "", columnKey: "backlog", position: ++n, priority: "p2", createdAt: now, updatedAt: now });
  return id;
};
const rowsFor = (taskId) => db.listAllSessions().filter((s) => s.taskId === taskId);
const liveWorkers = () => db.listAllSessions().filter((s) => s.role === "worker" && s.processState === "live");
const clearQueue = () => { for (const e of svc.capQueue.listByManager("mgr")) svc.capQueue.clearByOpId("mgr", e.opId); };
const unpause = () => { control.resume("global"); control.resume("mgr"); };
const reset = async () => { await svc.killAllWorkers(); clearQueue(); unpause(); clearQueue(); notices.length = 0; };

const until = async (cond, ms = 20000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) return false;
    await new Promise((res) => setTimeout(res, 5));
  }
  return true;
};
const waitExited = async (id) => {
  if (!(await until(() => !host.isAlive(id) && db.getSession(id).processState === "exited"))) throw new Error(`worker ${id} never exited`);
};

/** A live worker that a later resume() can bring back: engine id + transcript. */
const liveWorker = async (tag) => {
  const taskId = newTask(tag);
  const w = await svc.spawnWorker("mgr", { agentId: "agentDev", taskId, kickoffPrompt: "go" });
  const engineId = randomUUID();
  db.setEngineSessionId(w.id, engineId);
  const dir = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(w.worktreePath)));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${engineId}.jsonl`), "");
  return { w, taskId };
};
const stoppedWorker = async (tag) => {
  const r = await liveWorker(tag);
  await svc.stopWorker("mgr", r.w.id, "hard");
  await waitExited(r.w.id);
  return r;
};
const dueWake = (id) => db.insertWake({ id: randomUUID(), sessionId: id, wakeAt: new Date(Date.now() - 1000).toISOString(), note: "n", createdAt: now });
/** The park marker first, as parkCore files it before the stop, plus its timed wake. */
const parkedWorker = async (tag) => {
  const r = await liveWorker(tag);
  db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr", workerSessionId: r.w.id, taskId: r.taskId, kind: "worker_parked", detail: {} });
  dueWake(r.w.id);
  host.stop(r.w.id, "hard");
  await waitExited(r.w.id);
  return r;
};
const mergedWorker = async (tag) => {
  const r = await stoppedWorker(tag);
  db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr", workerSessionId: r.w.id, taskId: r.taskId, kind: "merge_done", detail: {} });
  return r;
};

const attempt = async (fn) => {
  try { return { out: await fn() }; } catch (e) { return { error: e.message }; }
};
/** The manager's tools. `refused`/`text` normalise the structured refusal and the thrown one. */
const tools = {
  worker_resume: async (id) => {
    const r = await attempt(() => svc.resumeWorkerForManager("mgr", id, { source: "resume_tool" }));
    return { refused: !!r.error || r.out?.resumed === false, text: r.error ?? r.out?.message ?? "" };
  },
  worker_unpark: async (id) => {
    const r = await attempt(() => svc.resumeWorkerForManager("mgr", id, { source: "unpark" }));
    return { refused: !!r.error || r.out?.resumed === false, text: r.error ?? r.out?.message ?? "" };
  },
  worker_recycle: async (id) => {
    const r = await attempt(() => svc.recycleWorker("mgr", id, "HANDOFF carry on"));
    return { refused: !!r.error, text: r.error ?? "" };
  },
  worker_revive: async (id) => {
    const r = await attempt(() => svc.reviveWorker("mgr", { workerSessionId: id, taskId: newTask("follow-up") }));
    return { refused: !!r.error, text: r.error ?? "" };
  },
  "due park wake": async (id) => {
    const r = await attempt(() => svc.resumeForWake(id));
    return { refused: !!r.error, text: r.error ?? "" };
  },
  "due wake (not parked)": async (id) => {
    const r = await attempt(() => svc.resumeForWake(id));
    return { refused: !!r.error, text: r.error ?? "" };
  },
};
const setups = {
  worker_resume: stoppedWorker,
  worker_unpark: parkedWorker,
  worker_recycle: stoppedWorker,
  worker_revive: mergedWorker,
  "due park wake": parkedWorker,
  "due wake (not parked)": async (tag) => {
    const r = await liveWorker(tag);
    host.stop(r.w.id, "hard");
    await waitExited(r.w.id);
    dueWake(r.w.id);
    return r;
  },
};
const pauses = {
  "global pause": () => control.pause("global"),
  "manager pause": () => control.pause("mgr"),
  "kill-all": () => svc.killAllWorkers(),
};

// ---- (C) control: unpaused, every tool brings a worker process up
let k = 0;
for (const [tool, call] of Object.entries(tools)) {
  const { w } = await setups[tool](`C-${++k}`);
  const r = await call(w.id);
  check(`(C ${tool}) control: unpaused, it starts a worker`, !r.refused && liveWorkers().length === 1, r.text);
  await reset();
}

// ---- (P) paused: no manager tool or wake brings a stopped worker up
for (const [pause, apply] of Object.entries(pauses)) {
  for (const [tool, call] of Object.entries(tools)) {
    const tag = `P ${pause}, ${tool}`;
    const { w } = await setups[tool](`P-${++k}`);
    await apply();
    const r = await call(w.id);
    check(`(${tag}) no worker process comes up`, liveWorkers().length === 0, liveWorkers().map((s) => s.id));
    check(`(${tag}) refused`, r.refused, r.text);
    // A wake has no caller to read a refusal.
    if (!tool.startsWith("due")) check(`(${tag}) the refusal names the pause and the owner`, /paused/i.test(r.text) && /owner/i.test(r.text), r.text);
    if (tool === "worker_revive") check(`(${tag}) refused on entry, before any worktree is cut`, !/after the worktree/.test(r.text), r.text);
    if (tool === "worker_recycle") check(`(${tag}) refused on entry, before any teardown`, !db.listEventsForWorker(w.id).some((e) => e.kind === "recycle_begin"));
    await reset();
  }
}

// ---- (PF) the pause is the first thing a paused manager hears, not a follow-on reason
{
  const { w } = await mergedWorker("PF");
  control.pause("global");
  const r = await tools.worker_resume(w.id);
  check("(PF) worker_resume of a merged worker under a pause names the pause", /paused/.test(r.text), r.text);
  control.resume("global");
  const after = await tools.worker_resume(w.id);
  check("(PF control) unpaused, it names the merge", after.refused && /merged/.test(after.text), after.text);
  await reset();
}

// ---- (PL) a pause landing inside worker_resume's awaits
{
  const { w } = await stoppedWorker("PL");
  const p = tools.worker_resume(w.id);
  control.pause("global"); // the call is at its first await
  const r = await p;
  check("(PL) a pause during worker_resume refuses it", r.refused && liveWorkers().length === 0, r.text || liveWorkers().length);
  await reset();
}

// ---- (A) what stays allowed while paused
for (const [pause, apply] of [["global pause", pauses["global pause"]], ["manager pause", pauses["manager pause"]]]) {
  const { w, taskId } = await liveWorker(`A-recycle-${++k}`);
  await apply();
  const r = await tools.worker_recycle(w.id);
  check(`(A ${pause}) recycling a LIVE worker is allowed and adds no worker`, !r.refused && liveWorkers().length === 1 && rowsFor(taskId).length === 2, r.text);
  await reset();
}
for (const [pause, apply] of Object.entries(pauses)) {
  const { w } = await stoppedWorker(`A-owner-${++k}`);
  await apply();
  const r = await attempt(() => svc.resume(w.id, { allowSuperseded: true, origin: "rest", caller: { kind: "human" } }));
  check(`(A ${pause}) the owner's own resume still works`, !r.error && host.isAlive(w.id), r.error);
  await reset();
}

// ---- (Q) the cap queue
const queue = (tag) => {
  const taskId = newTask(tag);
  svc.capQueue.record("mgr", "agentDev", taskId, "go", {});
  return taskId;
};
{
  const a = queue("Q-kill-a"), b = queue("Q-kill-b");
  await svc.killAllWorkers();
  check("(QK) a kill-all drops the waiting entries", svc.capQueue.listByManager("mgr").length === 0, svc.capQueue.listByManager("mgr").map((e) => e.taskId));
  const told = notices.filter((x) => x.to === "mgr" && x.text.includes(a) && x.text.includes(b));
  check("(QK) one notice tells the manager both cards", told.length === 1, notices);
  unpause();
  await svc.maybeDrainCapQueue("mgr");
  check("(QK) nothing starts once the owner resumes", rowsFor(a).length === 0 && rowsFor(b).length === 0, [rowsFor(a).length, rowsFor(b).length]);
  await reset();
}
for (const scope of ["global", "mgr"]) {
  const taskId = queue(`Q-drain-${scope}`);
  control.pause(scope);
  await svc.maybeDrainCapQueue("mgr");
  check(`(QD ${scope}) precondition: the pause holds the entry`, rowsFor(taskId).length === 0 && svc.capQueue.listByManager("mgr").length === 1);
  control.resume(scope); // no worker exit and no other trigger
  check(`(QD ${scope}) lifting the pause drains the queue`, await until(() => rowsFor(taskId).some((s) => s.processState === "live"), 5000), svc.capQueue.listByManager("mgr").map((e) => e.taskId));
  await reset();
}
{
  // Two drains racing for one slot start one worker (guards the drain-on-resume design).
  db.setProjectConfig("p", { orchestration: { maxConcurrentWorkers: 1 } });
  check("(QR) precondition: the cap is one", svc.getWorkerCapacity("mgr").cap === 1, svc.getWorkerCapacity("mgr"));
  const a = queue("Q-race-a"), b = queue("Q-race-b");
  await Promise.all([svc.maybeDrainCapQueue("mgr"), svc.maybeDrainCapQueue("mgr")]);
  check("(QR) two concurrent drains start one worker for one slot", liveWorkers().length === 1 && rowsFor(a).length + rowsFor(b).length === 1, liveWorkers().length);
  check("(QR) and the other entry stays queued", svc.capQueue.listByManager("mgr").length === 1, svc.capQueue.listByManager("mgr").length);
  db.setProjectConfig("p", { orchestration: { maxConcurrentWorkers: 40 } });
  await reset();
}

// ---- (R) recycle: what was running at entry decides
{
  const { w } = await liveWorker("R-middle");
  const p = tools.worker_recycle(w.id);
  control.pause("global"); // the call is at its first await
  await svc.stopWorker("mgr", w.id, "hard"); // someone else stops the predecessor meanwhile
  const r = await p;
  check("(R middle) live at entry, stopped by someone else during the call: a plain pause lets it finish", !r.refused && liveWorkers().length === 1, r.text || liveWorkers().length);
  await reset();
}
{
  const { w, taskId } = await stoppedWorker("R-late");
  const p = tools.worker_recycle(w.id);
  control.pause("global");
  const r = await p;
  check("(R late) stopped at entry, paused during the call: refused after the teardown", r.refused && liveWorkers().length === 0 && rowsFor(taskId).length === 1, r.text || liveWorkers().length);
  check("(R late) the refusal says the worker isn't running", /isn't running/.test(r.text) && /paused/.test(r.text), r.text);
  check("(R late) the manager still receives the handoff", notices.some((x) => x.to === "mgr" && x.text.includes("HANDOFF carry on")), notices);
  await reset();
}
{
  const { w } = await liveWorker("R-retired");
  svc.retireWorkerSession(w.id, "test"); // retired, pty not yet gone (the moment after a kill)
  control.pause("global");
  check("(R retired) precondition: the pty still reads alive", host.isAlive(w.id));
  const r = await tools.worker_recycle(w.id);
  check("(R retired) a retired predecessor is refused under a pause", r.refused && /isn't running/.test(r.text), r.text);
  host.stop(w.id, "hard");
  await waitExited(w.id);
  await reset();
}

// ---- (W) a held wake fires once after the lift, and says it is late
{
  const delivered = [];
  const wakes = new WakeService({
    db, pty: host, resume: (id) => svc.resumeForWake(id), isUsageLimited: () => false,
    enqueueDurable: (_id, text) => { delivered.push(text); return { delivered: true }; },
  });
  const { w } = await setups["due wake (not parked)"]("W-late");
  control.pause("global");
  await wakes.tick();
  check("(W) paused: the wake is kept, not dropped", db.listWakesForSession(w.id).length === 1 && liveWorkers().length === 0 && delivered.length === 0, [db.listWakesForSession(w.id).length, delivered.length]);
  control.resume("global");
  await wakes.tick();
  await wakes.tick();
  check("(W) after the lift it fires once", delivered.length === 1 && liveWorkers().length === 1 && db.listWakesForSession(w.id).length === 0, delivered);
  check("(W) and says it is late", /It is late: it was due at .* held while orchestration was paused/.test(delivered[0] ?? ""), delivered[0]);
  await reset();
  delivered.length = 0;
  await setups["due wake (not parked)"]("W-ontime");
  await wakes.tick();
  check("(W) control: a wake that was never held says nothing about lateness", delivered.length === 1 && !/It is late/.test(delivered[0]), delivered);
  await reset();
}

// ---- (QT) the expiry notice says so when the entry expired under a pause
{
  let skew = 0;
  const clock = () => Date.now() + skew;
  control.now = clock;
  svc.capQueue.now = clock;
  const reaped = (taskId) => notices.find((x) => x.text.startsWith("[loom:cap-queue-ttl-reaped]") && x.text.includes(taskId))?.text;
  const expired = async (tag, during) => {
    const taskId = queue(tag);
    await during();
    await svc.maybeDrainCapQueue("mgr");
    await until(() => !!reaped(taskId), 5000);
    return reaped(taskId);
  };
  for (const scope of ["global", "mgr"]) {
    const text = await expired(`QT-${scope}`, () => { control.pause(scope); skew += 31 * 60_000; control.resume(scope); });
    check(`(QT ${scope}) expired while paused: the notice says so`, /expired while orchestration was paused/.test(text ?? ""), text);
    await reset();
  }
  const lifted = await expired("QT-lifted", () => { control.pause("global"); control.resume("global"); skew += 31 * 60_000; });
  check("(QT control) a pause lifted before the expiry is not blamed", !!lifted && !/while orchestration was paused/.test(lifted), lifted);
  delete control.now;
  control.now = Date.now;
  svc.capQueue.now = Date.now;
  await reset();
}

// ---- (QM) a global resume drains only the managers that are neither paused nor gone
const otherManager = (id, processState) => db.insertSession({ id, projectId: "p", agentId: "agentMgr", engineSessionId: `eng-${id}`, title: null, cwd: repo, processState, resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });
otherManager("mgrHeld", "live");
otherManager("mgrGone", "exited");
const queueUnder = (managerId, tag) => {
  const taskId = newTask(tag);
  svc.capQueue.record(managerId, "agentDev", taskId, "go", {});
  return taskId;
};
const clearOthers = () => { for (const id of ["mgrHeld", "mgrGone"]) for (const e of svc.capQueue.listByManager(id)) svc.capQueue.clearByOpId(id, e.opId); };
{
  const gone = queueUnder("mgrGone", "QM-gone"), held = queueUnder("mgrHeld", "QM-held"), free = queue("QM-free");
  control.pause("global");
  control.pause("mgrHeld");
  control.resume("global");
  check("(QM) the unpaused manager drains", await until(() => rowsFor(free).some((s) => s.processState === "live"), 5000));
  check("(QM) a still-paused manager's entry waits", rowsFor(held).length === 0 && svc.capQueue.listByManager("mgrHeld").length === 1, rowsFor(held).length);
  check("(QM) nothing spawns under a manager that is gone", rowsFor(gone).length === 0 && svc.capQueue.listByManager("mgrGone").length === 1, rowsFor(gone).length);
  control.resume("mgrHeld");
  await until(() => rowsFor(held).some((s) => s.processState === "live"), 5000);
  clearOthers();
  await reset();
}
{
  // The listener runs after resume() returns and its fault stays inside.
  const real = control.resumeListener;
  let ran = false, threw = "";
  control.resumeListener = () => { ran = true; throw new Error("listener blew up"); };
  control.pause("global");
  try { control.resume("global"); } catch (e) { threw = e.message; }
  const ranInside = ran;
  await until(() => ran, 5000);
  check("(QL) the resume listener runs outside resume(), and cannot throw into it", !ranInside && ran && !threw, { ranInside, ran, threw });
  control.resumeListener = real;
}

// ---- (QK) kill-all drop: a gone manager is logged, and a fault never keeps a worker resumable
{
  const gone = queueUnder("mgrGone", "QK-gone");
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...a) => { warned.push(a.join(" ")); };
  try { await svc.killAllWorkers(); } finally { console.warn = realWarn; }
  check("(QK gone) its entry is dropped and logged", svc.capQueue.listByManager("mgrGone").length === 0 && warned.some((l) => l.includes(gone)), warned);
  check("(QK gone) and gets no notice", !notices.some((x) => x.to === "mgrGone"), notices);
  await reset();
}
for (const [tag, breakIt, repair, names] of [
  ["QK take", () => { svc.capQueue.takeAll = () => { throw new Error("queue blew up"); }; }, () => { delete svc.capQueue.takeAll; }, /dropping the queued spawns/],
  ["QK notice", () => { const orig = svc.enqueueDurableMessage; svc.enqueueDurableMessage = () => { svc.enqueueDurableMessage = orig; throw new Error("database is locked"); }; }, () => {}, /notice to mgr/],
]) {
  const { w } = await liveWorker(tag);
  queue(`${tag}-queued`);
  breakIt();
  const incomplete = [];
  let error;
  try { await svc.killAllWorkers(incomplete); } catch (e) { error = e.message; }
  repair();
  check(`(${tag}) the kill still succeeds and names the fault`, !error && incomplete.some((l) => names.test(l)), error ?? incomplete);
  check(`(${tag}) the live worker is down and barred`, !host.isAlive(w.id) && db.isWorkerRetirementActive(w.id));
  await reset();
}

// ---- (PQ) a popped entry is out of the registry while its refused taskless spawn is cleaned up
const queuedTaskless = () => svc.capQueue.record("mgr", "agentDev", null, "taskless queued", {}).opId;
/** Drain one taskless entry that gets refused late, running `during` inside the refused spawn's cleanup. */
const drainHeldInCleanup = async (arm, during) => {
  const orig = svc.discardRefusedTasklessCut;
  let held = 0;
  svc.discardRefusedTasklessCut = async (...a) => {
    if (held++ === 0) await during(); // only the first cleanup is held
    return orig.apply(svc, a);
  };
  try {
    const p = svc.maybeDrainCapQueue("mgr");
    arm?.(); // the drain has popped and the spawn is at its first await
    await p;
  } finally { delete svc.discardRefusedTasklessCut; }
  return held;
};
const droppedNotice = (opId) => notices.filter((x) => x.to === "mgr" && x.text.startsWith("[loom:cap-queue-dropped]") && x.text.includes(opId));
const lateUsageLimit = () => {
  let calls = 0;
  svc.parkForUsageLimit = () => (++calls === 2 ? new UsageLimitError() : undefined); // 1 = entry check, 2 = late
};
const killThenResume = async () => { await svc.killAllWorkers(); unpause(); };
for (const [tag, before, arm, during] of [
  ["PQ pause, kill, resume", null, () => control.pause("global"), killThenResume],
  ["PQ pause, kill", null, () => control.pause("global"), () => svc.killAllWorkers()],
  ["PQ usage limit, kill, resume", lateUsageLimit, null, killThenResume],
]) {
  const opId = queuedTaskless();
  before?.(); // the entry usage check runs before drainCapQueueOf first yields
  const held = await drainHeldInCleanup(arm, during);
  delete svc.parkForUsageLimit;
  check(`(${tag}) precondition: the refused spawn was cleaned up once`, held === 1, held);
  check(`(${tag}) the killed entry is not put back`, svc.capQueue.listByManager("mgr").length === 0, svc.capQueue.listByManager("mgr").length);
  check(`(${tag}) the manager is told once that the kill-all dropped it`, droppedNotice(opId).length === 1, notices);
  const cancel = svc.cancelCapQueuedSpawn("mgr", opId);
  check(`(${tag}) worker_stop on it names the kill`, cancel.reason === "killed", cancel);
  unpause();
  await svc.maybeDrainCapQueue("mgr");
  check(`(${tag}) nothing starts after the resume`, liveWorkers().length === 0, liveWorkers().length);
  await reset();
}

// ---- (PK) a kill-all with no pause before it, while a popped entry is being created
for (const [tag, during] of [["PK kill", async () => {}], ["PK kill, resume", async () => unpause()]]) {
  const opId = queuedTaskless();
  let kill;
  const held = await drainHeldInCleanup(() => { kill = svc.killAllWorkers(); }, during);
  await kill;
  check(`(${tag}) precondition: the refused spawn was cleaned up once`, held === 1, held);
  check(`(${tag}) the manager is told once that the kill-all dropped it`, droppedNotice(opId).length === 1, notices);
  check(`(${tag}) and gets no autofire-failed notice`, !notices.some((x) => x.text.startsWith("[loom:cap-queue-autofire-failed]")), notices);
  const cancel = svc.cancelCapQueuedSpawn("mgr", opId);
  check(`(${tag}) worker_stop on it names the kill`, cancel.reason === "killed", cancel);
  await reset();
}
{
  // The spawn fails for its own reason after a kill-all: the kill still owns the entry.
  const opId = queuedTaskless();
  svc.spawnWorker = async () => { await svc.killAllWorkers(); throw new Error("worktree create failed"); };
  try { await svc.maybeDrainCapQueue("mgr"); } finally { delete svc.spawnWorker; }
  check("(PK other error) the kill-all notice is sent, not autofire-failed", droppedNotice(opId).length === 1 && !notices.some((x) => x.text.startsWith("[loom:cap-queue-autofire-failed]")), notices);
  check("(PK other error) worker_stop names the kill", svc.cancelCapQueuedSpawn("mgr", opId).reason === "killed");
  await reset();
}

// ---- (PM) a manual spawn holds the only slot while a pause and its lift pass
for (const [tag, lift] of [["PM lifted", true], ["PM still paused", false]]) {
  db.setProjectConfig("p", { orchestration: { maxConcurrentWorkers: 1 } });
  const orig = svc.discardRefusedTasklessCut;
  let queued, held = 0;
  svc.discardRefusedTasklessCut = async (...a) => {
    held++;
    queued = queue(tag);
    if (lift) control.resume("global");
    await new Promise((res) => setImmediate(res)); // the lift's own drain found the slot taken
    return orig.apply(svc, a);
  };
  const manual = svc.spawnWorker("mgr", { agentId: "agentDev", kickoffPrompt: "manual" });
  control.pause("global");
  let err = "";
  try { await manual; } catch (e) { err = e.message; } finally { delete svc.discardRefusedTasklessCut; }
  check(`(${tag}) precondition: the manual spawn was refused and cleaned up once`, held === 1 && /paused/.test(err), [held, err]);
  const started = await until(() => rowsFor(queued).some((s) => s.processState === "live"), lift ? 10000 : 1000);
  check(`(${tag}) ${lift ? "the queued entry starts when the slot is released" : "nothing starts"}`, started === lift, svc.capQueue.listByManager("mgr").length);
  db.setProjectConfig("p", { orchestration: { maxConcurrentWorkers: 40 } });
  await reset();
}

// ---- (PR) a pause lifted while that cleanup runs: the lift's drain found nothing
{
  db.setProjectConfig("p", { orchestration: { maxConcurrentWorkers: 1 } });
  queuedTaskless(); queuedTaskless();
  const held = await drainHeldInCleanup(() => control.pause("global"), async () => {
    control.resume("global");
    await new Promise((res) => setImmediate(res)); // the lift's own drain has run
  });
  check("(PR) precondition: the refused spawn was cleaned up once", held === 1, held);
  check("(PR) the entry put back is started with no other trigger", await until(() => liveWorkers().length === 1, 10000), liveWorkers().length);
  await until(() => liveWorkers().length > 1, 1000);
  check("(PR) once, and the cap holds", liveWorkers().length === 1 && svc.capQueue.listByManager("mgr").length === 1, [liveWorkers().length, svc.capQueue.listByManager("mgr").length]);
  db.setProjectConfig("p", { orchestration: { maxConcurrentWorkers: 40 } });
  await reset();
}

// ---- (QO) the kill-all queue drop comes after the live workers are stopped and barred
{
  const { w } = await liveWorker("QO");
  queue("QO-queued");
  const stopped = new Set();
  const realStop = host.stop;
  host.stop = (id, mode) => { stopped.add(id); return realStop.call(host, id, mode); };
  let seen;
  svc.capQueue.takeAll = () => {
    seen = { stopped: stopped.has(w.id), barred: db.isWorkerRetirementActive(w.id) };
    delete svc.capQueue.takeAll;
    return svc.capQueue.takeAll();
  };
  await svc.killAllWorkers();
  delete host.stop;
  check("(QO) when the queue is emptied the live worker is already stopped and barred", seen?.stopped === true && seen?.barred === true, seen);
  await reset();
}

// ---- (QS) worker_stop on an entry a kill-all dropped says so, under a recycle successor too
{
  const taskId = newTask("QS");
  const { opId } = svc.capQueue.record("mgr", "agentDev", taskId, "go", {});
  await svc.killAllWorkers();
  const own = svc.cancelCapQueuedSpawn("mgr", opId);
  check("(QS) the reason is the kill-all", own.outcome === "not-cancelled" && own.reason === "killed", own);
  svc.capQueue.reparent("mgr", "mgrNext");
  const next = svc.cancelCapQueuedSpawn("mgrNext", opId);
  check("(QS) and the successor hears the same", next.reason === "killed", next);
  await reset();
}

// ---- (RT) a recycle refused late gives recovery advice that agrees with its error
{
  const router = new OrchestrationMcpRouter(db, svc).buildServer("mgr", "manager");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await router.connect(serverT);
  const client = new Client({ name: "paused-recycle-test", version: "0" });
  await client.connect(clientT);
  for (const [tag, halt, standing] of [["RT pause", () => control.pause("global"), "pause"], ["RT kill", () => { void svc.killAllWorkers(); }, "kill-all"]]) {
    const { w } = await stoppedWorker(tag);
    const realAppend = db.appendEvent;
    let halted = false;
    db.appendEvent = (ev) => {
      if (ev.kind === "recycle_begin" && !halted) { halted = true; halt(); }
      return realAppend.call(db, ev);
    };
    const res = await client.callTool({ name: "worker_recycle", arguments: { workerSessionId: w.id, handoffSummary: "HANDOFF" } });
    delete db.appendEvent;
    const out = JSON.parse(res.content[0].text);
    check(`(${tag}) precondition: refused after the teardown`, halted && out.predecessorStopped === true, out);
    check(`(${tag}) the recovery waits for the owner`, /owner/.test(out.recovery ?? "") && !/safer retry/.test(out.recovery ?? ""), out.recovery);
    check(`(${tag}) and names what stands`, (out.recovery ?? "").includes(`while the ${standing} stands`), out.recovery);
    await reset();
  }
  await client.close();
}

cleanupPathSync(repo);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);

import "./_guard.mjs";
// Card 35564f3c — a kill-all, pause, card change or usage limit landing INSIDE an await must stop what is being
// created: (K..U) worker spawn inside `git worktree add`, (Q) the cap-queue drain, (R) worker recycle inside the
// predecessor's teardown, (I) in-place resume after the old process exits, (A) an Agent Run inside its snapshot.
// Real Db + SessionService + git; fake pty. CLAUDE-FREE, NETWORK-FREE.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, cleanupPathSync, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { gitSubSubcommand } from "./_git-argv.mjs";

useOwnLoomHome("latehalt-");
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
const { RUNS_DIR } = await import("../dist/paths.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
const { recordClaudeRateLimit, clearClaudeRateLimit } = await import("../dist/orchestration/usage-awareness.js");
const { simpleGit: realSimpleGit } = await import("simple-git");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 600)}` : ""}`); if (!cond) failures++; };

const repo = path.join(os.tmpdir(), `loom-latehalt-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# late-halt\n");
execSync(`git init -q && git config user.email lh@loom && git config user.name lh`, { cwd: repo });
commitAll(repo, "init", "-c user.email=lh@loom -c user.name=lh");

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "p", name: "P", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 40 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "p", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "p", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
db.insertAgent({ id: "agentRun", projectId: "p", name: "Run", startupPrompt: "RUN", position: 2, profileId: null, endpoint: true, ioSchema: null });
const manager = (id, extra = {}) => db.insertSession({ id, projectId: "p", agentId: "agentMgr", engineSessionId: `eng-${id}`, title: null, cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0, ...extra });
manager("mgr");

let cutHook = null;
let recycleHook = null;
let exitHook = null;
const gitFactory = (repoPathArg) => {
  const real = realSimpleGit(repoPathArg);
  return {
    raw: async (args) => {
      const { sub, subSub } = gitSubSubcommand(args);
      const out = await real.raw(args);
      if (sub === "worktree" && subSub === "add" && cutHook) { const h = cutHook; cutHook = null; h(); }
      return out;
    },
  };
};
class Host extends createSeamHost(PtyHost) {
  spawned = [];
  spawn(o) { this.spawned.push(o.sessionId); return super.spawn(o); }
  getPid() { return 4242; }
  async verifyRootDeadOrForceKill() {
    if (recycleHook) { const h = recycleHook; recycleHook = null; h(); }
    return { pid: 4242, dead: true, identityConfirmed: true, forceKilled: false, checkFailed: false, identity: "confirmed" };
  }
}
const host = new Host({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) {
    db.setProcessState(id, "exited"); db.setBusy(id, false);
    if (exitHook) { const h = exitHook; exitHook = null; h(id); }
  },
});
const control = new OrchestrationControl();
const svc = new SessionService(db, host, control, { spawnCreateWorktreeTestDeps: { gitFactory } });
svc.mcpResumeStopTiming = { pollMs: 5, gracefulPolls: 4000, hardPolls: 20, busyWaitMs: 50 };

/** Every durable message/nudge Loom addressed to anyone. */
const notices = [];
let onNotice = null;
for (const name of ["enqueueDurableMessage", "enqueueDurableNudge"]) {
  const orig = svc[name].bind(svc);
  svc[name] = (to, ...rest) => {
    const text = rest.find((r) => typeof r === "string" && r.startsWith("[loom:")) ?? "";
    notices.push({ to, text }); onNotice?.(text);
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
const branchCount = () => execSync("git branch --list loom/*", { cwd: repo }).toString().split("\n").filter(Boolean).length;
/** Stop and clear every worker + the pause latch so one scenario cannot colour the next. */
const reset = async () => {
  await svc.killAllWorkers(); control.resume("global"); control.resume("mgr");
  for (const e of svc.capQueue.listByManager("mgr")) svc.capQueue.clearByOpId("mgr", e.opId);
  notices.length = 0;
};

/** Spawn on a fresh task with `change` run inside `git worktree add`; `change` may return a promise to await. */
const spawnDuring = async (title, change, managerId = "mgr") => {
  const taskId = newTask(title);
  let ran = false, pending, worker, error;
  cutHook = () => { ran = true; pending = change(taskId); };
  const before = host.spawned.length;
  try { worker = await svc.spawnWorker(managerId, { agentId: "agentDev", taskId, kickoffPrompt: "go" }); }
  catch (e) { error = e; }
  await pending;
  return { taskId, ran, worker, error, msg: error?.message ?? "", ptyStarts: host.spawned.length - before };
};

const expectRefused = (tag, r, reason, { column = "backlog" } = {}) => {
  check(`(${tag}) precondition: the change ran inside the worktree cut`, r.ran);
  check(`(${tag}) the spawn is refused after the cut, naming the reason`, /refused after the worktree was prepared/.test(r.msg) && reason.test(r.msg), r.error ? r.msg : `spawned ${r.worker?.id}`);
  check(`(${tag}) the refusal says the worktree was kept`, /the worktree is kept/.test(r.msg), r.msg);
  check(`(${tag}) no session row`, rowsFor(r.taskId).length === 0, rowsFor(r.taskId).map((s) => s.processState));
  check(`(${tag}) no pty started`, r.ptyStarts === 0, r.ptyStarts);
  if (column !== null) check(`(${tag}) the card did not move`, db.getTask(r.taskId).columnKey === column, db.getTask(r.taskId)?.columnKey);
  check(`(${tag}) every spawn claim is released`, svc.inFlightSpawnTaskIds.size === 0 && svc.inFlightSpawnCountByManager.size === 0 && svc.claimedWorktreePaths.size === 0, [svc.inFlightSpawnTaskIds.size, svc.inFlightSpawnCountByManager.size, svc.claimedWorktreePaths.size]);
};

// ---- worker spawn
{
  const r = await spawnDuring("control", () => {});
  check("(C) control, nothing changed: the worker spawns", r.ran && !!r.worker && r.ptyStarts === 1, r.msg);
  await reset();
}
{
  const r = await spawnDuring("kill-all", () => svc.killAllWorkers());
  expectRefused("K", r, /kill-all/);
  check("(K) kill-all leaves no live worker", liveWorkers().length === 0, liveWorkers().map((s) => s.taskId));
  check("(K) a kill does not invite a re-spawn", !/re-spawn/.test(r.msg), r.msg);
  await reset();
}
{
  const r = await spawnDuring("pause-global", () => control.pause("global"));
  expectRefused("P", r, /orchestration paused/);
  await reset();
}
{
  const r = await spawnDuring("pause-manager", () => control.pause("mgr"));
  expectRefused("Pm", r, /orchestration paused/);
  await reset();
}
{
  // The latch is already lifted again when the cut ends: only a record of the kill-all itself can see it.
  const r = await spawnDuring("kill-then-resume", async () => { const k = svc.killAllWorkers(); control.resume("global"); await k; });
  expectRefused("KR", r, /kill-all/);
  await reset();
}
{
  const r = await spawnDuring("hold", (taskId) => db.updateTask(taskId, { held: true, heldBy: "human" }));
  expectRefused("H", r, /HELD/);
  check("(H) a hold never suggests re-spawning", !/re-spawn/.test(r.msg), r.msg);
  await reset();
}
{
  const r = await spawnDuring("terminal", (taskId) => db.updateTask(taskId, { columnKey: "done" }));
  expectRefused("T", r, /terminal column/, { column: "done" });
  await reset();
}
{
  const r = await spawnDuring("deleted", (taskId) => db.deleteTask(taskId));
  expectRefused("D", r, /was deleted/, { column: null });
  await reset();
}
{
  const r = await spawnDuring("usage", () => recordClaudeRateLimit(undefined));
  expectRefused("U", r, /usage limit active/);
  check("(U) the refusal stays a UsageLimitError", r.error?.name === "UsageLimitError", r.error?.name);
  check("(U) the manager is parked", !!db.getSession("mgr").rateLimitedUntil, db.getSession("mgr").rateLimitedUntil);
  clearClaudeRateLimit(); db.clearRateLimit("mgr");
  await reset();
}
{
  // The manager is recycled during the cut and only its SUCCESSOR is paused.
  manager("mgrOld");
  const r = await spawnDuring("successor-pause", () => {
    manager("mgrNew", { recycledFrom: "mgrOld", gen: 1 });
    control.pause("mgrNew");
  }, "mgrOld");
  expectRefused("S", r, /orchestration paused/);
  control.resume("mgrNew");
  await reset();
}
{
  const branches = branchCount();
  let ran = false, pending, error;
  cutHook = () => { ran = true; pending = svc.killAllWorkers(); };
  try { await svc.spawnWorker("mgr", { agentId: "agentDev", kickoffPrompt: "taskless" }); } catch (e) { error = e.message; }
  await pending;
  check("(TL) precondition: the kill-all ran inside a taskless spawn's cut", ran);
  check("(TL) the taskless spawn is refused and its worktree discarded", /kill-all/.test(error ?? "") && /worktree and branch this spawn created were removed/.test(error ?? ""), error);
  check("(TL) no branch is left behind", branchCount() === branches, [branches, branchCount()]);
  await reset();
}

// ---- the failed-spawn notice of a tracked spawn
for (const [tag, change, replayable] of [["NK", () => svc.killAllWorkers(), false], ["NP", () => control.pause("global"), true]]) {
  const taskId = newTask(tag);
  let pending;
  cutHook = () => { pending = change(); };
  svc.syncAttachBudgetMs = 1;
  // The notice itself is the event both assertions wait on.
  const noticed = new Promise((resolve) => { onNotice = (t) => { if (t.startsWith("[loom:spawn-failed]")) resolve(t); }; });
  await svc.spawnWorkerTracked("mgr", { agentId: "agentDev", taskId, kickoffPrompt: "go" });
  const text = await noticed;
  onNotice = null;
  await pending;
  check(`(${tag}) the spawn-failed notice names the cause`, /kill-all|orchestration paused/.test(text), text);
  check(`(${tag}) replay is ${replayable ? "offered" : "not offered"}`, /retryOpId/.test(text) === replayable, text);
  await reset();
}

// ---- (Q) the cap-queue drain
const drainDuring = async (tag, change) => {
  const taskId = newTask(tag);
  svc.capQueue.record("mgr", "agentDev", taskId, "go", {});
  let ran = false, pending;
  cutHook = () => { ran = true; pending = change(taskId); };
  await svc.maybeDrainCapQueue("mgr");
  await pending;
  check(`(${tag}) precondition: the change ran inside the drained spawn's cut`, ran);
  check(`(${tag}) no worker goes live`, rowsFor(taskId).length === 0, rowsFor(taskId).map((s) => s.processState));
  return { taskId, queued: svc.capQueue.listByManager("mgr").map((e) => e.taskId), notice: notices.find((x) => x.text.startsWith("[loom:cap-queue-autofire-failed]") && x.text.includes(taskId))?.text };
};
{
  const r = await drainDuring("QP", () => control.pause("global"));
  check("(QP) a plain pause keeps the entry queued", r.queued.includes(r.taskId), r.queued);
  check("(QP) and sends no drop notice", r.notice === undefined, r.notice);
  await reset();
}
// A kill-all owns the popped entry: it gets the kill-all's own drop notice, never the autofire-failed one.
for (const [tag, change] of [
  ["QK", () => svc.killAllWorkers()],
  // Both at once: the kill wins over the pause it latches.
  ["QKR", async () => { const k = svc.killAllWorkers(); control.resume("global"); await k; }],
]) {
  const r = await drainDuring(tag, change);
  const dropped = notices.find((x) => x.text.startsWith("[loom:cap-queue-dropped]") && x.text.includes(r.taskId))?.text;
  check(`(${tag}) the entry is dropped`, !r.queued.includes(r.taskId), r.queued);
  check(`(${tag}) the manager is told a kill-all dropped that card`, /a kill-all dropped/.test(dropped ?? "") && /none of them will start/.test(dropped ?? "") && r.notice === undefined, dropped ?? notices);
  await reset();
}
for (const [tag, change, reason] of [
  ["QH", (taskId) => db.updateTask(taskId, { held: true, heldBy: "human" }), /HELD/],
  ["QT", (taskId) => db.updateTask(taskId, { columnKey: "done" }), /terminal column/],
  ["QD", (taskId) => db.deleteTask(taskId), /was deleted/],
]) {
  const r = await drainDuring(tag, change);
  check(`(${tag}) the entry is dropped`, !r.queued.includes(r.taskId), r.queued);
  check(`(${tag}) the manager is told which card and why`, !!r.notice && reason.test(r.notice) && /will NOT be retried/.test(r.notice) && !/re-call worker_spawn/.test(r.notice), r.notice ?? notices);
  await reset();
}

// ---- (R) worker recycle
/** A live worker that a later resume() can bring back: engine id + transcript. */
const resumableWorker = async (tag) => {
  const taskId = newTask(tag);
  const w = await svc.spawnWorker("mgr", { agentId: "agentDev", taskId, kickoffPrompt: "go" });
  const engineId = randomUUID();
  db.setEngineSessionId(w.id, engineId);
  const dir = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(w.worktreePath)));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${engineId}.jsonl`), "");
  return { w, taskId, engineId };
};
const recycleDuring = async (workerId, change) => {
  let ran = false, pending, fresh, error;
  recycleHook = () => { ran = true; pending = change(); };
  try { fresh = await svc.recycleWorker("mgr", workerId, "HANDOFF-TEXT carry on"); } catch (e) { error = e.message; }
  await pending;
  return { ran, fresh, error };
};
for (const [tag, change] of [["R", () => svc.killAllWorkers()], ["RKR", async () => { const k = svc.killAllWorkers(); control.resume("global"); await k; }]]) {
  const { w, taskId, engineId } = await resumableWorker(tag);
  host.enqueueStdin(w.id, "QUEUED-DIRECTION", "human", undefined, undefined, "agent");
  const r = await recycleDuring(w.id, change);
  check(`(${tag}) precondition: the kill-all ran inside the recycle teardown`, r.ran);
  check(`(${tag}) the recycle is refused, naming the kill and the kept worktree`, /kill-all/.test(r.error ?? "") && /worktree is kept/.test(r.error ?? ""), r.error ?? r.fresh?.id);
  check(`(${tag}) no successor row, no live worker`, rowsFor(taskId).length === 1 && liveWorkers().length === 0, [rowsFor(taskId).length, liveWorkers().length]);
  check(`(${tag}) the worktree is kept`, fs.existsSync(w.worktreePath));
  check(`(${tag}) recycle_failed is recorded with the handoff`, db.listEventsForWorker(w.id).some((e) => e.kind === "recycle_failed" && e.detail?.handoffSummary === "HANDOFF-TEXT carry on"));
  check(`(${tag}) the manager receives the handoff`, notices.some((x) => x.to === "mgr" && x.text.includes("HANDOFF-TEXT")), notices);
  check(`(${tag}) the manager receives the flushed queue`, notices.some((x) => x.to === "mgr" && x.text.includes("QUEUED-DIRECTION")), notices);
  let autoError;
  try { svc.resume(w.id); } catch (e) { autoError = e.message; }
  check(`(${tag}) an automatic resume of the predecessor is refused`, /administratively retired/.test(autoError ?? ""), autoError);
  control.resume("global");
  const back = await svc.resumeWorkerForManager("mgr", w.id, { source: "resume_tool" });
  check(`(${tag}) worker_resume brings the predecessor back`, back.resumed === true && back.engineSessionId === engineId && host.isAlive(w.id) && db.getSession(w.id).processState === "live", back);
  check(`(${tag}) the recycle's claim and drain hold are released`, svc.inFlightSpawnTaskIds.size === 0 && svc.capDrainHolds.size === 0, [svc.inFlightSpawnTaskIds.size, svc.capDrainHolds.size]);
  await reset();
}
{
  const { w, taskId } = await resumableWorker("recycle-pause");
  const r = await recycleDuring(w.id, () => control.pause("global"));
  check("(RP) a plain pause lets the recycle finish", r.ran && !!r.fresh && host.isAlive(r.fresh.id) && rowsFor(taskId).length === 2, r.error);
  await reset();
}

// ---- (I) in-place resume (MCP connect-failed recovery): the kill lands after the old process has exited
for (const [tag, change, killed] of [
  ["I0", () => {}, false],
  ["IP", () => control.pause("global"), false],
  ["IK", () => svc.killAllWorkers(), true],
]) {
  const { w, taskId } = await resumableWorker(tag);
  let ran = false, pending, outcome, error;
  exitHook = () => { ran = true; pending = change(); };
  try { outcome = await svc.resumeWorkerInPlace(w.id, taskId, "nudge"); } catch (e) { error = e.message; }
  await pending;
  check(`(${tag}) precondition: the change ran at the old process's exit`, ran);
  if (killed) {
    check(`(${tag}) not resumed, naming the kill and the kept worktree`, /kill-all/.test(error ?? "") && /worktree and branch are kept/.test(error ?? ""), error ?? outcome);
    check(`(${tag}) no live worker`, !host.isAlive(w.id) && liveWorkers().length === 0, liveWorkers().length);
    check(`(${tag}) the drain hold is released`, svc.capDrainHolds.size === 0, svc.capDrainHolds.size);
    let autoError;
    try { svc.resume(w.id); } catch (e) { autoError = e.message; }
    check(`(${tag}) an automatic resume stays barred`, /administratively retired/.test(autoError ?? ""), autoError);
  } else {
    check(`(${tag}) resumed in place`, outcome === "resumed" && host.isAlive(w.id), error);
  }
  await reset();
}

// ---- (A) Agent Run: the key changes during the snapshot
const snapshots = () => (fs.existsSync(RUNS_DIR) ? fs.readdirSync(RUNS_DIR).sort() : []);
const newKey = () => db.createApiKey({ projectId: "p", name: "k", endpointAgentIds: ["agentRun"], caps: {} }).key.id;
for (const [tag, change, reason] of [
  ["A0", () => {}, null],
  ["Akill", (id) => db.updateApiKey(id, { status: "paused" }), /API key paused/],
  ["Arevoke", (id) => db.updateApiKey(id, { status: "revoked" }), /API key revoked/],
  ["Adelete", (id) => db.deleteApiKey(id), /no longer exists/],
  ["Aallow", (id) => db.updateApiKey(id, { endpointAgentIds: [] }), /not allowlisted/],
]) {
  const keyId = newKey();
  const before = { rows: db.listAllSessions().length, snapshots: snapshots(), ptys: host.spawned.length };
  const pending = svc.startRun({ agentId: "agentRun", input: "go", keyId }); // runs synchronously up to the snapshot await
  change(keyId);
  let error = null, started = null;
  try { started = await pending; } catch (e) { error = e.message; }
  if (!reason) { check(`(${tag}) control: an unchanged key starts the run`, !!started, error); continue; }
  check(`(${tag}) the run is refused, naming the reason`, reason.test(error ?? ""), error ?? "started");
  check(`(${tag}) no session row, no pty, no snapshot left`, db.listAllSessions().length === before.rows && host.spawned.length === before.ptys && JSON.stringify(snapshots()) === JSON.stringify(before.snapshots));
}

// ---- a kill-all's reach over workers that are NOT live, and over an explicit worker_resume in flight
const { CLEAN_STALENESS } = await import("./_deploy-staleness-fixture.mjs");
const { CrashRecoveryWatcher } = await import("../dist/orchestration/crash-recovery-watcher.js");
const { CapQueueRejectedError } = await import("../dist/orchestration/cap-queue.js");

const waitExited = async (id) => {
  const deadline = Date.now() + 20000;
  while (host.isAlive(id) || db.getSession(id).processState !== "exited") {
    if (Date.now() > deadline) throw new Error(`worker ${id} never exited`);
    await new Promise((res) => setTimeout(res, 5));
  }
};
/** A resumable worker whose process has exited the way production leaves it: exit-archived, never retired. */
const exitedWorker = async (tag) => {
  const r = await resumableWorker(tag);
  host.stop(r.w.id, "hard");
  await waitExited(r.w.id);
  svc.archiveOnExit(db.getSession(r.w.id));
  return r;
};
const notLive = (id) => !host.isAlive(id) && db.getSession(id).processState !== "live";
const attempt = (fn) => { try { fn(); return ""; } catch (e) { return e.message; } };
const barredErr = /administratively retired/;
const kill = () => svc.killAllWorkers();
const killThenResume = async () => { const k = svc.killAllWorkers(); control.resume("global"); await k; };

// (WR) kill-all at every await of worker_resume, for a stopped and for a parked worker
const atAwait = {
  "first await": (start, fire) => { const p = start(); fire(); return p; },
  "second await": (start, fire) => {
    const orig = svc.resolvePlanForResume;
    svc.resolvePlanForResume = async function (...a) { const r = await orig.apply(svc, a); setImmediate(fire); return r; };
    return start().finally(() => { delete svc.resolvePlanForResume; });
  },
};
for (const [where, run] of Object.entries(atAwait)) {
  for (const [kind, change] of [["kill", kill], ["kill-then-resume", killThenResume]]) {
    for (const [how, source] of [["stopped", "resume_tool"], ["parked", "unpark"]]) {
      const tag = `WR ${how}, ${kind}, ${where}`;
      const { w } = await resumableWorker(tag);
      if (how === "stopped") await svc.stopWorker("mgr", w.id, "hard");
      else { // the park marker first, as parkCore files it before the stop
        db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr", workerSessionId: w.id, taskId: w.taskId, kind: "worker_parked", detail: {} });
        host.stop(w.id, "hard");
      }
      await waitExited(w.id);
      check(`(${tag}) precondition: ${how}`, how === "parked" ? db.isWorkerParked(w.id) : db.isWorkerRetirementActive(w.id));
      let ran = false, pending, out, error;
      try { out = await run(() => svc.resumeWorkerForManager("mgr", w.id, { source }), () => { ran = true; pending = change(); }); }
      catch (e) { error = e.message; }
      await pending;
      check(`(${tag}) precondition: the kill-all ran inside the call`, ran);
      check(`(${tag}) refused, naming the kill`, out?.resumed === false && /kill-all/.test(out.message), out ?? error);
      check(`(${tag}) the worker is not live`, notLive(w.id));
      check(`(${tag}) and stays barred`, db.isWorkerRetirementActive(w.id) && barredErr.test(attempt(() => svc.resume(w.id))));
      await reset();
    }
  }
}

// (X) exited workers an AUTOMATIC path would bring back
const wake = (id) => db.insertWake({ id: randomUUID(), sessionId: id, wakeAt: new Date(Date.now() - 1000).toISOString(), note: "n", createdAt: now });
const died = (w) => db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr", workerSessionId: w.id, taskId: w.taskId, kind: "session_died", detail: { role: "worker" } });
/** The automatic resume paths, each given the same worker. `arm` happens BEFORE the kill. */
const paths = {
  "due wake while paused": {
    arm: (w) => wake(w.id),
    fire: async (w) => { try { await svc.resumeForWake(w.id); } catch { /* refusal is the point */ } },
  },
  "crash-recovery watcher after unpause": {
    arm: (w) => died(w),
    fire: async () => { control.resume("global"); new CrashRecoveryWatcher({ db, control, pty: host, resume: (id) => { svc.resume(id); return true; }, intervalMs: 1e9 }).tick(); },
  },
  "crash boot, rows selected before the kill": {
    arm: (w) => svc.expectBootResume?.([w.id]),
    fire: async (w) => {
      control.resume("global");
      svc.recoverCrashOrphanedWorkers([{ workerSessionId: w.id, managerSessionId: "mgr", reportedState: null, awaitingReview: false }],
        { resumeOne: (id) => (id === "mgr" ? { ok: true } : { ok: !attempt(() => svc.resume(id)) }) });
    },
  },
  "restart boot, rows selected before the kill": {
    arm: (w) => svc.expectBootResume?.(["mgr", w.id]),
    fire: async (w) => {
      control.resume("global");
      svc.resumeFleetOnBoot({ managerSessionId: "mgr", resume: [{ sessionId: w.id, role: "worker", parentSessionId: "mgr" }, { sessionId: "mgr", role: "manager", parentSessionId: null }] },
        { resumeOne: (id) => (id === "mgr" ? { ok: true } : { ok: !attempt(() => svc.resume(id)) }), deployStaleness: CLEAN_STALENESS });
    },
  },
};
let xn = 0;
for (const [name, p] of Object.entries(paths)) {
  {
    const { w } = await exitedWorker(`X0-${++xn}`);
    p.arm(w);
    await p.fire(w);
    check(`(X ${name}) control: without a kill-all this path resumes the worker`, host.isAlive(w.id));
    await reset();
  }
  for (const who of ["tool", "owner"]) {
    const { w, engineId } = await exitedWorker(`X1-${++xn}`);
    p.arm(w);
    await kill();
    await p.fire(w);
    check(`(X ${name}) after a kill-all the worker stays down`, notLive(w.id));
    check(`(X ${name}) it is barred`, db.isWorkerRetirementActive(w.id));
    control.resume("global");
    if (who === "tool") await svc.resumeWorkerForManager("mgr", w.id, { source: "resume_tool" });
    else svc.resume(w.id, { allowSuperseded: true });
    check(`(X ${name}) an explicit resume by the ${who} brings it back with its context`, host.isAlive(w.id) && db.getSession(w.id).engineSessionId === engineId);
    await reset();
  }
}
{
  // Rows no automatic path would pick up, or that are already closed out, are left alone.
  const idle = (await exitedWorker("XU-idle")).w;
  const merged = (await exitedWorker("XU-merged")).w;
  // As a landing leaves it: merged and retired. A merge alone no longer exempts (the owner can resume it).
  db.appendEvent({ id: randomUUID(), ts: now, managerSessionId: "mgr", workerSessionId: merged.id, taskId: merged.taskId, kind: "merge_done", detail: {} });
  db.appendEvent({ id: randomUUID(), ts: now, managerSessionId: "mgr", workerSessionId: merged.id, taskId: merged.taskId, kind: "worker_retired", detail: { reason: "merge_confirm" } });
  wake(merged.id);
  const old = (await exitedWorker("XU-superseded")).w;
  wake(old.id);
  db.insertSession({ ...db.getSession(old.id), id: randomUUID(), processState: "exited", recycledFrom: old.id, archivedAt: now });
  manager("mgrIdle", { processState: "exited" });
  wake("mgrIdle");
  await kill();
  for (const [tag, id] of [["a worker with nothing to resume it", idle.id], ["a superseded worker", old.id], ["a manager", "mgrIdle"]]) {
    check(`(XU) ${tag} is not retired`, !db.listEventsForWorker(id).some((e) => e.kind === "worker_retired"));
  }
  check("(XU) a merged worker the landing already retired gets no second bar", db.listEventsForWorker(merged.id).filter((e) => e.kind === "worker_retired").length === 1);
  check("(XU) archived rows stay archived", !!db.getSession(idle.id).archivedAt);
  await reset();
}

// ---- each snapshot, bump and re-key on its own
{
  const { w, taskId } = await resumableWorker("M-recycle-entry");
  let fresh, error;
  const p = svc.recycleWorker("mgr", w.id, "H");
  const k = killThenResume(); // lands at the recycle's FIRST await, before its teardown
  try { fresh = await p; } catch (e) { error = e.message; }
  await k;
  check("(M1) a kill-all at the recycle's first await still refuses it", /kill-all/.test(error ?? "") && liveWorkers().length === 0 && rowsFor(taskId).length === 1, error ?? fresh?.id);
  await reset();
}
{
  const taskId = newTask("M-spawn-entry");
  let worker, error;
  const p = svc.spawnWorker("mgr", { agentId: "agentDev", taskId, kickoffPrompt: "go" });
  const k = killThenResume(); // lands before the early check
  try { worker = await p; } catch (e) { error = e.message; }
  await k;
  check("(M2) a kill-all then resume at the spawn's first await still refuses it", /kill-all/.test(error ?? "") && rowsFor(taskId).length === 0, error ?? worker?.id);
  await reset();
}
{
  await resumableWorker("M-slow-sweep-live");
  let release;
  const gate = new Promise((res) => { release = res; });
  svc.cancelWorkerGateThenSweep = () => gate;
  const taskId = newTask("M-slow-sweep");
  let pending, error, worker;
  cutHook = () => { pending = killThenResume(); };
  try { worker = await svc.spawnWorker("mgr", { agentId: "agentDev", taskId, kickoffPrompt: "go" }); } catch (e) { error = e.message; }
  check("(M3) a spawn finishing while kill-all is still sweeping is refused", /kill-all/.test(error ?? ""), error ?? worker?.id);
  release(); await pending;
  delete svc.cancelWorkerGateThenSweep;
  await reset();
}
let rn = 0;
const recycledDuringCut = () => {
  const oldId = `mgrA${++rn}`, newId = `mgrB${rn}`;
  manager(oldId);
  return { oldId, newId, recycle: () => manager(newId, { recycledFrom: oldId, gen: 1 }) };
};
{
  const m = recycledDuringCut();
  const r = await spawnDuring("M-old-pause", () => { m.recycle(); control.pause(m.oldId); }, m.oldId);
  expectRefused("M4 caller paused, owner not", r, /orchestration paused/);
  control.resume(m.oldId);
  await reset();
}
{
  const m = recycledDuringCut();
  const r = await spawnDuring("M-late-park", () => { m.recycle(); recordClaudeRateLimit(undefined); }, m.oldId);
  check("(M5) the late usage park lands on the current owner", r.error?.name === "UsageLimitError" && !!db.getSession(m.newId).rateLimitedUntil && !db.getSession(m.oldId).rateLimitedUntil, [r.msg, db.getSession(m.newId).rateLimitedUntil, db.getSession(m.oldId).rateLimitedUntil]);
  clearClaudeRateLimit(); db.clearRateLimit(m.newId); db.clearRateLimit(m.oldId);
  await reset();
}
const clearQueues = (...ids) => { for (const id of ids) for (const e of svc.capQueue.listByManager(id)) svc.capQueue.clearByOpId(id, e.opId); };
for (const [tag, change, after] of [
  ["M6 pause re-queue", () => control.pause("global"), () => {}],
  ["M7 usage-limit re-queue", () => recordClaudeRateLimit(undefined), () => clearClaudeRateLimit()],
  ["M8 autofire-failed notice", (taskId) => db.updateTask(taskId, { held: true, heldBy: "human" }), () => {}],
]) {
  const m = recycledDuringCut();
  const taskId = newTask(tag);
  svc.capQueue.record(m.oldId, "agentDev", taskId, "go", {});
  cutHook = () => { m.recycle(); change(taskId); };
  await svc.maybeDrainCapQueue(m.oldId);
  const queuedUnder = (id) => svc.capQueue.listByManager(id).some((e) => e.taskId === taskId);
  if (tag.startsWith("M8")) {
    const to = notices.filter((x) => x.text.startsWith("[loom:cap-queue-autofire-failed]") && x.text.includes(taskId)).map((x) => x.to);
    check(`(${tag}) goes to the current owner`, to.length === 1 && to[0] === m.newId, to);
  } else {
    check(`(${tag}) keyed to the current owner`, queuedUnder(m.newId) && !queuedUnder(m.oldId), [queuedUnder(m.newId), queuedUnder(m.oldId)]);
  }
  after(); db.clearRateLimit(m.oldId); db.clearRateLimit(m.newId);
  clearQueues(m.oldId, m.newId);
  await reset();
}
{
  const m = recycledDuringCut();
  const taskId = newTask("M9");
  svc.capQueue.record(m.oldId, "agentDev", taskId, "go", {});
  svc.spawnWorker = async () => { m.recycle(); throw new CapQueueRejectedError("cap full"); };
  await svc.maybeDrainCapQueue(m.oldId);
  delete svc.spawnWorker;
  check("(M9) the cap-race re-queue is keyed to the current owner", svc.capQueue.listByManager(m.newId).some((e) => e.taskId === taskId) && svc.capQueue.listByManager(m.oldId).length === 0);
  clearQueues(m.oldId, m.newId);
  await reset();
}

// ---- a kill-all that meets failures still bars everything it can, and says what it could not do
const retirements = (id) => db.listEventsForWorker(id).filter((e) => e.kind === "worker_retired").length;
const retired = (id) => db.isWorkerRetirementActive(id);
/** A live worker holding a pending wake, plus an exited one holding a pending wake. */
const liveAndExitedWithWake = async (tag) => {
  const { w: liveW } = await resumableWorker(`${tag}-live`);
  const { w: exitedW } = await exitedWorker(`${tag}-exited`);
  wake(liveW.id); wake(exitedW.id);
  return { liveW, exitedW };
};
for (const [tag, method, names] of [
  ["F1 crash-trigger source throws", "listWorkerSessionIdsWithEventKind", /crash-recovery triggers/],
  ["F2 pending-wake source throws", "listWakeSessionIds", /pending wakes/],
]) {
  const { liveW, exitedW } = await liveAndExitedWithWake(tag);
  const { w: parkedW } = await exitedWorker(`${tag}-parked`);
  db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr", workerSessionId: parkedW.id, taskId: parkedW.taskId, kind: "worker_parked", detail: {} });
  db.restoreSession(parkedW.id); // a parked worker stays on the rail
  db[method] = () => { throw new Error("database is locked"); };
  const incomplete = [];
  let stopped, error;
  try { stopped = await svc.killAllWorkers(incomplete); } catch (e) { error = e.message; }
  delete db[method];
  check(`(${tag}) the kill still succeeds`, stopped === 1, error ?? stopped);
  // The held-worker source reads events through the same method as the crash-trigger one, so F1 fails both.
  const own = incomplete.filter((l) => !/workers held by a pause/.test(l));
  check(`(${tag}) and names the source`, own.length === 1 && names.test(own[0]), incomplete);
  check(`(${tag}) the stopped worker is down and barred`, notLive(liveW.id) && retired(liveW.id));
  check(`(${tag}) another source's worker is still barred`, retired(parkedW.id));
  // The source that did work covers the wake; with the wake source itself gone, only the others do.
  if (method !== "listWakeSessionIds") check(`(${tag}) the exited worker with a wake is still barred`, retired(exitedW.id));
  try { await svc.resumeForWake(liveW.id); } catch { /* refusal is the point */ }
  check(`(${tag}) its due wake cannot bring it back`, notLive(liveW.id));
  await reset();
}
{
  // One unreadable event row: it costs only the worker it belongs to, and that worker is barred on doubt.
  const { w: bad } = await exitedWorker("F3-bad");
  const { w: good } = await exitedWorker("F3-good");
  const { w: liveW } = await resumableWorker("F3-live");
  died(bad); died(good); wake(liveW.id); wake(bad.id);
  db.db.prepare("UPDATE orchestration_events SET detail_json = '{' WHERE worker_session_id = ? AND kind = 'session_died'").run(bad.id);
  const incomplete = [];
  let error;
  try { await svc.killAllWorkers(incomplete); } catch (e) { error = e.message; }
  check("(F3) the kill still succeeds and names the bad row", !error && incomplete.some((l) => l.includes(bad.id)) && !incomplete.some((l) => l.includes(good.id)), error ?? incomplete);
  check("(F3) the worker with the unreadable row is barred", retired(bad.id) && notLive(bad.id));
  check("(F3) the rows after it are still judged and barred", retired(good.id) && retired(liveW.id));
  db.db.prepare("DELETE FROM orchestration_events WHERE worker_session_id = ? AND detail_json = '{'").run(bad.id);
  await reset();
}
{
  const three = [];
  for (const n of ["a", "b", "c"]) three.push((await resumableWorker(`F4-${n}`)).w);
  const first = db.listAllSessions().find((s) => three.some((w) => w.id === s.id)).id;
  const stop = host.stop.bind(host);
  host.stop = (id, mode) => { if (id === first) throw new Error("stop blew up"); return stop(id, mode); };
  const incomplete = [];
  let error;
  try { await svc.killAllWorkers(incomplete); } catch (e) { error = e.message; }
  delete host.stop;
  check("(F4) one stop that throws is named, not thrown", !error && incomplete.length === 1 && incomplete[0].includes(first), error ?? incomplete);
  for (const w of three.filter((w) => w.id !== first)) await waitExited(w.id);
  check("(F4) the workers after it are stopped", three.filter((w) => w.id !== first).every((w) => notLive(w.id)));
  check("(F4) all three are barred", three.every((w) => retired(w.id)));
  host.stop(first, "hard"); await waitExited(first);
  await reset();
}
{
  // A boot's resume set is spent once that boot has resumed: a later kill-all must not bar from it.
  for (const [tag, boot] of [
    ["S1 after resumeFleetOnBoot", () => svc.resumeFleetOnBoot({ managerSessionId: "mgr", resume: [{ sessionId: "mgr", role: "manager", parentSessionId: null }] }, { resumeOne: () => ({ ok: true }), deployStaleness: CLEAN_STALENESS })],
    ["S2 after recoverCrashOrphanedWorkers", () => svc.recoverCrashOrphanedWorkers([], { resumeOne: () => ({ ok: true }) })],
  ]) {
    const { w } = await exitedWorker(tag);
    svc.expectBootResume([w.id]);
    boot();
    await kill();
    check(`(${tag}) a kill-all does not bar from the stale set`, !retired(w.id));
    await reset();
  }
}
{
  const { liveW, exitedW } = await liveAndExitedWithWake("2K");
  const { w: booting } = await exitedWorker("2K-boot"); // still in its source after the first kill
  svc.expectBootResume([booting.id]);
  await kill(); await waitExited(liveW.id); control.resume("global"); await kill();
  check("(2K) a second kill-all files no second worker_retired", retirements(liveW.id) === 1 && retirements(exitedW.id) === 1 && retirements(booting.id) === 1, [liveW, exitedW, booting].map((w) => retirements(w.id)));
  svc.pendingBootResumeIds.clear();
  await reset();
}
{
  const { w } = await exitedWorker("CE");
  died(w);
  db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr", workerSessionId: w.id, taskId: w.taskId, kind: "session_recovered", detail: {} });
  await kill();
  check("(CE) a closed crash episode is not barred", !retired(w.id));
  await reset();
}
{
  const m = recycledDuringCut();
  const taskId = newTask("EU");
  const p = svc.spawnWorker(m.oldId, { agentId: "agentDev", taskId, kickoffPrompt: "go" });
  m.recycle(); recordClaudeRateLimit(undefined); // at the spawn's first await, before the early check
  let error;
  try { await p; } catch (e) { error = e; }
  check("(EU) the early usage park lands on the current owner", error?.name === "UsageLimitError" && !/after the worktree/.test(error.message) && !!db.getSession(m.newId).rateLimitedUntil && !db.getSession(m.oldId).rateLimitedUntil, [error?.message, db.getSession(m.newId).rateLimitedUntil, db.getSession(m.oldId).rateLimitedUntil]);
  clearClaudeRateLimit(); db.clearRateLimit(m.newId); db.clearRateLimit(m.oldId);
  await reset();
}
{
  const { w } = await exitedWorker("G");
  died(w);
  svc.gateCancelVerifyMs = 2000; svc.stopGateCancelPollMs = 10;
  let aborted = false, started = false;
  const run = svc.gateSemaphore.runExclusive(5, { gateType: "worker", projectId: "p", sessionId: w.id, taskId: w.taskId, branch: w.branch, opId: `op-${w.id}` },
    (_at, signal) => new Promise((resolve) => { started = true; signal.addEventListener("abort", () => { aborted = true; resolve(); }); })).catch(() => {});
  const deadline = Date.now() + 10000;
  while (!started && Date.now() < deadline) await new Promise((res) => setTimeout(res, 5));
  check("(G) precondition: the crashed worker's run_gate is running", started);
  await kill();
  check("(G) kill-all cancels a crashed worker's own run_gate", aborted && !svc.gateSemaphore.snapshot().entries.some((e) => e.sessionId === w.id), aborted);
  if (aborted) await run;
  await reset();
}

cleanupPathSync(repo);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);

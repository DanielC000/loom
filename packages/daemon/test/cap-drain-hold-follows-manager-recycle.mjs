import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 8f9a2a70: the cap-queue drain hold taken by recycleWorker / resumeWorkerInPlace must follow the worker when its
// MANAGER is recycled inside the window. It used to be keyed on the manager id read at the start, so the exit hook
// drained the successor (not suppressed), a queued spawn took the vacating slot, and the swap landed cap+1.
//
// DETERMINISTIC + CLAUDE-FREE: a REAL Db + SessionService, a FAKE pty (createSeamHost), a real temp git repo behind
// createWorktree. The manager recycle is the REAL insertRecycleSuccessor + attemptManagerOwnershipTransfer, run while the
// worker is mid-stop. The exit hook is index.ts's own shape (drain the exited row's CURRENT parent). Only resume() (and
// its dry-run refusal) is stubbed: the real one needs an engine transcript on disk.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, registerForCleanup } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("loom-cdhf-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree, removeWorktree } = await import("../dist/git/worktrees.js");

const GIT_ID = "-c user.email=cdhf@loom -c user.name=cdhf";
const repo = path.join(os.tmpdir(), `loom-cdhf-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
registerForCleanup(repo);
fs.writeFileSync(path.join(repo, "README.md"), "# cdhf\n");
execSync(`git init -q && git config user.email cdhf@loom && git config user.name cdhf`, { cwd: repo });
commitAll(repo, "init", GIT_ID);

const now = new Date().toISOString();
const db = new Db();
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) {
    db.setProcessState(id, "exited");
    db.setBusy(id, false);
    const row = db.getSession(id);
    if (row?.role === "worker" && row.parentSessionId) void svc.maybeDrainCapQueue(row.parentSessionId); // index.ts exit hook
  },
};
const host = new (createSeamHost(PtyHost))(events);
const svc = new SessionService(db, host, new OrchestrationControl(), { reapWorktreeProcesses: async () => ({ killedPids: [] }) });
svc.mcpResumeStopTiming = { pollMs: 5, gracefulPolls: 4000, hardPolls: 5, busyWaitMs: 100 };

// Every drain (exit hook, the swap's own catch-up) is tracked so a check can wait for all of them.
const drains = [];
const realDrain = svc.maybeDrainCapQueue.bind(svc);
svc.maybeDrainCapQueue = (id) => { const p = realDrain(id); drains.push(p); return p; };
const settled = async () => { let n = -1; while (n !== drains.length) { n = drains.length; await Promise.all(drains); } };

const worktrees = [];
let scenario = 0;
// One project per scenario (cap is per project config): manager `P`, one live worker `w` with a real worktree.
const setup = async (cap = 1) => {
  const k = `s${++scenario}`;
  const env = { k, project: `p-${k}`, P: `mgr-${k}-P`, Q: `mgr-${k}-Q`, R: `mgr-${k}-R`, w: `w-${k}`, taskId: `task-${k}`, agent: `dev-${k}` };
  db.insertProject({ id: env.project, name: k, repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: cap } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `agentMgr-${k}`, projectId: env.project, name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
  db.insertAgent({ id: env.agent, projectId: env.project, name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
  db.insertSession({ id: env.P, projectId: env.project, agentId: `agentMgr-${k}`, engineSessionId: `eng-${env.P}`, title: null, cwd: repo, processState: "live",
    resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });
  const { worktreePath, branch } = await createWorktree(repo, env.project, env.taskId);
  worktrees.push(worktreePath);
  env.worktreePath = worktreePath;
  db.insertTask({ id: env.taskId, projectId: env.project, title: env.taskId, body: "", columnKey: "in_progress", position: 1, priority: "p2", createdAt: now, updatedAt: now });
  db.insertSession({ id: env.w, projectId: env.project, agentId: env.agent, engineSessionId: `eng-${env.w}`, title: null, cwd: worktreePath, processState: "live",
    resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: env.P, taskId: env.taskId, worktreePath, branch });
  host.spawn({ sessionId: env.w, cwd: worktreePath, permission: "default", geometry: { cols: 80, rows: 24 }, role: "worker" });
  return env;
};
const queue = (env, n = 1) => { for (let i = 0; i < n; i++) svc.capQueue.record(env.P, env.agent, null, `queued ${env.k} #${i}`); };
const queued = (mgr) => svc.listCapQueuedSpawns(mgr).length;
const workers = (env) => db.listAllSessions().filter((s) => s.projectId === env.project && s.role === "worker");
const live = (env) => workers(env).filter((s) => s.processState === "live").length;

// The two calls recycleManager makes back to back. `halt` fails one later step permanently (what makes it HALT).
const recycleManager = (env, oldId, freshId, { halt = false } = {}) => {
  db.insertRecycleSuccessor({ id: freshId, projectId: env.project, agentId: `agentMgr-${env.k}`, engineSessionId: null, title: null, cwd: repo,
    processState: "starting", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: "manager", gen: 1, recycledFrom: oldId }, oldId);
  db.setProcessState(freshId, "live");
  const orig = Db.prototype.reparentWakes;
  if (halt) Db.prototype.reparentWakes = function () { throw new Error("injected permanent failure"); };
  let res;
  try { res = svc.attemptManagerOwnershipTransfer(oldId, freshId); } finally { Db.prototype.reparentWakes = orig; }
  if (halt) {
    db.appendEvent({ id: `halt-${freshId}`, ts: new Date().toISOString(), managerSessionId: freshId, workerSessionId: oldId,
      kind: "recycle_ownership_transfer_failed", detail: { recycledFrom: oldId, gen: 1, failedSteps: res.failedSteps } });
    db.clearRecycleSettlePending(oldId);
  }
};

// Each manager-side event, run while the worker is mid-stop. `owner` is where the queue ends up.
const MANAGER_EVENTS = [
  { name: "single recycle", run: (e) => recycleManager(e, e.P, e.Q), owner: (e) => e.Q },
  { name: "double recycle", run: (e) => { recycleManager(e, e.P, e.Q); recycleManager(e, e.Q, e.R); }, owner: (e) => e.R },
  { name: "halted recycle", run: (e) => recycleManager(e, e.P, e.Q, { halt: true }), owner: (e) => e.Q },
  { name: "halted recycle, predecessor exited", run: (e) => { recycleManager(e, e.P, e.Q, { halt: true }); db.setProcessState(e.P, "exited"); }, owner: (e) => e.Q },
];

// Run recycleWorker; `midStop` runs before the predecessor exits, `inWindow` once it has and before the successor insert.
const recycleWorker = async (env, { midStop, inWindow }) => {
  const stop = host.stop.bind(host);
  host.stop = (id, mode) => { if (id === env.w) { host.stop = stop; midStop(); } return stop(id, mode); };
  const sweep = svc.retireSiblingSessionsForTask.bind(svc);
  svc.retireSiblingSessionsForTask = async (taskId, keepId) => {
    svc.retireSiblingSessionsForTask = sweep;
    const r = await sweep(taskId, keepId);
    await inWindow();
    return r;
  };
  try { return await svc.recycleWorker(env.P, env.w, "handoff"); }
  finally { host.stop = stop; svc.retireSiblingSessionsForTask = sweep; }
};

// Run resumeWorkerInPlace; the pty reads alive until `inWindow` settles, so its checks land mid-stop.
const resumeInPlace = async (env, { midStop, afterExit = () => {}, inWindow, resumeThrows = false }) => {
  const stop = host.stop.bind(host), isAlive = host.isAlive.bind(host);
  let holdAlive = false;
  let windowDone = Promise.resolve();
  host.isAlive = (id) => (id === env.w && holdAlive ? true : isAlive(id));
  host.stop = (id) => {
    if (id !== env.w) return stop(id, "hard");
    host.stop = stop;
    midStop();
    holdAlive = true;
    stop(id, "hard");
    afterExit();
    windowDone = Promise.resolve(inWindow()).finally(() => { holdAlive = false; });
  };
  svc.resumeInPlaceRefusal = () => undefined;
  let parentAtResume;
  svc.resume = (id) => {
    parentAtResume = db.getSession(id)?.parentSessionId;
    if (resumeThrows) throw new Error("injected resume failure");
    db.setProcessState(id, "live");
    host.spawn({ sessionId: id, cwd: env.worktreePath, permission: "default", geometry: { cols: 80, rows: 24 }, role: "worker" });
  };
  try { return { outcome: await svc.resumeWorkerInPlace(env.w, env.taskId, "nudge"), parentAtResume }; }
  finally { await windowDone; host.stop = stop; host.isAlive = isAlive; delete svc.resume; delete svc.resumeInPlaceRefusal; }
};

const noHoldLeft = (label) => check(`${label}: no hold is left over`, (svc.capDrainHolds?.size ?? 0) === 0);
// The slot is freed for real afterwards: the queued entry fires, under the manager that now owns the queue.
const drainsUnderOwner = async (label, env, workerId, owner) => {
  events.onExit(workerId);
  await settled();
  const fired = workers(env).filter((s) => s.processState === "live");
  check(`${label}: once the slot really frees, the queued entry fires under the new owner`, queued(owner) === 0 && fired.length === 1 && fired[0].parentSessionId === owner);
  for (const s of fired) worktrees.push(s.worktreePath);
};

try {
  for (const ev of MANAGER_EVENTS) {
    // ------------------------------------------------------------------ recycleWorker
    {
      const env = await setup();
      const label = `recycleWorker x ${ev.name}`;
      const owner = ev.owner(env);
      queue(env);
      let mid;
      const fresh = await recycleWorker(env, {
        midStop: () => ev.run(env),
        inWindow: async () => { await settled(); mid = { queued: queued(owner), live: live(env) }; },
      });
      await settled();
      check(`${label}: the entry is still queued inside the window`, mid?.queued === 1 && mid.live === 0);
      check(`${label}: live workers never exceed the cap (1) after the swap`, live(env) === 1 && queued(owner) === 1);
      noHoldLeft(label);
      // A halted predecessor keeps the successor worker as ITS row (5d392e49); the queue sits on the halted successor.
      await drainsUnderOwner(label, env, fresh.id, owner);
    }
    // ------------------------------------------------------------------ resumeWorkerInPlace
    {
      const env = await setup();
      const label = `resumeWorkerInPlace x ${ev.name}`;
      const owner = ev.owner(env);
      queue(env);
      let mid;
      const { outcome } = await resumeInPlace(env, {
        midStop: () => ev.run(env),
        inWindow: async () => { await settled(); mid = { queued: queued(owner), live: live(env) }; },
      });
      await settled();
      check(`${label}: resumed, with the entry still queued inside the window`, outcome === "resumed" && mid?.queued === 1 && mid.live === 0);
      check(`${label}: live workers never exceed the cap (1) after the resume`, live(env) === 1 && queued(owner) === 1);
      check(`${label}: the resumed row sits under the owner`, db.getSession(env.w).parentSessionId === owner);
      noHoldLeft(label);
      await drainsUnderOwner(label, env, env.w, owner);
    }
  }

  // ------------------------------------------------------------------ the manager recycles AFTER the worker's pty exited
  {
    const env = await setup();
    const label = "resumeWorkerInPlace x recycle after the exit";
    queue(env);
    await resumeInPlace(env, { midStop: () => {}, afterExit: () => recycleManager(env, env.P, env.Q), inWindow: settled });
    await settled();
    check(`${label}: the skipped row is relinked to the successor, which counts it`,
      db.getSession(env.w).parentSessionId === env.Q && svc.getWorkerCapacity(env.Q).live === 1);
    await svc.maybeDrainCapQueue(env.Q); // any later trigger on the successor
    check(`${label}: live workers never exceed the cap (1)`, live(env) === 1 && queued(env.Q) === 1);
    noHoldLeft(label);
  }

  // ------------------------------------------------------------------ a throw INSIDE the window
  {
    const env = await setup();
    const label = "recycleWorker x single recycle x successor spawn throws";
    queue(env);
    const spawn = host.spawn.bind(host);
    let threw = false;
    try {
      await recycleWorker(env, {
        midStop: () => recycleManager(env, env.P, env.Q),
        inWindow: async () => {
          await settled();
          host.spawn = () => { host.spawn = spawn; throw new Error("injected spawn failure"); };
        },
      });
    } catch (e) { threw = /injected spawn failure/.test(e.message); }
    host.spawn = spawn;
    await settled();
    check(`${label}: the recycle rejects with the injected error`, threw);
    noHoldLeft(label);
    check(`${label}: the freed slot goes to the queued entry under the successor, at the cap`, live(env) === 1 && queued(env.Q) === 0 && workers(env).find((s) => s.processState === "live")?.parentSessionId === env.Q);
    for (const s of workers(env)) worktrees.push(s.worktreePath);
  }
  {
    const env = await setup();
    const label = "resumeWorkerInPlace x single recycle x resume() throws";
    queue(env);
    let threw = false;
    try { await resumeInPlace(env, { midStop: () => recycleManager(env, env.P, env.Q), inWindow: settled, resumeThrows: true }); }
    catch (e) { threw = /injected resume failure/.test(e.message); }
    await settled();
    check(`${label}: rejects with the injected error`, threw);
    noHoldLeft(label);
    check(`${label}: the freed slot goes to the queued entry under the successor, at the cap`, live(env) === 1 && queued(env.Q) === 0);
    for (const s of workers(env)) worktrees.push(s.worktreePath);
  }

  // Each case below pins ONE rule the matrix above survives without. Each runs on both swap paths where the rule applies.
  const drainInWindow = async (env, mgr) => { await settled(); await svc.maybeDrainCapQueue(mgr); await settled(); return { queued: queued(mgr), live: live(env) }; };
  const heldInWindow = (label, mid) => check(`${label}: the entry is still queued inside the window`, mid?.queued === 1 && mid.live === 0);
  const sweepWorktrees = (env) => { for (const s of workers(env)) worktrees.push(s.worktreePath); };
  const addManager = (env, id) => db.insertSession({ id, projectId: env.project, agentId: `agentMgr-${env.k}`, engineSessionId: `eng-${id}`, title: null, cwd: repo,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });

  // ------------------------------------------------------------------ isDrainHeld: the hold's START id
  // W exits first, so the recycle leaves its row under P; only the start id ties the successor to the hold.
  for (const path_ of ["recycleWorker", "resumeWorkerInPlace"]) {
    const env = await setup();
    const label = `${path_} x exit, then recycle, successor drained`;
    queue(env);
    let mid;
    const inWindow = async () => { mid = await drainInWindow(env, env.Q); };
    if (path_ === "recycleWorker") {
      await recycleWorker(env, { midStop: () => {}, inWindow: async () => { recycleManager(env, env.P, env.Q); await inWindow(); } });
    } else {
      await resumeInPlace(env, { midStop: () => {}, afterExit: () => recycleManager(env, env.P, env.Q), inWindow });
    }
    await settled();
    heldInWindow(label, mid);
    check(`${label}: live workers never exceed the cap (1)`, live(env) === 1 && queued(env.Q) === 1);
    noHoldLeft(label);
    sweepWorktrees(env);
  }

  // ------------------------------------------------------------------ isDrainHeld: the held worker's CURRENT parent
  // P stops and X adopts W and the queue mid-stop: X is no recycle successor, so only W's row ties it to the hold.
  for (const path_ of ["recycleWorker", "resumeWorkerInPlace"]) {
    const env = await setup();
    const label = `${path_} x adopted by an unrelated manager`;
    const X = `mgr-${env.k}-X`;
    addManager(env, X);
    queue(env);
    let mid;
    const midStop = () => { db.setProcessState(env.P, "exited"); svc.adoptOrphanedWorkers(env.P, X); };
    const inWindow = async () => { mid = await drainInWindow(env, X); };
    if (path_ === "recycleWorker") await recycleWorker(env, { midStop, inWindow });
    else await resumeInPlace(env, { midStop, inWindow });
    await settled();
    heldInWindow(label, mid);
    // NOT asserted for recycleWorker after the swap: it parents the successor to the id it was called with.
    if (path_ === "resumeWorkerInPlace") {
      check(`${label}: the hand re-parent stays put, at the cap`, db.getSession(env.w).parentSessionId === X && live(env) === 1 && queued(X) === 1);
    }
    noHoldLeft(label);
    sweepWorktrees(env);
  }

  // ------------------------------------------------------------------ holdsCapScopeLoad: a hold counts as load
  // Halted pair, predecessor exited, its only worker exited mid-swap, queue already on Q: nothing but the hold pairs them.
  for (const path_ of ["recycleWorker", "resumeWorkerInPlace"]) {
    const env = await setup();
    const label = `${path_} x exit, then halted recycle, predecessor exited`;
    queue(env);
    let mid;
    const halt = () => { recycleManager(env, env.P, env.Q, { halt: true }); db.setProcessState(env.P, "exited"); };
    const inWindow = async () => { mid = await drainInWindow(env, env.Q); };
    if (path_ === "recycleWorker") await recycleWorker(env, { midStop: () => {}, inWindow: async () => { halt(); await inWindow(); } });
    else await resumeInPlace(env, { midStop: () => {}, afterExit: halt, inWindow });
    await settled();
    heldInWindow(label, mid);
    check(`${label}: the worker stays under the halted predecessor, at the cap`, live(env) === 1 && queued(env.Q) === 1 && workers(env).find((s) => s.processState === "live")?.parentSessionId === env.P);
    noHoldLeft(label);
    sweepWorktrees(env);
  }

  // ------------------------------------------------------------------ the relink in the finally (abort before resume())
  {
    const env = await setup();
    const label = "resumeWorkerInPlace x recycle after the exit x parked abort";
    queue(env);
    let threw = false;
    try {
      await resumeInPlace(env, { midStop: () => {}, inWindow: settled, afterExit: () => {
        recycleManager(env, env.P, env.Q); // first: a parked row would be moved by the recycle itself
        db.appendEvent({ id: `park-${env.w}`, ts: new Date().toISOString(), managerSessionId: env.Q, workerSessionId: env.w, kind: "worker_parked", detail: {} });
      } });
    } catch (e) { threw = /was parked while Loom was stopping it/.test(e.message); }
    await settled();
    check(`${label}: the resume aborts on the park`, threw);
    check(`${label}: the aborted row is still relinked to the successor`, db.getSession(env.w).parentSessionId === env.Q);
    noHoldLeft(label);
    sweepWorktrees(env);
  }

  // ------------------------------------------------------------------ a FAILED successor: W's parent is dead, P recovered
  // W moves to Q while live, exits, then Q dies before ready. Recovery moves only live rows, so W stays on dead Q.
  for (const path_ of ["recycleWorker", "resumeWorkerInPlace"]) {
    const env = await setup();
    const label = `${path_} x successor dies before ready`;
    host.spawn({ sessionId: env.P, cwd: repo, permission: "default", geometry: { cols: 80, rows: 24 }, role: "manager" });
    queue(env);
    let mid, fresh;
    const midStop = () => recycleManager(env, env.P, env.Q);
    const fail = () => { db.setProcessState(env.Q, "exited"); svc.recoverFleetAfterFailedRecycleSuccessor(env.P, env.Q, "manager"); };
    const inWindow = async () => { mid = await drainInWindow(env, env.P); };
    let resumed;
    if (path_ === "recycleWorker") fresh = await recycleWorker(env, { midStop, inWindow: async () => { fail(); await inWindow(); } });
    else resumed = await resumeInPlace(env, { midStop, afterExit: fail, inWindow });
    await settled();
    const workerId = fresh?.id ?? env.w;
    heldInWindow(label, mid);
    if (resumed) check(`${label}: resume() already sees the recovered predecessor as the parent`, resumed.parentAtResume === env.P);
    check(`${label}: the worker sits under the recovered predecessor, which counts it`, db.getSession(workerId).parentSessionId === env.P && svc.getWorkerCapacity(env.P).live === 1);
    check(`${label}: live workers never exceed the cap (1)`, live(env) === 1 && queued(env.P) === 1);
    noHoldLeft(label);
    await drainsUnderOwner(label, env, workerId, env.P);
    host.stop(env.P, "hard");
    sweepWorktrees(env);
  }

  // ------------------------------------------------------------------ a swap that starts while a drain is already looping
  {
    const env = await setup(2);
    const label = "drain loop x a swap starting between two pops";
    queue(env, 2);
    const spawnWorker = svc.spawnWorker.bind(svc);
    let releaseSwap, swapInWindow;
    const inWindow = new Promise((r) => { swapInWindow = r; });
    const release = new Promise((r) => { releaseSwap = r; });
    let swap;
    svc.spawnWorker = async (...args) => {
      svc.spawnWorker = spawnWorker;
      swap = recycleWorker(env, { midStop: () => {}, inWindow: async () => { swapInWindow(); await release; } });
      await inWindow; // the predecessor has exited; the first popped entry now takes the other free slot
      return spawnWorker(...args);
    };
    await svc.maybeDrainCapQueue(env.P);
    check(`${label}: the second entry is NOT popped into the swapping slot`, queued(env.P) === 1 && live(env) === 1);
    releaseSwap();
    await swap;
    await settled();
    check(`${label}: live workers never exceed the cap (2)`, live(env) === 2 && queued(env.P) === 1);
    noHoldLeft(label);
    for (const s of workers(env)) worktrees.push(s.worktreePath);
  }
} finally {
  await waitUntil(() => svc.inFlightSpawnTaskIds.size === 0, { timeoutMs: 30000, label: "spawns unwound" }).catch(() => {});
  for (const wt of [...new Set(worktrees.filter(Boolean))]) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

db.close(); // free the WAL handle before removing the temp dir (Windows)
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(failures === 0
  ? "\n✅ ALL PASS — a worker swap's drain hold follows the worker across a manager recycle; the cap is never exceeded and no hold is left over."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

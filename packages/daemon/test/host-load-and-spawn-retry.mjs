import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 656ea7b5 — (A) host CPU load on `capacity` + `gate_queue`, (B) `worker_spawn({retryOpId})`.
//
// (A) orchestration/host-load.ts: a SYNCHRONOUS cached read that never blocks the event loop, fails soft to
//     null (never a fake 0), refreshes in the background past a TTL, and drops a reading past a max age.
//     It is surfaced as `hostLoad` on getWorkerCapacity() and gateQueueForManager().
// (B) a FAILED pending spawn's kickoff is kept (in memory, TTL'd) so `resolveSpawnRetry` can replay it
//     verbatim; refusals: unknown/expired, another manager lineage, task already has a live worker, task now
//     held / terminal, and a second replay of the same failure.
// REAL git + a REAL PtyHost with the fake createPty seam (mirrors spawn-completion-nudge.mjs); no claude, no daemon.
// Run: 1) pnpm build, 2) node packages/daemon/test/host-load-and-spawn-retry.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { registerForCleanup, cleanupPathSync } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";
import { commitAll } from "./_git-commit.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-hlr-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService, FAILED_SPAWN_RETRY_TTL_MS } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { removeWorktree } = await import("../dist/git/worktrees.js");
const HL = await import("../dist/orchestration/host-load.js");

const GIT_ID = "-c user.email=hlr@loom -c user.name=hlr";
const now = new Date().toISOString();

class SpyHost extends createSeamHost(PtyHost) {
  enqueueCalls = [];
  failCreatePtyWith = null;
  enqueueStdin(sessionId, text, source, onDeliver, route, kind, questionId) {
    this.enqueueCalls.push({ sessionId, text, kind });
    return super.enqueueStdin(sessionId, text, source, onDeliver, route, kind, questionId);
  }
  createPty(opts) {
    if (this.failCreatePtyWith) { const err = this.failCreatePtyWith; this.failCreatePtyWith = null; throw err; }
    return super.createPty(opts);
  }
}
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const db = new Db();
const host = new SpyHost(events);
const svcTiny = new SessionService(db, host, new OrchestrationControl(), { syncAttachBudgetMs: 1 });
const svcFast = new SessionService(db, host, new OrchestrationControl(), { syncAttachBudgetMs: 60_000 });

function makeRepo() {
  const repo = path.join(os.tmpdir(), `loom-hlr-repo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(repo, { recursive: true });
  registerForCleanup(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "# hlr\n");
  execSync(`git init -q && git config user.email hlr@loom && git config user.name hlr`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);
  return repo;
}
function seedProject(projId, repo) {
  db.insertProject({ id: projId, name: projId, repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${projId}-mgr`, projectId: projId, name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
  db.insertAgent({ id: `${projId}-dev`, projectId: projId, name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
  db.insertSession({ id: `${projId}-mgr1`, projectId: projId, agentId: `${projId}-mgr`, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
}
const leftoverWorktreePaths = (projId) => db.listAllSessions().filter((s) => s.projectId === projId && s.worktreePath).map((s) => s.worktreePath);
const failedNudges = (mgrId) => host.enqueueCalls.filter((c) => c.sessionId === mgrId && /\[loom:spawn-failed\]/.test(c.text));
const addTask = (P, title) => { const id = randomUUID(); db.insertTask({ id, projectId: P, title, body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now }); return id; };
/** Fail a pending spawn and return {opId, nudge}. */
async function failSpawn(mgrId, opts) {
  const before = failedNudges(mgrId).length;
  host.failCreatePtyWith = new Error("EPERM: injected failure");
  const r = await svcTiny.spawnWorkerTracked(mgrId, opts);
  if (r.settled !== false) throw new Error("expected the spawn to degrade to pending");
  await waitUntil(() => failedNudges(mgrId).length > before, { timeoutMs: 20_000, label: "spawn-failed nudge" });
  return { opId: r.op.opId, nudge: failedNudges(mgrId)[before] };
}

const worktrees = [];
try {
  // ============================ (A) host-load cache ============================
  {
    let calls = 0;
    let mode = "ok";
    HL.__setHostLoadReaderForTest(async () => {
      calls++;
      if (mode === "throw") throw new Error("CIM unavailable");
      if (mode === "nan") return { loadPercent: NaN, source: "stub", measuredAt: "x" };
      return { loadPercent: 42, source: "stub-source", measuredAt: "2026-01-01T00:00:00.000Z" };
    });
    check("(A1) cold cache: first read is null (never a fake 0) ...", HL.getHostLoad() === null);
    await HL.__settleHostLoadForTest();
    const warm = HL.getHostLoad();
    check("(A1) ... and the NEXT read carries the background-measured reading", warm?.loadPercent === 42 && warm.source === "stub-source" && warm.measuredAt === "2026-01-01T00:00:00.000Z");
    check("(A1) a reading inside the TTL does NOT re-measure (one reader call so far)", calls === 1);

    mode = "throw";
    const stale = HL.getHostLoad(Date.now() + HL.HOST_LOAD_TTL_MS + 1);
    check("(A2) past the TTL the last good reading is still served while a refresh runs", stale?.loadPercent === 42);
    await HL.__settleHostLoadForTest();
    check("(A2) a FAILED measurement clears the cache -> null, not the stale 42 and not 0", HL.getHostLoad() === null);
    await HL.__settleHostLoadForTest();

    mode = "nan";
    HL.getHostLoad(); await HL.__settleHostLoadForTest();
    check("(A3) a non-finite reading is null, not NaN/0", HL.getHostLoad() === null);
    await HL.__settleHostLoadForTest();

    mode = "ok";
    HL.getHostLoad(); await HL.__settleHostLoadForTest();
    check("(A4) recovers once the reader answers again", HL.getHostLoad()?.loadPercent === 42);
    mode = "throw";
    check("(A4) a reading older than the max age is dropped (null) even before a refresh lands", HL.getHostLoad(Date.now() + HL.HOST_LOAD_MAX_AGE_MS + 1) === null);
    await HL.__settleHostLoadForTest();

    // Never blocks: a reader that never resolves must not stall the synchronous read.
    HL.__setHostLoadReaderForTest(() => new Promise(() => {}));
    const t0 = Date.now();
    const r1 = HL.getHostLoad(), r2 = HL.getHostLoad();
    check("(A5) a hung reader returns null immediately (read is synchronous, never awaits it)", r1 === null && r2 === null && Date.now() - t0 < 200);
  }

  // ============================ (A) surfaced on capacity + gate_queue ============================
  {
    HL.__setHostLoadReaderForTest(async () => ({ loadPercent: 73.5, source: "stub-surface", measuredAt: "2026-02-02T00:00:00.000Z" }));
    const P = "hlr-cap", repo = makeRepo();
    seedProject(P, repo);
    const mgrId = `${P}-mgr1`;
    svcFast.getWorkerCapacity(mgrId); // cold read warms the cache
    await HL.__settleHostLoadForTest();
    const cap = svcFast.getWorkerCapacity(mgrId);
    check("(A6) capacity carries hostLoad {loadPercent,source,measuredAt}", cap.hostLoad?.loadPercent === 73.5 && cap.hostLoad.source === "stub-surface" && cap.hostLoad.measuredAt === "2026-02-02T00:00:00.000Z");
    check("(A6) capacity keeps its original slot keys", cap.cap > 0 && cap.live === 0 && cap.inFlight === 0 && cap.free === cap.cap);
    const gq = svcFast.gateQueueForManager(P);
    check("(A7) gate_queue snapshot carries the same hostLoad", gq.hostLoad?.loadPercent === 73.5 && gq.hostLoad.source === "stub-surface");
    check("(A7) gate_queue still carries its semaphore fields", typeof gq.cap === "number" && Array.isArray(gq.running) && typeof gq.restartSafe === "boolean");
    check("(A8) an unresolvable manager yields all-zero slots with hostLoad:null (not a fake load)", (() => { const z = svcFast.getWorkerCapacity("no-such"); return z.cap === 0 && z.hostLoad === null; })());

    HL.__setHostLoadReaderForTest(async () => { throw new Error("no CIM"); });
    svcFast.getWorkerCapacity(mgrId); await HL.__settleHostLoadForTest();
    check("(A9) measurement failure -> capacity.hostLoad null (slots still reported)", svcFast.getWorkerCapacity(mgrId).hostLoad === null && svcFast.getWorkerCapacity(mgrId).cap > 0);
    check("(A9) measurement failure -> gate_queue.hostLoad null", svcFast.gateQueueForManager(P).hostLoad === null);
    await HL.__settleHostLoadForTest();
  }

  // Quiet stub for the spawn scenarios (no powershell child per capacity read).
  HL.__setHostLoadReaderForTest(async () => ({ loadPercent: 1, source: "stub-quiet", measuredAt: now }));

  // ============================ (B1) failed spawn -> notice names retryOpId; replay is the EXACT kickoff ============================
  {
    const P = "hlr-b1", repo = makeRepo();
    seedProject(P, repo);
    const mgrId = `${P}-mgr1`, taskId = addTask(P, "b1");
    const kickoff = "LINE one \u2014 unicode \u00e9\n\n  indented  line with `ticks` and \"quotes\"\nTRAILING-MARKER-" + randomUUID() + "\n";
    const { opId, nudge } = await failSpawn(mgrId, { taskId, agentId: `${P}-dev`, kickoffPrompt: kickoff });
    worktrees.push(...leftoverWorktreePaths(P).map((wt) => [repo, wt]));
    check("(B1) the spawn-failed notice names the retryOpId", nudge.text.includes(`retryOpId:"${opId}"`));
    check("(B1) the notice still says re-call worker_spawn and does NOT embed the kickoff", nudge.text.includes("re-call worker_spawn") && !nudge.text.includes("TRAILING-MARKER"));

    const res = svcTiny.resolveSpawnRetry(mgrId, opId);
    check(`(B1) resolveSpawnRetry accepts the failed op${res.ok ? "" : ` [refused: ${res.error}]`}`, res.ok === true);
    check("(B1) the replayed kickoff is byte-identical to the original", res.ok && res.opts.kickoffPrompt === kickoff);
    check("(B1) taskId + agentId replay unchanged", res.ok && res.opts.taskId === taskId && res.opts.agentId === `${P}-dev`);

    const again = svcTiny.resolveSpawnRetry(mgrId, opId);
    check("(B1) a SECOND replay of the same failure is refused (entry consumed)", again.ok === false && /unknown or expired/.test(again.error));

    const replay = await svcFast.spawnWorkerTracked(mgrId, res.opts);
    check("(B1) feeding the resolved args back into spawnWorkerTracked starts the worker", replay.settled === true && replay.ok === true && !!db.listLiveWorkers().find((w) => w.taskId === taskId));
    if (replay.ok) { worktrees.push([repo, replay.value.worktreePath]); try { host.stop(replay.value.id, "hard"); } catch { /* cleanup */ } }
  }

  // ============================ (B2) taskless failure replays without a task ============================
  {
    const P = "hlr-b2", repo = makeRepo();
    seedProject(P, repo);
    const mgrId = `${P}-mgr1`;
    const { opId } = await failSpawn(mgrId, { agentId: `${P}-dev`, kickoffPrompt: "TASKLESS-KICKOFF" });
    worktrees.push(...leftoverWorktreePaths(P).map((wt) => [repo, wt]));
    const res = svcTiny.resolveSpawnRetry(mgrId, opId);
    check("(B2) taskless failure is replayable with its exact kickoff and no taskId", res.ok && res.opts.kickoffPrompt === "TASKLESS-KICKOFF" && !res.opts.taskId);
  }

  // ============================ (B3) another manager's op is never replayable ============================
  {
    const P = "hlr-b3", repo = makeRepo();
    seedProject(P, repo);
    const Q = "hlr-b3x", repoQ = makeRepo();
    seedProject(Q, repoQ);
    const taskId = addTask(P, "b3");
    const { opId } = await failSpawn(`${P}-mgr1`, { taskId, agentId: `${P}-dev`, kickoffPrompt: "PRIVATE-KICKOFF" });
    worktrees.push(...leftoverWorktreePaths(P).map((wt) => [repo, wt]));
    const foreign = svcTiny.resolveSpawnRetry(`${Q}-mgr1`, opId);
    check("(B3) a different manager lineage gets the same 'unknown or expired' refusal (no leak)", foreign.ok === false && /unknown or expired/.test(foreign.error) && !JSON.stringify(foreign).includes("PRIVATE-KICKOFF"));
    check("(B3) refusing the foreigner did NOT consume the owner's entry", svcTiny.resolveSpawnRetry(`${P}-mgr1`, opId).ok === true);
    check("(B3) a made-up op id is refused", svcTiny.resolveSpawnRetry(`${P}-mgr1`, "does-not-exist").ok === false);
  }

  // ============================ (B4) task already has a live worker -> refused ============================
  {
    const P = "hlr-b4", repo = makeRepo();
    seedProject(P, repo);
    const mgrId = `${P}-mgr1`, taskId = addTask(P, "b4");
    const { opId } = await failSpawn(mgrId, { taskId, agentId: `${P}-dev`, kickoffPrompt: "K4" });
    worktrees.push(...leftoverWorktreePaths(P).map((wt) => [repo, wt]));
    const manual = await svcFast.spawnWorkerTracked(mgrId, { taskId, agentId: `${P}-dev`, kickoffPrompt: "K4-manual" });
    check("(B4) setup: a manual re-spawn produced a live worker", manual.ok === true && !!db.listLiveWorkers().find((w) => w.taskId === taskId));
    const res = svcTiny.resolveSpawnRetry(mgrId, opId);
    check("(B4) replay refused because the task already has a live worker", res.ok === false && /already has a live worker/.test(res.error));
    if (manual.ok) { worktrees.push([repo, manual.value.worktreePath]); try { host.stop(manual.value.id, "hard"); } catch { /* cleanup */ } }
  }

  // ============================ (B5) task now held -> refused; unheld -> accepted (control) ============================
  {
    const P = "hlr-b5", repo = makeRepo();
    seedProject(P, repo);
    const mgrId = `${P}-mgr1`, taskId = addTask(P, "b5");
    const { opId } = await failSpawn(mgrId, { taskId, agentId: `${P}-dev`, kickoffPrompt: "K5" });
    worktrees.push(...leftoverWorktreePaths(P).map((wt) => [repo, wt]));
    db.updateTask(taskId, { held: true });
    const held = svcTiny.resolveSpawnRetry(mgrId, opId);
    check("(B5) replay refused while the task is held", held.ok === false && /now held/.test(held.error));
    db.updateTask(taskId, { held: false });
    check("(B5) control: the SAME op replays once the hold is cleared (refusal came from the hold, and was non-consuming)", svcTiny.resolveSpawnRetry(mgrId, opId).ok === true);
  }

  // ============================ (B6) task now terminal -> refused ============================
  {
    const P = "hlr-b6", repo = makeRepo();
    seedProject(P, repo);
    const mgrId = `${P}-mgr1`, taskId = addTask(P, "b6");
    const { opId } = await failSpawn(mgrId, { taskId, agentId: `${P}-dev`, kickoffPrompt: "K6" });
    worktrees.push(...leftoverWorktreePaths(P).map((wt) => [repo, wt]));
    db.updateTask(taskId, { columnKey: "done" });
    const res = svcTiny.resolveSpawnRetry(mgrId, opId);
    check("(B6) replay refused once the task is in the terminal column", res.ok === false && /terminal column/.test(res.error));
  }

  // ============================ (B7) retention: the kickoff expires after the TTL ============================
  {
    const P = "hlr-b7", repo = makeRepo();
    seedProject(P, repo);
    const mgrId = `${P}-mgr1`;
    const { opId } = await failSpawn(mgrId, { agentId: `${P}-dev`, kickoffPrompt: "K7" });
    worktrees.push(...leftoverWorktreePaths(P).map((wt) => [repo, wt]));
    const realNow = Date.now;
    Date.now = () => realNow() + FAILED_SPAWN_RETRY_TTL_MS + 1000;
    let res;
    try { res = svcTiny.resolveSpawnRetry(mgrId, opId); } finally { Date.now = realNow; }
    check("(B7) past the retention TTL the op is unknown/expired (kickoff dropped)", res.ok === false && /unknown or expired/.test(res.error));
    check("(B7) and it stays gone after the clock is restored (swept, not just hidden)", svcTiny.resolveSpawnRetry(mgrId, opId).ok === false);
  }

  // ============================ (B8) a SUCCESSFUL pending spawn stores nothing ============================
  {
    const P = "hlr-b8", repo = makeRepo();
    seedProject(P, repo);
    const mgrId = `${P}-mgr1`, taskId = addTask(P, "b8");
    const r = await svcTiny.spawnWorkerTracked(mgrId, { taskId, agentId: `${P}-dev`, kickoffPrompt: "K8" });
    check("(B8) degrades to pending", r.settled === false);
    await waitUntil(() => !svcTiny.listPendingSpawns(mgrId).some((op) => op.taskId === taskId), { timeoutMs: 20_000, label: "(B8) pending spawn settles" });
    check("(B8) a spawn that SUCCEEDED has no replayable kickoff", svcTiny.resolveSpawnRetry(mgrId, r.op.opId).ok === false);
    const w = db.listLiveWorkers().find((x) => x.taskId === taskId);
    if (w) { worktrees.push([repo, w.worktreePath]); try { host.stop(w.id, "hard"); } catch { /* cleanup */ } }
  }
} finally {
  HL.__setHostLoadReaderForTest(async () => { throw new Error("test over"); });
  for (const [repo, wt] of worktrees) { if (wt) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } } }
  db.close();
  cleanupPathSync(tmpHome);
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

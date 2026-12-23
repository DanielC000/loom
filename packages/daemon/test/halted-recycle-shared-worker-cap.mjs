import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 683d7f60: a manager recycle that HALTS after its "workers" step leaves the workers on the SUCCESSOR while the
// predecessor stays live and spawn-capable. Each side counted only its own rows, so the pair could exceed
// maxConcurrentWorkers. A halted pair now SHARES one cap (capacity, admission, pending spawns); worker_list rows
// stay exact-parent.
//
// DETERMINISTIC + CLAUDE-FREE: a REAL Db + SessionService behind the REAL manager MCP tools, a FAKE pty
// (createSeamHost), a real temp git repo behind createWorktree. The halt is produced with the REAL
// insertRecycleSuccessor + attemptManagerOwnershipTransfer (a later step forced to fail) plus the same
// recycle_ownership_transfer_failed event recycleManager files.
//
// Proves:
//   (A) halted AFTER workers (workers on S, P live): both see live 2 / free 0; a spawn from EITHER side is refused at
//       the cap; freeing one slot lets exactly one spawn through and the combined live count never exceeds the cap.
//   (B) a claim key counts ONCE for the pair (dedupe), seen from both sides.
//   (C) halted because the "workers" step itself failed (P keeps the workers): S is refused too.
//   (D) recycle_reattempt completes the transfer: the pair collapses; S is the sole owner, P is retired.
//   (E) COST: a manager with no recycle link, or a completed recycle (retired predecessor), does ZERO event reads per
//       capacity/pending/scope call; a halted pair does EXACTLY ONE (counted through a seam, never wall-clock).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("loom-hrswc-");
requireHermeticEnv();
process.env.LOOM_RECYCLE_SUCCESSOR_SETTLE_FLUSH_DELAY_MS = "20";
process.env.LOOM_RECYCLE_SUCCESSOR_SETTLE_POLL_MS = "10";
process.env.LOOM_MCP_READY_TIMEOUT_MS = "25";

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { currentHaltedSuccessor } = await import("../dist/orchestration/crash-orphaned-workers.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const GIT_ID = "-c user.email=hrswc@loom -c user.name=hrswc";
const repo = path.join(os.tmpdir(), `loom-hrswc-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# hrswc\n");
execSync(`git init -q && git config user.email hrswc@loom && git config user.name hrswc`, { cwd: repo });
commitAll(repo, "init", GIT_ID);

const now = new Date().toISOString();
const db = new Db();
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const host = new (createSeamHost(PtyHost))(events);
const svc = new SessionService(db, host, new OrchestrationControl());
const router = new OrchestrationMcpRouter(db, svc);

const connect = async (mgrId) => {
  const server = router.buildServer(mgrId, "manager");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: `hrswc-${mgrId}`, version: "0" });
  await client.connect(clientT);
  return async (name, args) => JSON.parse((await client.callTool({ name, arguments: args ?? {} })).content[0].text);
};

db.insertProject({ id: "pH", name: "Hrswc", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 2 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pH", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pH", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
const mkManager = (id) => db.insertSession({ id, projectId: "pH", agentId: "agentMgr", engineSessionId: `eng-${id}`, title: null,
  cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });
const mkWorker = (id, parent) => db.insertSession({ id, projectId: "pH", agentId: "agentDev", engineSessionId: `eng-${id}`, title: null,
  cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: parent });
const mkTask = (title) => { const id = randomUUID(); db.insertTask({ id, projectId: "pH", title, body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now }); return id; };

// recycleManager's own two calls, back to back. `failStep` makes ONE ownership-transfer step fail permanently, which
// is what makes recycleManager HALT (it then files recycle_ownership_transfer_failed, reproduced here).
const haltedRecycle = (oldId, freshId, failStep) => {
  const fresh = { id: freshId, projectId: "pH", agentId: "agentMgr", engineSessionId: null, title: null, cwd: repo,
    processState: "starting", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: "manager", gen: 1, recycledFrom: oldId };
  db.insertRecycleSuccessor(fresh, oldId);
  db.setProcessState(freshId, "live");
  const method = failStep === "workers" ? "reparentLiveWorkers" : "reparentWakes";
  const orig = Db.prototype[method];
  Db.prototype[method] = function () { throw new Error("injected permanent failure"); };
  let res;
  try { res = svc.attemptManagerOwnershipTransfer(oldId, freshId); } finally { Db.prototype[method] = orig; }
  db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: freshId, workerSessionId: oldId,
    kind: "recycle_ownership_transfer_failed", detail: { recycledFrom: oldId, gen: 1, failedSteps: res.failedSteps } });
  db.clearRecycleSettlePending(oldId);
  return res;
};
const liveOf = (...parents) => parents.reduce((n, p) => n + db.listWorkers(p).filter((w) => w.processState === "live").length, 0);
const cap = (id) => svc.getWorkerCapacity(id);
const worktrees = [];

try {
  // ===================== (A) halted AFTER the workers step =====================
  mkManager("mgrP"); mkWorker("wP1", "mgrP"); mkWorker("wP2", "mgrP");
  const resA = haltedRecycle("mgrP", "mgrS");
  check("(A) setup: only a non-workers step failed and the workers moved to the successor",
    resA.failedSteps.includes("wakes") && !resA.failedSteps.includes("workers") && db.listWorkers("mgrS").length === 2 && db.listWorkers("mgrP").length === 0);
  check("(A) setup: the pair is a genuine unresolved halt with the predecessor live", currentHaltedSuccessor(db, "mgrP")?.id === "mgrS" && db.getSession("mgrP").processState === "live");
  check("(A) the predecessor's capacity shows the PARTNER's load (live 2, free 0)", cap("mgrP").live === 2 && cap("mgrP").free === 0);
  check("(A) the successor's capacity is the same pair view", JSON.stringify(cap("mgrP")) === JSON.stringify(cap("mgrS")));
  const callP = await connect("mgrP");
  const callS = await connect("mgrS");
  const rejP = await callP("worker_spawn", { taskId: mkTask("tA1"), agentId: "agentDev", kickoffPrompt: "A1" });
  check("(A) the live predecessor is refused at the cap (the overshoot this card closes)", rejP.error === "concurrency cap reached (2)");
  const rejS = await callS("worker_spawn", { taskId: mkTask("tA2"), agentId: "agentDev", kickoffPrompt: "A2" });
  check("(A) the successor is refused at the cap too", rejS.error === "concurrency cap reached (2)");
  check("(A) worker_list rows stay exact-parent (P lists none, S lists its two); capacity is the pair's",
    (await callP("worker_list")).filter((w) => w.workerSessionId).length === 0 && (await callS("worker_list")).filter((w) => w.workerSessionId).length === 2);
  db.setProcessState("wP1", "exited");
  check("(A) freeing one slot frees it for BOTH sides (free 1)", cap("mgrP").free === 1 && cap("mgrS").free === 1);
  const okP = await callP("worker_spawn", { taskId: mkTask("tA3"), agentId: "agentDev", kickoffPrompt: "A3" });
  worktrees.push(okP.worktreePath);
  check("(A) exactly one spawn is admitted and it stays on the predecessor", !!okP.workerSessionId && db.getSession(okP.workerSessionId)?.parentSessionId === "mgrP");
  const rejS2 = await callS("worker_spawn", { taskId: mkTask("tA4"), agentId: "agentDev", kickoffPrompt: "A4" });
  check("(A) the successor is refused again once the predecessor took the slot", rejS2.error === "concurrency cap reached (2)");
  check("(A) the combined live count never exceeded the cap (2)", liveOf("mgrP", "mgrS") === 2);

  // ===================== (B) dedupe =====================
  svc.inFlightSpawnCountByManager.set("mgrP", 1);
  db.setProcessState(okP.workerSessionId, "exited");
  const bP = cap("mgrP"); const bS = cap("mgrS");
  check("(B) one claim keyed to P counts ONCE for the pair, seen from P and from S (inFlight 1, live 1, free 0)",
    bP.inFlight === 1 && bS.inFlight === 1 && bP.live === 1 && bP.free === 0 && bS.free === 0);
  svc.inFlightSpawnCountByManager.set("mgrS", 1);
  check("(B) a claim on each side counts as two", cap("mgrP").inFlight === 2);
  svc.inFlightSpawnCountByManager.clear();

  // ===================== (C) halted because the workers step itself failed =====================
  mkManager("mgrQ"); mkWorker("wQ1", "mgrQ"); mkWorker("wQ2", "mgrQ");
  const resC = haltedRecycle("mgrQ", "mgrR", "workers");
  check("(C) setup: the workers step failed so the predecessor KEEPS both workers", resC.failedSteps.includes("workers") && db.listWorkers("mgrQ").length === 2 && db.listWorkers("mgrR").length === 0);
  const callR = await connect("mgrR");
  check("(C) the successor sees the predecessor's load (live 2, free 0)", cap("mgrR").live === 2 && cap("mgrR").free === 0);
  const rejR = await callR("worker_spawn", { taskId: mkTask("tC1"), agentId: "agentDev", kickoffPrompt: "C1" });
  check("(C) the successor is refused at the cap", rejR.error === "concurrency cap reached (2)");

  // ===================== (D) recycle_reattempt completes the transfer =====================
  mkManager("mgrX"); mkWorker("wX1", "mgrX"); mkWorker("wX2", "mgrX");
  haltedRecycle("mgrX", "mgrY");
  check("(D) setup: halted, workers on the successor, pair view live 2", cap("mgrX").live === 2 && cap("mgrY").live === 2);
  const origAlive = host.isAlive.bind(host), origReady = host.hasReachedReady.bind(host), origStopping = host.isStopping.bind(host);
  host.isAlive = () => true; host.hasReachedReady = () => true; host.isStopping = () => false;
  let reattempt;
  try { reattempt = await svc.reattemptManagerOwnershipTransfer("mgrX", "handoff"); } finally { host.isAlive = origAlive; host.hasReachedReady = origReady; host.isStopping = origStopping; }
  check("(D) recycle_reattempt resolves the transfer", reattempt?.outcome === "resolved" && reattempt.successorId === "mgrY");
  check("(D) the pair collapsed: the successor is the sole owner with live 2 and free 0", currentHaltedSuccessor(db, "mgrX") === undefined && cap("mgrY").live === 2 && cap("mgrY").free === 0);
  check("(D) the retired predecessor no longer shares the successor's load (its own view is empty)", cap("mgrX").live === 0);
  const callY = await connect("mgrY");
  const rejY = await callY("worker_spawn", { taskId: mkTask("tD1"), agentId: "agentDev", kickoffPrompt: "D1" });
  check("(D) the successor is still held to the cap after the resolve", rejY.error === "concurrency cap reached (2)");

  // ===================== (C2) the halted PREDECESSOR has EXITED but its workers stay live under it =====================
  db.setProcessState("mgrQ", "exited");
  check("(C2) setup: the halt is still unresolved with the predecessor exited and both workers live under it", currentHaltedSuccessor(db, "mgrQ")?.id === "mgrR" && liveOf("mgrQ") === 2);
  check("(C2) the successor still sees the exited predecessor's load (live 2, free 0)", cap("mgrR").live === 2 && cap("mgrR").free === 0);
  const rejR2 = await callR("worker_spawn", { taskId: mkTask("tC2"), agentId: "agentDev", kickoffPrompt: "C2" });
  check("(C2) the successor is refused at the cap (R1: it used to be admitted, 3 live at cap 2)", rejR2.error === "concurrency cap reached (2)");
  check("(C2) the exited predecessor's own view is the pair's too (a parked-worker resume or drain for it admits against the pair)", cap("mgrQ").live === 2 && cap("mgrQ").free === 0);

  // ===================== (F) cap-queue drains reach BOTH halves of a halted pair =====================
  // A queued entry sits under the id that was refused; a slot freed on the OTHER half must still fire it, oldest first.
  const mkPair = (p, s) => { mkManager(p); mkWorker(`${p}w1`, p); mkWorker(`${p}w2`, p); haltedRecycle(p, s); return { callP: connect(p), callS: connect(s) }; };
  const queueRefused = async (call, label) => {
    const r = await call("worker_spawn", { taskId: mkTask(label), agentId: "agentDev", kickoffPrompt: label });
    return r;
  };
  { // F1: P (0 workers) refused and queued under P; a worker ON S exits; only the S-side drain trigger runs.
    const { callP } = mkPair("mgrF1p", "mgrF1s");
    const q = await queueRefused(await callP, "F1");
    check("(F1) setup: the predecessor's spawn is refused and cap-queued under it", q.error === "concurrency cap reached (2)" && svc.capQueue.listByManager("mgrF1p").length === 1);
    db.setProcessState("mgrF1pw1", "exited");
    await svc.maybeDrainCapQueue("mgrF1s");
    check("(F1) a slot freed on the SUCCESSOR drains the PREDECESSOR's queued entry (it fires under the predecessor)",
      svc.capQueue.listByManager("mgrF1p").length === 0 && db.listWorkers("mgrF1p").some((w) => w.taskId && w.processState === "live"));
    for (const w of db.listWorkers("mgrF1p")) worktrees.push(w.worktreePath);
    check("(F1) the combined live count stayed at the cap", liveOf("mgrF1p", "mgrF1s") === 2);
  }
  { // F2: the converse — S refused and queued; a slot frees on P's side (P's own workers stay live under P here).
    mkManager("mgrF2p"); mkWorker("mgrF2pw1", "mgrF2p"); mkWorker("mgrF2pw2", "mgrF2p");
    haltedRecycle("mgrF2p", "mgrF2s", "workers");
    const callS2 = await connect("mgrF2s");
    const q = await queueRefused(callS2, "F2");
    check("(F2) setup: the successor's spawn is refused and cap-queued under it", q.error === "concurrency cap reached (2)" && svc.capQueue.listByManager("mgrF2s").length === 1);
    db.setProcessState("mgrF2pw1", "exited");
    await svc.maybeDrainCapQueue("mgrF2p");
    check("(F2) a slot freed on the PREDECESSOR drains the SUCCESSOR's queued entry",
      svc.capQueue.listByManager("mgrF2s").length === 0 && db.listWorkers("mgrF2s").some((w) => w.taskId && w.processState === "live"));
    for (const w of db.listWorkers("mgrF2s")) worktrees.push(w.worktreePath);
    check("(F2) the combined live count stayed at the cap", liveOf("mgrF2p", "mgrF2s") === 2);
  }
  { // F3: FIFO across the two queues with ONE free slot: the older (P) entry fires, the newer (S) one stays queued.
    const { callP, callS } = mkPair("mgrF3p", "mgrF3s");
    const cp = await callP; const cs = await callS;
    const qp = await queueRefused(cp, "F3p");
    await new Promise((r) => setTimeout(r, 5)); // distinct queuedAt (ISO ms) so "older" is unambiguous
    const qs = await queueRefused(cs, "F3s");
    check("(F3) setup: both halves hold one queued entry, P's older", qp.error && qs.error && svc.capQueue.listByManager("mgrF3p").length === 1 && svc.capQueue.listByManager("mgrF3s").length === 1);
    db.setProcessState("mgrF3pw1", "exited");
    await svc.maybeDrainCapQueue("mgrF3s"); // started from the half holding the NEWER entry, so "caller first" cannot pass
    check("(F3) one slot fires exactly the OLDEST entry (P's) and leaves S's queued: no double fire, no overshoot",
      svc.capQueue.listByManager("mgrF3p").length === 0 && svc.capQueue.listByManager("mgrF3s").length === 1 && liveOf("mgrF3p", "mgrF3s") === 2);
    for (const w of db.listWorkers("mgrF3p")) worktrees.push(w.worktreePath);
  }

  { // RA: recycleWorker's drain suppression is SCOPE-WIDE. Suppression on EITHER half blocks the other half's queued entry.
    for (const [suppressOn, queueOn, tag] of [["s", "p", "RA1"], ["p", "s", "RA2"]]) {
      const p = `mgr${tag}p`, s = `mgr${tag}s`;
      mkManager(p); mkWorker(`${p}w1`, p); mkWorker(`${p}w2`, p);
      haltedRecycle(p, s, tag === "RA2" ? "workers" : undefined); // RA2: P keeps its workers (a slot can free on P)
      const q = await queueRefused(await connect(queueOn === "p" ? p : s), tag);
      check(`(${tag}) setup: the ${queueOn === "p" ? "predecessor" : "successor"}'s spawn is refused and queued`, q.error === "concurrency cap reached (2)" && svc.capQueue.listByManager(queueOn === "p" ? p : s).length === 1);
      const sup = suppressOn === "p" ? p : s;
      // A worker id with no row: only the hold's manager id can cover the scope, never a worker's parent.
      const hold = svc.holdCapQueueDrain(sup, "no-such-worker");
      db.setProcessState(tag === "RA2" ? `${p}w1` : `${p}w1`, "exited"); // frees a slot for the pair
      await svc.maybeDrainCapQueue(sup === p ? s : p); // the OTHER half's exit trigger
      check(`(${tag}) a slot freed while the ${suppressOn === "p" ? "predecessor" : "successor"} is suppressed does NOT fire the other half's queued entry (cap stays 1 live)`,
        svc.capQueue.listByManager(queueOn === "p" ? p : s).length === 1 && liveOf(p, s) === 1);
      svc.releaseCapDrainHold(hold);
      await svc.maybeDrainCapQueue(sup); // recycleWorker's finally catch-up covers the whole scope
      check(`(${tag}) after un-suppress the catch-up drain on the suppressed half fires the queued entry`,
        svc.capQueue.listByManager(queueOn === "p" ? p : s).length === 0 && liveOf(p, s) === 2);
      for (const w of [...db.listWorkers(p), ...db.listWorkers(s)]) worktrees.push(w.worktreePath);
    }
  }

  { // RB: an EXITED halted predecessor never owns a spawn; its queued entries are re-keyed onto the live half.
    mkManager("mgrRBp"); mkWorker("mgrRBpw1", "mgrRBp"); mkWorker("mgrRBpw2", "mgrRBp");
    haltedRecycle("mgrRBp", "mgrRBs", "workers"); // P keeps both workers
    const callRBp = await connect("mgrRBp");
    const q = await queueRefused(callRBp, "RB");
    check("(RB) setup: P's spawn is refused and queued under P", q.error === "concurrency cap reached (2)" && svc.capQueue.listByManager("mgrRBp").length === 1);
    db.setProcessState("mgrRBp", "exited");
    db.setProcessState("mgrRBpw1", "exited"); // a P-worker exit: the index.ts exit trigger drains under the exited P
    await svc.maybeDrainCapQueue("mgrRBp");
    const spawned = db.listWorkers("mgrRBs").filter((w) => w.taskId && w.processState === "live");
    check("(RB) the P-worker exit trigger re-keys P's entry onto the LIVE half and fires it there", svc.capQueue.listByManager("mgrRBp").length === 0 && svc.capQueue.listByManager("mgrRBs").length === 0 && spawned.length === 1);
    check("(RB) no worker was ever parented to the exited predecessor beyond its original ones", db.listWorkers("mgrRBp").filter((w) => w.taskId && w.id !== "mgrRBpw1" && w.id !== "mgrRBpw2" && w.processState === "live").length === 0);
    for (const w of db.listWorkers("mgrRBs")) worktrees.push(w.worktreePath);
    // S-side free fires P's (re-keyed) entry under S: queue under exited P again, free a slot, drain from S.
    const task2 = mkTask("RB2");
    svc.capQueue.record("mgrRBp", "agentDev", task2, "RB2 kickoff");
    db.setProcessState("mgrRBpw2", "exited");
    await svc.maybeDrainCapQueue("mgrRBs");
    check("(RB) a slot freed on the live half fires the exited predecessor's entry UNDER THE LIVE HALF",
      svc.capQueue.listByManager("mgrRBp").length === 0 && db.listWorkers("mgrRBs").some((w) => w.taskId === task2 && w.processState === "live"));
    for (const w of db.listWorkers("mgrRBs")) worktrees.push(w.worktreePath);
    // no live half at all: nothing is spawned, entries stay queued
    mkManager("mgrRCp"); mkWorker("mgrRCpw1", "mgrRCp"); mkWorker("mgrRCpw2", "mgrRCp");
    haltedRecycle("mgrRCp", "mgrRCs", "workers");
    svc.capQueue.record("mgrRCp", "agentDev", mkTask("RC"), "RC kickoff");
    svc.capQueue.record("mgrRCs", "agentDev", mkTask("RC2"), "RC2 kickoff"); // the dead successor holds load too, so the pair still pairs
    db.setProcessState("mgrRCp", "exited"); db.setProcessState("mgrRCs", "exited"); db.setProcessState("mgrRCpw1", "exited");
    const before = db.listAllSessions().length;
    await svc.maybeDrainCapQueue("mgrRCp");
    check("(RB) with NO live half nothing spawns and the entry stays queued", db.listAllSessions().length === before && svc.capQueue.listByManager("mgrRCp").length === 1);
  }

  { // UL: a UsageLimitError ends the WHOLE interleaved drain (the limit is account-wide).
    const { UsageLimitError } = await import("../dist/orchestration/usage-awareness.js");
    mkManager("mgrULp"); mkWorker("mgrULpw1", "mgrULp"); mkWorker("mgrULpw2", "mgrULp");
    haltedRecycle("mgrULp", "mgrULs");
    svc.capQueue.record("mgrULp", "agentDev", mkTask("ULp"), "ULp kickoff");
    await new Promise((r) => setTimeout(r, 5));
    svc.capQueue.record("mgrULs", "agentDev", mkTask("ULs"), "ULs kickoff");
    db.setProcessState("mgrULpw1", "exited"); db.setProcessState("mgrULpw2", "exited");
    const calls = [];
    const origSpawn = svc.spawnWorker;
    svc.spawnWorker = async (id) => { calls.push(id); throw new UsageLimitError(undefined); };
    try { await svc.maybeDrainCapQueue("mgrULs"); } finally { svc.spawnWorker = origSpawn; }
    check("(UL) the drain stopped after the FIRST usage-limited spawn (one attempt, not one per half)", calls.length === 1 && calls[0] === "mgrULp");
    check("(UL) both entries are still queued, the usage-limited one back at the front", svc.capQueue.listByManager("mgrULp").length === 1 && svc.capQueue.listByManager("mgrULs").length === 1);
  }

  // ===================== (E) COST: event reads per call =====================
  mkManager("mgrZ"); // no recycle link at all
  db.setProcessState("mgrX", "exited"); // the settle's stop has landed (the fake host does not run it)
  // e2d4686a: the halt read is now ONE kind-filtered indexed LIMIT 1 (latestOwnershipTransferEvent) per call, never a
  // full listEventsForSession parse. `eventReads` counts the indexed reads; `fullParses` must stay 0 across the block.
  let eventReads = 0;
  let fullParses = 0;
  const origListEvents = Db.prototype.listEventsForSession;
  const origLatest = Db.prototype.latestOwnershipTransferEvent;
  Db.prototype.listEventsForSession = function (...a) { fullParses++; return origListEvents.apply(this, a); };
  Db.prototype.latestOwnershipTransferEvent = function (...a) { eventReads++; return origLatest.apply(this, a); };
  try {
    const reads = (fn) => { eventReads = 0; fn(); return eventReads; };
    check("(E) a manager with NO recycle link: 0 event reads for scope, capacity and pending spawns",
      reads(() => { svc.capacityScopeIds("mgrZ"); svc.getWorkerCapacity("mgrZ"); svc.listPendingSpawns("mgrZ"); }) === 0);
    check("(E) a COMPLETED recycle's head (retired predecessor, exited): 0 event reads",
      reads(() => { svc.capacityScopeIds("mgrY"); svc.getWorkerCapacity("mgrY"); svc.listPendingSpawns("mgrY"); }) === 0);
    check("(E) a halted pair costs EXACTLY ONE event read per scope call, from either side",
      reads(() => svc.capacityScopeIds("mgrP")) === 1 && reads(() => svc.capacityScopeIds("mgrS")) === 1);
    check("(E) one capacity read and one pending read of a halted pair cost one event read each",
      reads(() => svc.getWorkerCapacity("mgrP")) === 1 && reads(() => svc.listPendingSpawns("mgrS")) === 1);
    // Load-gated read: the exited halted predecessor (mgrQ, 2 live workers under it) still pairs; once it holds nothing it does not.
    check("(E) a halted pair whose predecessor has EXITED but holds live workers: the successor's scope pairs it for exactly ONE event read",
      JSON.stringify(svc.capacityScopeIds("mgrR")) === JSON.stringify(["mgrR", "mgrQ"]) && reads(() => svc.capacityScopeIds("mgrR")) === 1);
    db.setProcessState("wQ1", "exited"); db.setProcessState("wQ2", "exited");
    check("(E) the same exited predecessor holding NO load: 0 event reads and no pairing (the halt is event-based but irrelevant to the cap)",
      reads(() => svc.capacityScopeIds("mgrR")) === 0 && svc.capacityScopeIds("mgrR").length === 1);
    // An ordinary settle window (head with a LIVE immediate predecessor, no halt): exactly one read, one hop, no walk.
    mkManager("mgrW1");
    db.insertRecycleSuccessor({ id: "mgrW2", projectId: "pH", agentId: "agentMgr", engineSessionId: null, title: null, cwd: repo, processState: "starting", resumability: "unknown",
      busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 1, recycledFrom: "mgrW1" }, "mgrW1");
    db.clearRecycleSettlePending("mgrW1"); db.setProcessState("mgrW2", "live");
    check("(E) the head of an ordinary settle window (live immediate predecessor, no halt): exactly ONE event read", reads(() => svc.capacityScopeIds("mgrW2")) === 1);
    // Structural bound: a live middle node with a live successor AND a live predecessor opens both branches = 2 reads.
    db.insertRecycleSuccessor({ id: "mgrW3", projectId: "pH", agentId: "agentMgr", engineSessionId: null, title: null, cwd: repo, processState: "starting", resumability: "unknown",
      busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 2, recycledFrom: "mgrW2" }, "mgrW2");
    db.clearRecycleSettlePending("mgrW2"); db.setProcessState("mgrW3", "live");
    check("(E) the structural upper bound is TWO event reads per scope call (both branches open)", reads(() => svc.capacityScopeIds("mgrW2")) === 2);
    // Exercise the real worker_list / admission / pending paths on the halted pair too, then assert NO full parse anywhere.
    fullParses = 0;
    const callPE = await connect("mgrP");
    await callPE("worker_list");
    svc.capacityScopeIds("mgrP"); svc.getWorkerCapacity("mgrS"); svc.listPendingSpawns("mgrP"); svc.resolveSpawnOwner("mgrP");
    check("(E) e2d4686a: worker_list / capacity / scope / pending / resolveSpawnOwner on a halted pair do ZERO full event parses (listEventsForSession)", fullParses === 0);
  } finally { Db.prototype.listEventsForSession = origListEvents; Db.prototype.latestOwnershipTransferEvent = origLatest; }
} finally {
  try {
    const { removeWorktree } = await import("../dist/git/worktrees.js");
    for (const wt of [...new Set(worktrees.filter(Boolean))]) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } }
  } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

db.close(); // free the WAL handle before removing the temp dir (Windows)
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(failures === 0
  ? "\n✅ ALL PASS — a halted recycle pair shares one worker cap (capacity, admission, pending), a claim counts once, reattempt collapses the pair, and unlinked/completed managers read no events."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5a6607be: a worker_spawn that SETTLES after recycle_me's ownership transfer used to be stamped with
// the retired predecessor as its parent. recycleManager's reparentLiveWorkers had already run over a set that
// did not yet hold the row, so nothing ever moved it: worker_list (exact parent match) omitted it, and the
// successor's cap admission and capacity read undercounted it, until a per-id op self-healed the link.
//
// DETERMINISTIC + CLAUDE-FREE, hermetic: a REAL Db + SessionService behind the REAL manager MCP tools, a FAKE
// pty (createSeamHost) and a real temp git repo behind createWorktree. The recycle is interleaved at the
// deepest synchronous point of spawnWorker (just before the row's owner is resolved, after its last await)
// using the REAL Db.insertRecycleSuccessor + SessionService.attemptManagerOwnershipTransfer, the same two
// calls recycleManager makes back-to-back in one synchronous block (service.ts, recycleManager).
//
// Proves:
//   (A) recycle completed mid-spawn: the row is parented to the SUCCESSOR; worker_list(successor) lists it;
//       capacity/admission count it; while in flight the successor sees the placeholder and the claim; the
//       claim counters end at 0 for both ids; a same-args re-call from the successor attaches to the SAME
//       worker (reused:true, no second row) and reports a LIVE capacity.
//   (B) HALTED recycle (predecessor stays the live owner): the row STAYS on the predecessor.
//   (C) control: no recycle at all, the row is parented to the caller.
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

const tmpHome = useOwnLoomHome("loom-wsar-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const GIT_ID = "-c user.email=wsar@loom -c user.name=wsar";
const repo = path.join(os.tmpdir(), `loom-wsar-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# wsar\n");
execSync(`git init -q && git config user.email wsar@loom && git config user.name wsar`, { cwd: repo });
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
  const client = new Client({ name: `wsar-${mgrId}`, version: "0" });
  await client.connect(clientT);
  return async (name, args) => JSON.parse((await client.callTool({ name, arguments: args ?? {} })).content[0].text);
};

db.insertProject({ id: "pWsar", name: "Wsar", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 3 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pWsar", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pWsar", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
const mkManager = (id) => db.insertSession({ id, projectId: "pWsar", agentId: "agentMgr", engineSessionId: `eng-${id}`, title: null,
  cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });
const mkWorker = (id, parent) => db.insertSession({ id, projectId: "pWsar", agentId: "agentDev", engineSessionId: `eng-${id}`, title: null,
  cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: parent });
const mkTask = (title) => { const id = randomUUID(); db.insertTask({ id, projectId: "pWsar", title, body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now }); return id; };

// The same two calls recycleManager makes, back-to-back, synchronously (insertRecycleSuccessor links the
// successor; attemptManagerOwnershipTransfer then reparents). `breakWakes` makes one sibling step fail
// permanently, which is exactly what makes recycleManager HALT (files recycle_ownership_transfer_failed).
const recycleNow = (oldId, freshId, { halt = false } = {}) => {
  const fresh = { id: freshId, projectId: "pWsar", agentId: "agentMgr", engineSessionId: null, title: null, cwd: repo,
    processState: "starting", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: "manager", gen: 1, recycledFrom: oldId };
  db.insertRecycleSuccessor(fresh, oldId);
  db.setProcessState(freshId, "live");
  const orig = Db.prototype.reparentWakes;
  if (halt) Db.prototype.reparentWakes = function () { throw new Error("injected permanent failure"); };
  let res;
  try { res = svc.attemptManagerOwnershipTransfer(oldId, freshId); } finally { Db.prototype.reparentWakes = orig; }
  if (halt) {
    db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: freshId, workerSessionId: oldId,
      kind: "recycle_ownership_transfer_failed", detail: { recycledFrom: oldId, gen: 1, failedSteps: res.failedSteps } });
    db.clearRecycleSettlePending(oldId);
  }
  return res;
};

// Run `fn` at the point spawnWorker has finished every await and is about to resolve the row's owner.
let atWindow = null;
const origFire = svc.fireCodescapeRegisterWorktree.bind(svc);
svc.fireCodescapeRegisterWorktree = (...a) => { const f = atWindow; atWindow = null; f?.(); return origFire(...a); };

const inFlightOf = (id) => svc.inFlightSpawnCountByManager.get(id) ?? 0;
const worktrees = [];
try {
  // ===================== (A) the recycle completes while the spawn is between its awaits =====================
  mkManager("mgrA"); mkWorker("wA1", "mgrA"); mkWorker("wA2", "mgrA");
  const callA = await connect("mgrA");
  const taskA = mkTask("task A");
  let snap = null;
  atWindow = () => {
    recycleNow("mgrA", "mgrB");
    snap = {
      placeholders: svc.listPendingSpawns("mgrB").length,
      capacity: svc.getWorkerCapacity("mgrB"),
      claimOnA: inFlightOf("mgrA"), claimOnB: inFlightOf("mgrB"),
    };
  };
  const spawnA = await callA("worker_spawn", { taskId: taskA, agentId: "agentDev", kickoffPrompt: "GO A" });
  worktrees.push(spawnA.worktreePath);
  check("(A) setup: the spawn succeeded and the recycle ran inside its window", !!spawnA.workerSessionId && snap !== null);
  check("(A) while in flight, the SUCCESSOR sees the predecessor's spawn placeholder", snap?.placeholders === 1);
  check("(A) while in flight, the SUCCESSOR's capacity counts the predecessor's claim (inFlight 1, 2 live, free 0)",
    snap?.capacity.inFlight === 1 && snap?.capacity.live === 2 && snap?.capacity.free === 0);
  check("(A) the claim is still keyed to the id that incremented it (A), never moved to B", snap?.claimOnA === 1 && snap?.claimOnB === 0);
  const row = db.getSession(spawnA.workerSessionId);
  check("(A) the settled worker row is parented to the SUCCESSOR, not the retired predecessor", row?.parentSessionId === "mgrB");
  check("(A) the spawn's own capacity is for the successor (3 live, free 0)", spawnA.capacity?.live === 3 && spawnA.capacity?.free === 0);
  check("(A) db.listWorkers(successor) holds all three live workers", db.listWorkers("mgrB").filter((w) => w.processState === "live").length === 3);
  const callB = await connect("mgrB");
  const listB = await callB("worker_list");
  check("(A) worker_list(successor) includes the new worker", listB.some((w) => w.workerSessionId === spawnA.workerSessionId));
  check("(A) worker_list(successor) capacity counts it (live 3, inFlight 0, free 0)",
    listB[0]?.capacity?.live === 3 && listB[0]?.capacity?.inFlight === 0 && listB[0]?.capacity?.free === 0);
  check("(A) both ids' claim counters ended at 0 and no task claim is left", inFlightOf("mgrA") === 0 && inFlightOf("mgrB") === 0 && svc.inFlightSpawnTaskIds.size === 0);
  const taskA2 = mkTask("task A2");
  const rej = await callB("worker_spawn", { taskId: taskA2, agentId: "agentDev", kickoffPrompt: "GO A2" });
  check("(A) cap admission for the successor counts the settled worker (a 4th spawn is refused at cap 3)", rej.error === "concurrency cap reached (3)");
  // Free a slot AFTER the original settle, so a replayed snapshot (live 3) and a live read (live 2) differ.
  db.setProcessState("wA1", "exited");
  const again = await callB("worker_spawn", { taskId: taskA, agentId: "agentDev", kickoffPrompt: "GO A" });
  check("(A) a same-args re-call from the successor attaches to the SAME worker (reused, not a second spawn)",
    again.reused === true && again.workerSessionId === spawnA.workerSessionId);
  check("(A) exactly ONE worker row exists for the task", db.listWorkers("mgrB").filter((w) => w.taskId === taskA).length === 1);
  check("(A) a cache-hit's capacity is the LIVE read for the caller, not the frozen settle snapshot",
    JSON.stringify(again.capacity) === JSON.stringify(svc.getWorkerCapacity("mgrB")) && again.capacity?.live === 2);
  check("(A) counters still 0 for both ids after the re-call", inFlightOf("mgrA") === 0 && inFlightOf("mgrB") === 0);

  // ===================== (B) a HALTED recycle: the predecessor stays the live owner =====================
  mkManager("mgrC"); mkWorker("wC1", "mgrC");
  const callC = await connect("mgrC");
  const taskC = mkTask("task C");
  let snapC = null;
  atWindow = () => {
    recycleNow("mgrC", "mgrD", { halt: true });
    snapC = { claimOnC: inFlightOf("mgrC"), claimOnD: inFlightOf("mgrD"), succInFlight: svc.getWorkerCapacity("mgrD").inFlight, succPlaceholders: svc.listPendingSpawns("mgrD").length,
      predInFlight: svc.getWorkerCapacity("mgrC").inFlight, predPlaceholders: svc.listPendingSpawns("mgrC").length };
  };
  const spawnC = await callC("worker_spawn", { taskId: taskC, agentId: "agentDev", kickoffPrompt: "GO C" });
  worktrees.push(spawnC.worktreePath);
  // Card 683d7f60: a halted pair SHARES its capacity/pending view (one worker cap), so the successor now sees the
  // predecessor's claim too; the claim itself stays keyed to the predecessor (asserted below).
  check("(B) in the window the HALTED pair shares one view: both see the single in-flight claim and the single placeholder",
    snapC?.succInFlight === 1 && snapC?.succPlaceholders === 1 && snapC?.predInFlight === 1 && snapC?.predPlaceholders === 1);
  check("(B) the claim KEY stays on the predecessor in the window (C=1, D=0), only the COUNT is pair-shared", snapC?.claimOnC === 1 && snapC?.claimOnD === 0);
  check("(B) setup: the halted-recycle spawn succeeded", !!spawnC.workerSessionId && db.hasSuccessor("mgrC"));
  check("(B) the row STAYS on the halted predecessor", db.getSession(spawnC.workerSessionId)?.parentSessionId === "mgrC");
  check("(B) the halted predecessor's worker_list includes it", (await callC("worker_list")).some((w) => w.workerSessionId === spawnC.workerSessionId));
  check("(B) the halted successor's claim counters are untouched and both ids end at 0", inFlightOf("mgrC") === 0 && inFlightOf("mgrD") === 0);

  // ===================== (C) control: no recycle =====================
  mkManager("mgrE");
  const callE = await connect("mgrE");
  const spawnE = await callE("worker_spawn", { taskId: mkTask("task E"), agentId: "agentDev", kickoffPrompt: "GO E" });
  worktrees.push(spawnE.worktreePath);
  check("(C) with no recycle the row is parented to the caller", db.getSession(spawnE.workerSessionId)?.parentSessionId === "mgrE");

  // ===================== (E) a 3-generation chain: P -> Q -> R, the MIDDLE session Q stays live but is superseded =====================
  mkManager("mgrP"); mkWorker("wP1", "mgrP");
  const callP = await connect("mgrP");
  let snapE = null;
  atWindow = () => {
    recycleNow("mgrP", "mgrQ");
    recycleNow("mgrQ", "mgrR"); // Q is NOT stopped here: it stays live while superseded
    snapE = { live: db.getSession("mgrQ")?.processState, rInFlight: svc.getWorkerCapacity("mgrR").inFlight, qInFlight: svc.getWorkerCapacity("mgrQ").inFlight,
      rPlaceholders: svc.listPendingSpawns("mgrR").length, qPlaceholders: svc.listPendingSpawns("mgrQ").length };
  };
  const spawnP = await callP("worker_spawn", { taskId: mkTask("task P"), agentId: "agentDev", kickoffPrompt: "GO P" });
  worktrees.push(spawnP.worktreePath);
  check("(E) setup: the middle session is still live when the spawn settles", snapE?.live === "live" && !!spawnP.workerSessionId);
  check("(E) in the window only the HEAD (R) holds the claim and the placeholder, never the superseded middle (Q)",
    snapE?.rInFlight === 1 && snapE?.qInFlight === 0 && snapE?.rPlaceholders === 1 && snapE?.qPlaceholders === 0);
  check("(E) the row is parented to the head of the chain (R), not the live-but-superseded middle (Q)", db.getSession(spawnP.workerSessionId)?.parentSessionId === "mgrR");
  check("(E) R's capacity counts the spawned worker plus the reparented one (live 2)", svc.getWorkerCapacity("mgrR").live === 2);

  // ===================== (E2) a DEAD head: P0 -> P1 -> P2, P1 live but superseded, P2 dead =====================
  mkManager("mgrP0"); mkWorker("wP01", "mgrP0");
  const callP0 = await connect("mgrP0");
  atWindow = () => {
    recycleNow("mgrP0", "mgrP1");
    recycleNow("mgrP1", "mgrP2");
    db.setProcessState("mgrP2", "exited");
  };
  const spawnP0 = await callP0("worker_spawn", { taskId: mkTask("task P0"), agentId: "agentDev", kickoffPrompt: "GO P0" });
  worktrees.push(spawnP0.worktreePath);
  check("(E2) with the head dead the owner is the LAST LIVE node on the walk (P1), not the retired caller (P0)",
    !!spawnP0.workerSessionId && db.getSession(spawnP0.workerSessionId)?.parentSessionId === "mgrP1");

  // ===================== (F) the cap-queue clear after a spawn reaches the OWNER's queue =====================
  mkManager("mgrS");
  const callS = await connect("mgrS");
  svc.capQueue.record("mgrS", "agentDev", null, "queued taskless kickoff");
  check("(F) setup: a taskless cap-queued entry exists under the caller", svc.listCapQueuedSpawns("mgrS").length === 1);
  atWindow = () => recycleNow("mgrS", "mgrT"); // reparents the cap queue S -> T (real attemptManagerOwnershipTransfer)
  const spawnS = await callS("worker_spawn", { agentId: "agentDev", kickoffPrompt: "GO S taskless" });
  worktrees.push(spawnS.worktreePath);
  check("(F) the taskless spawn was owned by the successor", db.getSession(spawnS.workerSessionId)?.parentSessionId === "mgrT");
  check("(F) the reparented taskless cap-queue entry was cleared (else a drain would fire a duplicate worker)",
    svc.listCapQueuedSpawns("mgrT").length === 0 && svc.listCapQueuedSpawns("mgrS").length === 0);

  // ===================== (G) the REAL recycleManager, raced against an in-flight spawn =====================
  // Either interleave is valid (the recycle's synchronous block lands before or after the spawn's insert);
  // the invariant is the same: the settled row ends on the successor and is listed/counted there.
  mkManager("mgrU"); mkWorker("wU1", "mgrU");
  const callU = await connect("mgrU");
  const spawnUP = callU("worker_spawn", { taskId: mkTask("task U"), agentId: "agentDev", kickoffPrompt: "GO U" });
  // The spawn must be IN FLIGHT (its claim registered, so past the retired-caller refusal) before the recycle
  // starts: recycleManager itself awaits two async reads before its synchronous block, so on a host whose
  // spawn path is slower to reach its claim (Linux) the recycle used to land first and the spawn was
  // (correctly) refused as retired, which is not the race this section exercises. Event-anchored, not a sleep.
  for (let i = 0; i < 2000 && inFlightOf("mgrU") === 0; i++) await new Promise((r) => setImmediate(r));
  check("(G) setup: the spawn is in flight (claim registered) before the recycle starts", inFlightOf("mgrU") === 1);
  const freshU = await svc.recycleManager("mgrU", "continuation for the real-recycle race");
  const spawnU = await spawnUP;
  worktrees.push(spawnU.worktreePath);
  check("(G) real recycleManager: the settled spawn ends parented to the successor", !!spawnU.workerSessionId && db.getSession(spawnU.workerSessionId)?.parentSessionId === freshU.id);
  check("(G) real recycleManager: the successor lists it and counts it (live 2: the reparented worker + the spawn)",
    db.listWorkers(freshU.id).length === 2 && svc.getWorkerCapacity(freshU.id).live === 2 && svc.getWorkerCapacity(freshU.id).inFlight === 0);

  // ===================== (D) DEPTH: the owner reads stay cheap on a long, event-heavy recycle chain =====================
  // Counted through a seam on Db.prototype.listEventsForSession (the call every hop of a lineage walk makes
  // via currentHaltedSuccessor), never wall-clock time.
  const CHAIN = 25;
  const ids = Array.from({ length: CHAIN }, (_, i) => `chain${i}`);
  mkManager(ids[0]);
  for (let i = 1; i < CHAIN; i++) {
    db.insertRecycleSuccessor({ id: ids[i], projectId: "pWsar", agentId: "agentMgr", engineSessionId: null, title: null, cwd: repo,
      processState: "starting", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: i, recycledFrom: ids[i - 1] }, ids[i - 1]);
    db.clearRecycleSettlePending(ids[i - 1]);
    db.setProcessState(ids[i], "live");
  }
  // Card 683d7f60: a RETIRED predecessor is exited; the capacity scope only parses events for a recycle link
  // whose other half is still live OR still holds load (worker rows, cap-queue entries). The head's own chain is the realistic completed shape.
  for (let i = 0; i < CHAIN - 1; i++) db.setProcessState(ids[i], "exited");
  for (const id of ids) for (let k = 0; k < 30; k++) db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: id, kind: "recycle_begin", detail: { k } });
  const head = ids[CHAIN - 1];
  let eventReads = 0;
  // e2d4686a: every hop's halt read is now one kind-filtered indexed LIMIT 1 (latestOwnershipTransferEvent), so THAT is
  // the per-hop read counted; a full listEventsForSession parse must never happen on this path (asserted below).
  let fullParses = 0;
  const origListEvents = Db.prototype.listEventsForSession;
  const origLatest = Db.prototype.latestOwnershipTransferEvent;
  Db.prototype.listEventsForSession = function (...a) { fullParses++; return origListEvents.apply(this, a); };
  Db.prototype.latestOwnershipTransferEvent = function (...a) { eventReads++; return origLatest.apply(this, a); };
  try {
    const readAll = () => { svc.getWorkerCapacity(head); svc.listPendingSpawns(head); svc.getWorkerCapacity(head); };
    eventReads = 0; readAll();
    check(`(D) with no spawn in flight the head's reads do ZERO event reads on a ${CHAIN}-generation chain (got ${eventReads})`, eventReads === 0);
    // Card 683d7f60: the head's immediate predecessor is LIVE in an ordinary settle window: ONE read, one hop, no walk.
    db.setProcessState(ids[CHAIN - 2], "live");
    eventReads = 0; svc.getWorkerCapacity(head);
    check(`(D) the head with a LIVE immediate predecessor costs exactly 1 event read, not a walk of the chain (got ${eventReads})`, eventReads === 1);
    db.setProcessState(ids[CHAIN - 2], "exited");
    for (const k of [1, 7]) {
      const holder = ids[CHAIN - 1 - k]; // a claim held k generations behind the head
      svc.inFlightSpawnCountByManager.set(holder, 1);
      eventReads = 0; const capD = svc.getWorkerCapacity(head);
      check(`(D) a claim ${k} generation(s) behind the head costs EXACTLY ${k} event read(s), one per hop walked (got ${eventReads})`, eventReads === k && capD.inFlight === 1);
      svc.inFlightSpawnCountByManager.delete(holder);
    }
    check(`(D) no full event parse (listEventsForSession) anywhere on the chain's capacity/pending/owner reads (got ${fullParses})`, fullParses === 0);
  } finally { Db.prototype.listEventsForSession = origListEvents; Db.prototype.latestOwnershipTransferEvent = origLatest; }

  // ===================== (H) SOURCE ORDER pins (leading-comment-stripped only) =====================
  // NOT comment-immune: a trailing `code; // ...` comment survives strip(), so a comment-only edit to
  // service.ts can flip these checks. This file is therefore listed in CHANGED_TS_TEXT_SCANNER_REPO_PATHS.
  // The ordering argument needs (1) no await between resolveSpawnOwner and the insert/live flip in spawnWorker, and
  // (2) recycleManager's successor link before attemptManagerOwnershipTransfer with no await between, in one block.
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const srcText = fs.readFileSync(new URL("../src/sessions/service.ts", import.meta.url), "utf8");
  const sliceBetween = (text, from, to) => { const a = text.indexOf(from); const b = a < 0 ? -1 : text.indexOf(to, a); return a < 0 || b < 0 ? null : text.slice(a, b); };
  const spawnSlice = sliceBetween(strip(srcText), "const ownerSessionId = this.resolveSpawnOwner(", 'this.db.setProcessState(worker.id, "live")');
  check("(H) spawnWorker: resolveSpawnOwner ... insertSession ... live flip is found and contains insertSession", !!spawnSlice && spawnSlice.includes("this.db.insertSession(worker)"));
  check("(H) spawnWorker: NO await between resolveSpawnOwner and the live flip", !!spawnSlice && !/\bawait\b/.test(spawnSlice));
  const recycleSlice = sliceBetween(strip(srcText), "this.db.insertRecycleSuccessor(fresh, oldManagerId)", "this.attemptManagerOwnershipTransfer(oldManagerId, fresh.id)");
  check("(H) recycleManager: successor link precedes attemptManagerOwnershipTransfer", !!recycleSlice);
  check("(H) recycleManager: NO await between the successor link and the ownership transfer", !!recycleSlice && !/\bawait\b/.test(recycleSlice));
  check("(H) negative control: the same scan DOES see an await in a known-async stretch", /\bawait\b/.test(sliceBetween(strip(srcText), "async recycleManager(", "const old = this.db.getSession(oldManagerId)") ?? ""));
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
  ? "\n✅ ALL PASS — a worker_spawn that settles after a recycle's ownership transfer is parented to the successor (listed, counted, admitted against), a halted recycle keeps it on the predecessor, claim counters end at 0 on both ids, and a cache-hit reports a live capacity."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

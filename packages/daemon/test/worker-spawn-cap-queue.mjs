import { commitAll } from "./_git-commit.mjs";
import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// worker_spawn CAP-QUEUED VISIBILITY MARKER test.
// DETERMINISTIC + CLAUDE-FREE + NETWORK-FREE, hermetic: a REAL Db + SessionService driven through the
// REAL manager MCP tools (worker_spawn/worker_list) over an InMemoryTransport pair (mirrors
// worker-list-pending-ops.mjs, but with the REAL SessionService — not a stub — so listCapQueuedSpawns
// is exercised for real), a FAKE pty (createPty() seam), a real temp git repo behind createWorktree.
//
// THE GAP THIS CLOSES: a worker_spawn rejected by the concurrency cap used to return a bare
// {"error":"concurrency cap reached (N)"} and record NOTHING durable — the manager had to remember to
// re-spawn later, and evidence showed a card sat un-dispatched ~150 turns because it forgot. FIX: the
// rejected intent is now recorded (CapQueueRegistry) and surfaced in worker_list as a distinct
// placeholder row, mirroring the EXISTING pendingSpawn placeholder — so the intent is never silently
// lost. This is a VISIBILITY MARKER ONLY: nothing auto-dispatches it, the manager still re-drives it
// itself by re-calling worker_spawn.
//
// Proves (Section A — integration via the real MCP tools):
//   (1) a cap-rejected TASKED worker_spawn's result carries `capQueued:{opId,taskId,queuedAt}`
//       ADDITIVELY alongside the EXISTING bare error message (byte-identical `.error` string).
//   (2) worker_list surfaces that rejected intent as a DISTINCT placeholder row: workerSessionId:null,
//       processState:"cap-queued", capQueued:{...} — and it is NEVER counted by a "live workers" /
//       "awaiting review" / "pendingSpawn" consumer (each of those filters excludes it).
//   (3) once the cap slot frees, a successful RE-spawn for the SAME taskId clears the marker — the
//       placeholder is gone from worker_list, and the newly-spawned real worker row carries NO
//       `capQueued` field (additive-only: a real worker row's shape is untouched).
//   (4) a cap-rejected TASKLESS worker_spawn also records + surfaces a marker (taskId:null), and it is
//       cleared in bulk once a taskless spawn for the SAME agentId later succeeds.
//   (5) UNDER the cap, spawn + worker_list are BYTE-IDENTICAL to today: a live worker row never grows a
//       `capQueued` field, and worker_list has no cap-queued placeholder at all.
//
// Proves (Section B — unit test of CapQueueRegistry in isolation, injectable clock):
//   (6) an entry is reaped once CAP_QUEUE_TTL_MS elapses (fast-forwarded via a fake clock — no real wait).
//   (7) the map is BOUNDED at CAP_QUEUE_MAX: recording one more evicts the OLDEST entry, never grows past it.
//  (14) takeOldest() pops FIFO and carries the FULL kickoffPrompt (not just the display-only kickoffLabel).
//  (15) requeueFront() restores a popped entry to the FRONT of the queue (ahead of a newer entry).
//  (16) cancel() is ownership-scoped (a different manager's opId is refused) and a repeat cancel is a safe no-op.
//
// Proves (Section C — card 81b7e346, the REAL queue: auto-fire on slot-free + cancellation):
//   (8) once a concurrency slot frees, the OLDEST queued entry auto-fires with NO second worker_spawn
//       call — AND with the FULL original kickoff prompt (never the 120-char-truncated display label).
//   (9) FIFO: two entries queued behind one full slot; freeing it fires the OLDER one, the younger stays queued.
//  (10) two concurrent maybeDrainCapQueue calls for the same manager never double-dispatch one queued entry.
//  (11) an auto-fire that itself fails (its task went HELD) is dropped (with the manager actually notified —
//       [loom:cap-queue-autofire-failed] naming the opId/task/agent), NOT retried forever, and the drain
//       continues on to fire the NEXT queued entry in the same pass.
//  (12) worker_stop({opId}) withdraws a queued entry before it fires; re-cancelling it is a safe no-op
//       ({cancelled:false}), and freeing the slot afterward never resurrects it.
//  (13) a manager-paused cap-queue is left completely untouched by a drain (neither dropped nor fired) —
//       the killAllWorkers hazard found while tracing this — and resumes firing once unpaused.
//  (17) a cap-race on the drain (spawnWorker cap-rejects a re-call FROM the drain) preserves the popped
//       entry's ORIGINAL opId and FIFO front position via requeueFront — NOT a fresh record() at the back,
//       which would silently invalidate a worker_stop({opId}) a caller already holds for it.
//
// Proves (Section D — Code Review follow-up: recycleWorker's drain-suppression guard, own project/manager):
//  (18) a queued entry stays queued THROUGH a recycle's predecessor-exit-to-successor-insert window even
//       when an UNRELATED sibling worker frees a slot mid-recycle (suppression is manager-wide) — no overshoot.
//  (19) it fires from the finally's fire-and-forget catch-up drain once the swap settles, claiming the
//       leftover headroom the unrelated worker's exit left behind; no overshoot the other way either.
//  (20)-(22) suppression is one hold PER SWAP, not a boolean: two overlapping recycles each hold it, ONE
//       release leaves the drain held, and only the SECOND lets it proceed.
//  (23)/(24) worker_stop's neither-arg and both-arg (workerSessionId + opId) validation branches.
//
// Proves (card 5ab3c664 Part 2 — a queued entry that ages past CAP_QUEUE_TTL_MS BEFORE a slot ever frees
// for it used to vanish with NO signal at all; [loom:cap-queue-autofire-failed] only ever covers a POPPED
// entry that then fails inside spawnWorker, a different case):
//  (25) an entry whose TTL has already lapsed by the time a slot frees for it never becomes a live worker,
//       is gone from worker_list (not left cap-queued), and the manager gets a ONE-SHOT
//       [loom:cap-queue-ttl-reaped] notice naming the opId/task/agent/queuedAt — reporting OBSERVED facts
//       only (no "because"/"due to" causal wording about why the slot didn't free in time).
//  (26) both-directions control: a normally-queued entry (no TTL lapse) still auto-fires into a real
//       worker exactly as before, AND emits NO [loom:cap-queue-ttl-reaped] notice.
//
// Proves (Section E — card daf7dfa1: a REVIEW spawn's target survives the cap-queue round trip):
// THE GAP THIS CLOSES: worker_spawn's own tool description promises "A bad/unresolvable reviewOf* id is
// a hard {error} — it never silently falls back to a HEAD-forked spawn." Before this fix, CapQueueEntry
// never carried `reviewOfWorkerSessionId`/`reviewOfTaskId`, so maybeDrainCapQueue's auto-fire replay
// dropped them silently — a queued Code Review spawn auto-fired as an ordinary fresh-HEAD worker with NO
// `reviewOf`, exactly the silent fallback the tool description says never happens. A manager scanning for
// "the reviewer of X" would see nothing recognizable — this is what card daf7dfa1 actually observed.
//  (30) a cap-rejected REVIEW spawn's `capQueued` carries `reviewOfWorkerSessionId`, and worker_list's
//       placeholder row surfaces it too (visible BEFORE it ever fires, not just after).
//  (31) once the slot frees and the entry auto-fires, the live worker's result carries `reviewOf` matching
//       the reviewed branch/headSha — NOT a plain HEAD-forked spawn. THIS is the assertion that must go
//       RED on unfixed code (CapQueueEntry drops the review target on replay).
//  (32) if the reviewed session has since vanished (deleted) by the time the entry fires, the auto-fire
//       correctly FAILS (re-validated exactly like a manual worker_spawn would) and the manager IS
//       notified via [loom:cap-queue-autofire-failed] — parity with worker_message's deliveryState:
//       "dropped", never a silent wrong-target success.
//
// Run: 1) build (turbo builds shared first), 2) node test/worker-spawn-cap-queue.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
// Bounded poll for a DETACHED fire-and-forget async op (e.g. recycleWorker's own `void
// this.maybeDrainCapQueue(...)` catch-up call in its finally, which — correctly, per its own doc —
// completes AFTER recycleWorker's returned promise itself resolves). No real op in this suite takes
// anywhere near this long; the bound is a safety net against a genuine hang, not a tuned timing budget.
// EXCEPTION: a poll waiting on a REAL worktree spawn reaching processState:"live" (e.g. :468) shares the
// flake surface measured in rate-limit-clear-cap-queue-drain.mjs (card f11f3aae, 2026-07-25 — cap=2
// merge-gate contention exceeded 1000ms) and passes its own widened { tries, delayMs } override there.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Card 43f5b242: kept local rather than consolidated onto the shared `_wait.mjs` `waitUntil` — a
// genuinely different CONTRACT (same shape as rate-limit-clear-cap-queue-drain.mjs), not a divergent
// spelling of the same one: retry-COUNT based (tries/delayMs, not a timeout budget), returns false on
// exhaustion, never throws.
const waitUntil = async (fn, { tries = 50, delayMs = 20 } = {}) => {
  for (let i = 0; i < tries; i++) { if (await fn()) return true; await sleep(delayMs); }
  return false;
};

// --- Hermetic LOOM_HOME + a sandboxed HOME (set BEFORE importing dist — paths.ts reads LOOM_HOME at import). ---
const tmpHome = path.join(os.tmpdir(), `loom-wscq-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE
process.env.HOME = sandboxHome;        // POSIX: os.homedir() reads HOME

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { CapQueueRegistry, CAP_QUEUE_TTL_MS, CAP_QUEUE_MAX } = await import("../dist/orchestration/cap-queue.js");

const GIT_ID = "-c user.email=wscq@loom -c user.name=wscq";
function initRepo(repo) {
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# wscq\n");
  execSync(`git init -q && git config user.email wscq@loom && git config user.name wscq`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);
}

const now = new Date().toISOString();
const db = new Db();

// LOCAL OVERRIDE (not _seam-host-fixture.mjs's shared SeamHost, card ec7983c6): kill() fires onExit
// asynchronously (setTimeout(0), see below), which the shared fixture's synchronous kill() doesn't do.
class SeamHost extends PtyHost {
  sweepOrphanedDescendants(_rootPid) {}
  reapExitedDescendants(_rootPid) {} async probeRootSurvival(_rootPid, _sessionId) { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow(_pid) { return null; }
  // Deterministic seam for section D's mid-recycle window. A recycle's predecessor-death verify is the last
  // await between the predecessor's hard stop (inside the drain-suppressed window) and the successor insert.
  // `verifyEntered` is called when a recycle reaches it, and while `verifyHold` is a pending promise it parks
  // there — so the test, not wall-clock timing or microtask order, decides when the suppressed window is open
  // and for how long.
  verifyHold = null;
  verifyEntered = null;
  async verifyRootDeadOrForceKill(...args) {
    if (this.verifyEntered) this.verifyEntered();
    if (this.verifyHold) await this.verifyHold;
    return super.verifyRootDeadOrForceKill(...args);
  }
  spawnedPrompts = new Map(); // sessionId -> the FULL startupPrompt handed to spawn() — for the full-kickoff assertion (8)
  enqueueLog = []; // {sessionId, text} for every enqueueStdin call — for the autofire-failure notification assertion
  createPty() {
    let exitCb = null;
    return {
      pid: 4242, write() {}, onData() { return { dispose() {} }; },
      onExit(cb) { exitCb = cb; return { dispose() {} }; },
      // A REAL node-pty fires onExit ASYNCHRONOUSLY — mirror that (not a synchronous call) so
      // recycleWorker's own `isAlive` poll observes a genuine async transition, exactly as it must
      // against the real daemon, instead of a same-tick sync flip that model bugs wouldn't reproduce.
      kill() { if (exitCb) setTimeout(() => exitCb({ exitCode: 0 }), 0); },
      resize() {},
    };
  }
  spawn(opts) { this.spawnedPrompts.set(opts.sessionId, opts.startupPrompt); return super.spawn(opts); }
  enqueueStdin(sessionId, text, ...rest) { this.enqueueLog.push({ sessionId, text }); return super.enqueueStdin(sessionId, text, ...rest); }
}
// lastDrainPromise: the fake pty (above) never actually fires its registered onExit callback on kill(), so
// this harness — like index.ts — treats `onExit` as the terminal-exit signal a test can simulate directly.
// Mirrors index.ts's real onExit hook (card 81b7e346): after retiring the row, auto-drain that worker's
// manager's cap-queue. Captured (not `void`-discarded, unlike production) so a test can `await` the SAME
// drain the exit just kicked off, deterministically, instead of racing a fire-and-forget promise.
let lastDrainPromise = Promise.resolve();
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) {
    db.setProcessState(id, "exited");
    db.setBusy(id, false);
    const exited = db.getSession(id);
    lastDrainPromise = (exited && exited.role === "worker" && exited.parentSessionId)
      ? svc.maybeDrainCapQueue(exited.parentSessionId)
      : Promise.resolve();
  },
};
const host = new SeamHost(events);
const control = new OrchestrationControl(); // retained so Section C can pause/resume a manager directly
const svc = new SessionService(db, host, control);

const router = new OrchestrationMcpRouter(db, svc);
const server = router.buildServer("mgr1", "manager");
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await server.connect(serverT);
const client = new Client({ name: "worker-spawn-cap-queue-test", version: "0" });
await client.connect(clientT);
const parse = (res) => JSON.parse(res.content[0].text);
const call = async (nameArgs, args) => parse(await client.callTool({ name: nameArgs, arguments: args ?? {} }));

// --- project: cap=1, so the SECOND concurrent spawn always hits the cap ---
const repo = path.join(os.tmpdir(), `loom-wscq-repo-${Date.now()}-${process.pid}`);
initRepo(repo);
db.insertProject({ id: "pQ", name: "Q", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 1 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pQ", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pQ", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
db.insertSession({ id: "mgr1", projectId: "pQ", agentId: "agentMgr", engineSessionId: null, title: null,
  cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
const taskA = randomUUID();
const taskB = randomUUID();
db.insertTask({ id: taskA, projectId: "pQ", title: "task A", body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now });
db.insertTask({ id: taskB, projectId: "pQ", title: "task B", body: "", columnKey: "backlog", position: 2, priority: "p2", createdAt: now, updatedAt: now });

const worktrees = [];
try {
  // ===================== (1)/(2) a cap-rejected TASKED spawn records + surfaces a marker =====================
  const spawnA = await call("worker_spawn", { taskId: taskA, agentId: "agentDev", kickoffPrompt: "GO A" });
  check("(setup) taskA fills the cap (cap=1)", !!spawnA.workerSessionId);
  worktrees.push(spawnA.worktreePath);

  const rejB = await call("worker_spawn", { taskId: taskB, agentId: "agentDev", kickoffPrompt: "GO B" });
  check("(1) cap-rejected spawn keeps the EXACT pre-existing error string", rejB.error === "concurrency cap reached (1)");
  check("(1) cap-rejected spawn ADDITIVELY carries capQueued{opId,taskId,queuedAt}",
    !!rejB.capQueued && typeof rejB.capQueued.opId === "string" && rejB.capQueued.taskId === taskB && typeof rejB.capQueued.queuedAt === "string");

  let list = await call("worker_list");
  const placeholder = list.find((w) => w.processState === "cap-queued");
  check("(2) worker_list surfaces the cap-queued intent as a DISTINCT placeholder row", !!placeholder);
  check("(2) placeholder: workerSessionId:null, taskId===taskB, capQueued.opId matches the spawn result",
    placeholder && placeholder.workerSessionId === null && placeholder.taskId === taskB && placeholder.capQueued.opId === rejB.capQueued.opId);
  check("(2) placeholder: reportedState:null + awaitingReview:false (an 'awaiting review' consumer must skip it)",
    placeholder && placeholder.reportedState === null && placeholder.awaitingReview === false);
  check("(2) a 'live workers' consumer (processState==='live') excludes the placeholder",
    !list.filter((w) => w.processState === "live").some((w) => w.workerSessionId === null));
  check("(2) an 'awaiting review' consumer excludes the placeholder", !list.filter((w) => w.awaitingReview).some((w) => w.workerSessionId === null));
  check("(2) the placeholder is NOT a pendingSpawn row (distinct kind — no pendingSpawn field)", placeholder && placeholder.pendingSpawn === undefined);
  const liveA = list.find((w) => w.workerSessionId === spawnA.workerSessionId);
  check("(2) the REAL live worker row never grows a capQueued field (additive-only)", liveA && !("capQueued" in liveA));

  // ===================== (3) once the slot frees, a re-spawn for the SAME taskId clears the marker =====================
  db.setProcessState(spawnA.workerSessionId, "exited"); // deterministically free the slot (fake pty never really exits)
  const spawnB = await call("worker_spawn", { taskId: taskB, agentId: "agentDev", kickoffPrompt: "GO B AGAIN" });
  check("(3) the re-spawn for taskB now succeeds (cap slot freed)", !!spawnB.workerSessionId && spawnB.workerSessionId !== spawnA.workerSessionId);
  worktrees.push(spawnB.worktreePath);
  list = await call("worker_list");
  check("(3) the cap-queued placeholder for taskB is GONE from worker_list (cleared on successful re-spawn)",
    !list.some((w) => w.processState === "cap-queued"));
  const liveB = list.find((w) => w.workerSessionId === spawnB.workerSessionId);
  check("(3) the newly-spawned real worker row carries no capQueued field either", liveB && !("capQueued" in liveB));

  // ===================== (4) a cap-rejected TASKLESS spawn also records/surfaces + bulk-clears =====================
  db.setProcessState(spawnB.workerSessionId, "exited"); // free the slot taskB's re-spawn was holding
  const spike = await call("worker_spawn", { agentId: "agentDev", kickoffPrompt: "a taskless spike, no card" });
  check("(4 setup) the taskless spike fills the cap (cap=1)", !!spike.workerSessionId);
  worktrees.push(spike.worktreePath);

  const rejSpike2 = await call("worker_spawn", { agentId: "agentDev", kickoffPrompt: "a SECOND taskless spike, rejected" });
  check("(4) a cap-rejected TASKLESS spawn also carries capQueued with taskId:null",
    rejSpike2.error === "concurrency cap reached (1)" && !!rejSpike2.capQueued && rejSpike2.capQueued.taskId === null);
  list = await call("worker_list");
  check("(4) worker_list surfaces the taskless cap-queued placeholder (taskId:null)",
    list.some((w) => w.processState === "cap-queued" && w.taskId === null));

  db.setProcessState(spike.workerSessionId, "exited"); // free the slot again
  const spike2 = await call("worker_spawn", { agentId: "agentDev", kickoffPrompt: "the taskless retry, now succeeds" });
  check("(4) the taskless retry for the SAME agentId now succeeds", !!spike2.workerSessionId);
  worktrees.push(spike2.worktreePath);
  list = await call("worker_list");
  check("(4) the taskless cap-queued placeholder is cleared (bulk-cleared on a successful taskless spawn by the same agentId)",
    !list.some((w) => w.processState === "cap-queued"));

  // ===================== (5) UNDER the cap: spawn + worker_list are byte-identical to today =====================
  db.setProcessState(spike2.workerSessionId, "exited"); // free the slot so this project sits at 0/1
  const under = await call("worker_spawn", { taskId: taskA, agentId: "agentDev", kickoffPrompt: "GO A again, well under cap" });
  check("(5) a normal under-cap spawn succeeds with the EXACT pre-existing shape (no capQueued key at all)",
    !!under.workerSessionId && !("capQueued" in under));
  worktrees.push(under.worktreePath);
  list = await call("worker_list");
  check("(5) worker_list under the cap has NO cap-queued placeholder row", !list.some((w) => w.processState === "cap-queued"));
  const underRow = list.find((w) => w.workerSessionId === under.workerSessionId);
  check("(5) the live worker row itself carries no capQueued field", underRow && !("capQueued" in underRow));
} finally {
  // NOTE: db/svc/host are SHARED with Section C below (the auto-drain needs the real SessionService this
  // test built) — db.close() + tmpHome cleanup are deferred to the very end of the script, after Section C.
  try {
    const { removeWorktree } = await import("../dist/git/worktrees.js");
    for (const wt of [...new Set(worktrees.filter(Boolean))]) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } }
  } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

// ===================== Section C (card 81b7e346): the REAL queue — auto-fire + cancellation =====================
// Own project/manager/repo — isolated from Section A's "pQ"/"mgr1" so the two sections can't interfere.
{
  const repoC = path.join(os.tmpdir(), `loom-wscq-repoC-${Date.now()}-${process.pid}`);
  initRepo(repoC);
  const worktreesC = [];
  try {
    db.insertProject({ id: "pC", name: "C", repoPath: repoC, vaultPath: repoC, config: { orchestration: { maxConcurrentWorkers: 1 } }, createdAt: now, archivedAt: null });
    db.insertAgent({ id: "agentMgrC", projectId: "pC", name: "MgrC", startupPrompt: "MGR", position: 0, profileId: null });
    db.insertAgent({ id: "agentDevC", projectId: "pC", name: "DevC", startupPrompt: "DEV", position: 1, profileId: null });
    db.insertSession({ id: "mgr2", projectId: "pC", agentId: "agentMgrC", engineSessionId: null, title: null,
      cwd: repoC, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    const mkTask = (n) => {
      const id = randomUUID();
      db.insertTask({ id, projectId: "pC", title: `task C${n}`, body: "", columnKey: "backlog", position: n, priority: "p2", createdAt: now, updatedAt: now });
      return id;
    };
    const taskC = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((n) => [n, mkTask(n)]));

    const router2 = new OrchestrationMcpRouter(db, svc);
    const server2 = router2.buildServer("mgr2", "manager");
    const [clientT2, serverT2] = InMemoryTransport.createLinkedPair();
    await server2.connect(serverT2);
    const client2 = new Client({ name: "worker-spawn-cap-queue-test-C", version: "0" });
    await client2.connect(clientT2);
    const callC = async (nameArgs, args) => parse(await client2.callTool({ name: nameArgs, arguments: args ?? {} }));
    const retireAndDrain = async (workerSessionId) => { events.onExit(workerSessionId, 0, { intended: true }); await lastDrainPromise; };

    // ===================== (8) auto-fire on slot-free, WITH the FULL kickoff prompt (not the truncated label) =====================
    const spawnC1 = await callC("worker_spawn", { taskId: taskC[1], agentId: "agentDevC", kickoffPrompt: "GO C1" });
    check("(8 setup) taskC1 fills the cap (cap=1)", !!spawnC1.workerSessionId);
    worktreesC.push(spawnC1.worktreePath);

    const longKickoff = "This kickoff prompt is deliberately long — well over the 120-character KICKOFF_LABEL_MAX truncation used for the worker_list display-only label, so it MUST NOT be what an auto-fired worker actually receives.";
    check("(8 setup) the long kickoff really is over KICKOFF_LABEL_MAX (120)", longKickoff.length > 120);
    const rejC2 = await callC("worker_spawn", { taskId: taskC[2], agentId: "agentDevC", kickoffPrompt: longKickoff });
    check("(8 setup) taskC2 is cap-queued", !!rejC2.capQueued && rejC2.capQueued.taskId === taskC[2]);

    await retireAndDrain(spawnC1.workerSessionId);
    let listC = await callC("worker_list");
    check("(8) the cap-queued placeholder for C2 is GONE — it auto-fired with NO second worker_spawn call",
      !listC.some((w) => w.processState === "cap-queued" && w.taskId === taskC[2]));
    const liveC2 = listC.find((w) => w.taskId === taskC[2] && w.processState === "live");
    check("(8) a REAL live worker now exists for taskC2", !!liveC2);
    if (liveC2) worktreesC.push(db.getSession(liveC2.workerSessionId)?.worktreePath);
    const promptC2 = liveC2 && host.spawnedPrompts.get(liveC2.workerSessionId);
    check("(8) the auto-fired worker's startup prompt carries the FULL original kickoff, not the truncated label",
      !!promptC2 && promptC2.includes(longKickoff));

    // ===================== (9) FIFO: two entries queued behind one full slot — the OLDER fires first =====================
    const rejC3 = await callC("worker_spawn", { taskId: taskC[3], agentId: "agentDevC", kickoffPrompt: "GO C3" });
    check("(9 setup) taskC3 is cap-queued (queued FIRST)", !!rejC3.capQueued);
    const rejC4 = await callC("worker_spawn", { taskId: taskC[4], agentId: "agentDevC", kickoffPrompt: "GO C4" });
    check("(9 setup) taskC4 is cap-queued (queued SECOND, behind C3)", !!rejC4.capQueued);

    await retireAndDrain(liveC2.workerSessionId);
    listC = await callC("worker_list");
    const liveC3 = listC.find((w) => w.taskId === taskC[3] && w.processState === "live");
    check("(9) the OLDER queued entry (C3) fires first", !!liveC3);
    if (liveC3) worktreesC.push(db.getSession(liveC3.workerSessionId)?.worktreePath);
    check("(9) the YOUNGER queued entry (C4) is still queued, NOT fired early",
      listC.some((w) => w.processState === "cap-queued" && w.taskId === taskC[4]));

    // ===================== (10) two CONCURRENT drain calls never double-dispatch the same queued entry =====================
    db.setProcessState(liveC3.workerSessionId, "exited"); // free the slot WITHOUT going through the onExit-driven drain
    db.setBusy(liveC3.workerSessionId, false);
    await Promise.all([svc.maybeDrainCapQueue("mgr2"), svc.maybeDrainCapQueue("mgr2")]);
    listC = await callC("worker_list");
    const liveC4Rows = listC.filter((w) => w.taskId === taskC[4] && w.processState === "live");
    check("(10) exactly ONE worker was spawned for C4, not two, despite two concurrent drain calls", liveC4Rows.length === 1);
    check("(10) no cap-queued placeholder remains", !listC.some((w) => w.processState === "cap-queued"));
    if (liveC4Rows[0]) worktreesC.push(db.getSession(liveC4Rows[0].workerSessionId)?.worktreePath);

    // ===================== (17) a cap-race on the drain preserves the entry's opId + FIFO position =====================
    // taskC4 is still live (cap=1, full). Queue TWO more entries behind it, then call the drain WITHOUT
    // freeing anything — spawnWorker's own cap-admit will (correctly) reject, forcing the EXACT
    // CapQueueRejectedError branch a real slot-stealing race would hit, deterministically.
    const rejC6 = await callC("worker_spawn", { taskId: taskC[6], agentId: "agentDevC", kickoffPrompt: "GO C6, will race the cap" });
    check("(17 setup) taskC6 is cap-queued (queued FIRST)", !!rejC6.capQueued);
    const rejC11 = await callC("worker_spawn", { taskId: taskC[11], agentId: "agentDevC", kickoffPrompt: "GO C11, queued behind C6" });
    check("(17 setup) taskC11 is cap-queued (queued SECOND, behind C6)", !!rejC11.capQueued);

    await svc.maybeDrainCapQueue("mgr2"); // nothing actually freed — this MUST cap-race
    listC = await callC("worker_list");
    check("(17) C6 is STILL cap-queued after the race (not dropped, not fired)",
      listC.some((w) => w.processState === "cap-queued" && w.taskId === taskC[6]));
    const c6After = listC.find((w) => w.taskId === taskC[6]);
    check("(17) C6 kept its ORIGINAL opId — a fresh record() would have minted a new one", c6After && c6After.capQueued.opId === rejC6.capQueued.opId);
    check("(17) C11 (the younger entry) is untouched", listC.some((w) => w.processState === "cap-queued" && w.taskId === taskC[11]));

    // Now free the slot for real: C6 must still be the OLDEST — i.e. it fires BEFORE C11 — proving the
    // requeueFront kept it at the FRONT rather than letting it get demoted to the back of the queue.
    await retireAndDrain(liveC4Rows[0].workerSessionId);
    listC = await callC("worker_list");
    const liveC6 = listC.find((w) => w.taskId === taskC[6] && w.processState === "live");
    check("(17) once a slot genuinely frees, C6 (not C11) fires — FIFO position was preserved through the race", !!liveC6);
    check("(17) C11 is still queued behind it", listC.some((w) => w.processState === "cap-queued" && w.taskId === taskC[11]));
    if (liveC6) worktreesC.push(db.getSession(liveC6.workerSessionId)?.worktreePath);

    // Cancel C11 now (it's no longer needed for a later test) so it doesn't linger into (11)'s failure test.
    const cancelC11 = await callC("worker_stop", { opId: rejC11.capQueued.opId });
    check("(17 cleanup) C11 cancelled so it doesn't interfere with test (11) below", cancelC11.cancelled === true);

    // ===================== (11) a failed auto-spawn is dropped, not retried forever, and the drain continues =====================
    const rejC5 = await callC("worker_spawn", { taskId: taskC[5], agentId: "agentDevC", kickoffPrompt: "GO C5, will be HELD before it can fire" });
    check("(11 setup) taskC5 is cap-queued", !!rejC5.capQueued);
    const rejC7 = await callC("worker_spawn", { taskId: taskC[7], agentId: "agentDevC", kickoffPrompt: "GO C7, should still fire despite C5 failing" });
    check("(11 setup) taskC7 is cap-queued behind C5", !!rejC7.capQueued);
    db.updateTask(taskC[5], { held: true }); // make C5's eventual auto-fire attempt fail for real (spawnWorker refuses a HELD task)

    host.enqueueLog.length = 0; // clean slate so the notification assertion below can't accidentally match an earlier call
    await retireAndDrain(liveC6.workerSessionId); // C6 (not C4) is the CURRENTLY live worker after test (17)
    listC = await callC("worker_list");
    check("(11) the failed entry (C5, held) never became a live worker", !listC.some((w) => w.taskId === taskC[5] && w.processState === "live"));
    check("(11) the failed entry is DROPPED, not left cap-queued forever", !listC.some((w) => w.taskId === taskC[5] && w.processState === "cap-queued"));
    const liveC7 = listC.find((w) => w.taskId === taskC[7] && w.processState === "live");
    check("(11) the drain did NOT wedge — it continued past the failure and fired the NEXT queued entry (C7)", !!liveC7);
    if (liveC7) worktreesC.push(db.getSession(liveC7.workerSessionId)?.worktreePath);
    check("(11) the manager was actually notified — [loom:cap-queue-autofire-failed] naming the opId/task/agent",
      host.enqueueLog.some((e) => e.sessionId === "mgr2" && e.text.includes("[loom:cap-queue-autofire-failed]")
        && e.text.includes(rejC5.capQueued.opId) && e.text.includes(taskC[5]) && e.text.includes("agentDevC")));

    // ===================== (12) cancellation withdraws a queued entry before it fires =====================
    const rejC8 = await callC("worker_spawn", { taskId: taskC[8], agentId: "agentDevC", kickoffPrompt: "GO C8, will be cancelled" });
    check("(12 setup) taskC8 is cap-queued", !!rejC8.capQueued);
    const cancelResult = await callC("worker_stop", { opId: rejC8.capQueued.opId });
    check("(12) worker_stop({opId}) cancels the queued entry", cancelResult.cancelled === true);
    listC = await callC("worker_list");
    check("(12) the cancelled entry is gone from worker_list", !listC.some((w) => w.taskId === taskC[8]));
    const recancelResult = await callC("worker_stop", { opId: rejC8.capQueued.opId });
    check("(12) re-cancelling an already-gone entry is a safe no-op ({cancelled:false}), not an error",
      recancelResult.cancelled === false && recancelResult.error === undefined);

    await retireAndDrain(liveC7.workerSessionId);
    listC = await callC("worker_list");
    check("(12) freeing the slot afterward never resurrects the cancelled entry", !listC.some((w) => w.taskId === taskC[8]));

    // ===================== card 7878e45a: worker_stop({opId}) resolves a real id-PREFIX end-to-end, =====================
    // ===================== through the ACTUAL manager-facing MCP tool — the exact scenario the card reported =====================
    // (a manager passes the short id Loom shows everywhere else and used to get a false {cancelled:false}).
    // Taskless spawns throughout, so this block never touches the taskC[1..14] map the surrounding tests use.
    const fillerX = await callC("worker_spawn", { agentId: "agentDevC", kickoffPrompt: "GO fillerX — fills the cap for the id-prefix tests below" });
    check("(prefix setup) fillerX fills the cap (cap=1)", !!fillerX.workerSessionId);
    worktreesC.push(fillerX.worktreePath);

    const rejPrefix = await callC("worker_spawn", { agentId: "agentDevC", kickoffPrompt: "GO taskless — will be cancelled by an 8-char PREFIX" });
    check("(prefix setup) a taskless spawn is cap-queued", !!rejPrefix.capQueued);
    const prefixOpId = rejPrefix.capQueued.opId.slice(0, 8);
    const prefixCancelResult = await callC("worker_stop", { opId: prefixOpId });
    check("(33-mcp) worker_stop({opId: <8-char prefix>}) cancels the queued intent — the exact card 7878e45a bug",
      prefixCancelResult.cancelled === true);
    listC = await callC("worker_list");
    check("(33-mcp) the prefix-cancelled entry is gone from worker_list",
      !listC.some((w) => w.processState === "cap-queued" && w.capQueued?.opId === rejPrefix.capQueued.opId));

    // (34-mcp) an ambiguous prefix, at the SAME real MCP surface — errors naming both candidates, never a
    // silent pick and never a false "already gone". White-box (same `svc.capQueue` access this file
    // already uses for the TTL test below): force two queued entries to share an 8-char prefix, since
    // record() mints a real randomUUID() and two of those colliding is not otherwise constructible.
    const rejAmbA = await callC("worker_spawn", { agentId: "agentDevC", kickoffPrompt: "GO taskless AMB A" });
    const rejAmbB = await callC("worker_spawn", { agentId: "agentDevC", kickoffPrompt: "GO taskless AMB B" });
    check("(34-mcp setup) both AMB entries are cap-queued", !!rejAmbA.capQueued && !!rejAmbB.capQueued);
    const AMB_A = "feedface-0000-4000-8000-00000000000a", AMB_B = "feedface-0000-4000-8000-00000000000b";
    let mutatedA = false, mutatedB = false;
    for (const [, e] of svc.capQueue.entries) {
      if (e.opId === rejAmbA.capQueued.opId) { e.opId = AMB_A; mutatedA = true; }
      else if (e.opId === rejAmbB.capQueued.opId) { e.opId = AMB_B; mutatedB = true; }
    }
    check("(34-mcp setup) both queued entries were found + mutated to share prefix 'feedface'", mutatedA && mutatedB);

    const ambResult = await callC("worker_stop", { opId: "feedface" });
    check("(34-mcp) an ambiguous 8-char prefix errors naming BOTH candidate ids, never a silent pick",
      typeof ambResult.error === "string" && ambResult.error.includes("ambiguous") && ambResult.error.includes(AMB_A) && ambResult.error.includes(AMB_B));
    listC = await callC("worker_list");
    check("(34-mcp) the ambiguous cancel touched NEITHER candidate — both still cap-queued",
      listC.filter((w) => w.processState === "cap-queued").length === 2);

    // Clean up (by FULL crafted id, proving full-id resolution still works even while its own prefix is
    // ambiguous among siblings — mirrors Section B's (35)) so nothing lingers into (13) below.
    const cleanA = await callC("worker_stop", { opId: AMB_A });
    const cleanB = await callC("worker_stop", { opId: AMB_B });
    check("(prefix cleanup) both crafted entries cancel cleanly by their FULL id", cleanA.cancelled === true && cleanB.cancelled === true);
    await retireAndDrain(fillerX.workerSessionId);
    listC = await callC("worker_list");
    check("(prefix cleanup) the cap-queue is empty and the cap is free again before (13)",
      !listC.some((w) => w.processState === "cap-queued") && !listC.some((w) => w.processState === "live"));

    // ===================== (13) a PAUSED manager's cap-queue is left untouched by a drain (not dropped, not fired) =====================
    const spawnC10 = await callC("worker_spawn", { taskId: taskC[10], agentId: "agentDevC", kickoffPrompt: "GO C10, refills the cap" });
    check("(13 setup) taskC10 fills the cap again", !!spawnC10.workerSessionId);
    worktreesC.push(spawnC10.worktreePath);
    const rejC9 = await callC("worker_spawn", { taskId: taskC[9], agentId: "agentDevC", kickoffPrompt: "GO C9, should survive a pause" });
    check("(13 setup) taskC9 is cap-queued", !!rejC9.capQueued);

    control.pause("mgr2");
    db.setProcessState(spawnC10.workerSessionId, "exited"); // free the slot WITHOUT the onExit-driven drain (paused, so drain manually below)
    db.setBusy(spawnC10.workerSessionId, false);
    await svc.maybeDrainCapQueue("mgr2");
    listC = await callC("worker_list");
    check("(13) a paused manager's queued entry is left QUEUED (neither dropped nor fired) by a drain",
      listC.some((w) => w.processState === "cap-queued" && w.taskId === taskC[9]));

    control.resume("mgr2");
    await svc.maybeDrainCapQueue("mgr2");
    listC = await callC("worker_list");
    const liveC9 = listC.find((w) => w.taskId === taskC[9] && w.processState === "live");
    check("(13) once unpaused, the SAME entry fires on the next drain", !!liveC9);
    if (liveC9) worktreesC.push(db.getSession(liveC9.workerSessionId)?.worktreePath);

    // ===================== (25) a TTL-lapsed entry silently ages out — the manager must be TOLD =====================
    const rejC12 = await callC("worker_spawn", { taskId: taskC[12], agentId: "agentDevC", kickoffPrompt: "GO C12, will TTL-reap before ever draining" });
    check("(25 setup) taskC12 is cap-queued (cap is full — C9 is live)", !!rejC12.capQueued);
    // White-box (TS `private` erased at runtime — same pattern as holdCapQueueDrain/inFlightSpawnTaskIds
    // elsewhere in this file): rewrite the raw registry entry's queuedAt to simulate CAP_QUEUE_TTL_MS having
    // already elapsed, instead of a real 30-minute wait.
    const rawC12 = svc.capQueue.entries.get(taskC[12]);
    check("(25 setup) white-box access reaches the raw registry entry", !!rawC12);
    const staleQueuedAt = new Date(Date.now() - CAP_QUEUE_TTL_MS - 1000).toISOString();
    rawC12.queuedAt = staleQueuedAt;

    host.enqueueLog.length = 0; // clean slate — only this drain's own notifications should show up below
    await retireAndDrain(liveC9.workerSessionId); // frees the ONLY slot (cap=1) — the drain runs and finds C12 already past TTL
    listC = await callC("worker_list");
    check("(25) the TTL-reaped entry (C12) never became a live worker", !listC.some((w) => w.taskId === taskC[12] && w.processState === "live"));
    check("(25) the TTL-reaped entry is gone from worker_list, not left cap-queued forever", !listC.some((w) => w.taskId === taskC[12] && w.processState === "cap-queued"));
    check("(25) the manager was notified via [loom:cap-queue-ttl-reaped], naming the opId/task/agent/queuedAt",
      host.enqueueLog.some((e) => e.sessionId === "mgr2" && e.text.includes("[loom:cap-queue-ttl-reaped]")
        && e.text.includes(rejC12.capQueued.opId) && e.text.includes(taskC[12]) && e.text.includes("agentDevC") && e.text.includes(staleQueuedAt)));
    check("(25) the notice reports OBSERVED facts only — no causal claim about why the slot didn't free in time",
      !host.enqueueLog.some((e) => e.sessionId === "mgr2" && e.text.includes("[loom:cap-queue-ttl-reaped]") && (/\bbecause\b/i.test(e.text) || /\bdue to\b/i.test(e.text))));

    // ===================== (26) both-directions control: a normal drain still fires, and emits NO ttl-reaped notice =====================
    const spawnC13 = await callC("worker_spawn", { taskId: taskC[13], agentId: "agentDevC", kickoffPrompt: "GO C13, refills the cap" });
    check("(26 setup) taskC13 fills the cap again (freed by the TTL-reap drain above)", !!spawnC13.workerSessionId);
    worktreesC.push(spawnC13.worktreePath);
    const rejC14 = await callC("worker_spawn", { taskId: taskC[14], agentId: "agentDevC", kickoffPrompt: "GO C14, queued normally, should auto-fire clean" });
    check("(26 setup) taskC14 is cap-queued", !!rejC14.capQueued);

    host.enqueueLog.length = 0;
    await retireAndDrain(spawnC13.workerSessionId);
    listC = await callC("worker_list");
    const liveC14 = listC.find((w) => w.taskId === taskC[14] && w.processState === "live");
    check("(26) a normally-queued entry (no TTL lapse) still auto-fires into a real worker", !!liveC14);
    if (liveC14) worktreesC.push(db.getSession(liveC14.workerSessionId)?.worktreePath);
    check("(26) a normal successful auto-fire emits NO [loom:cap-queue-ttl-reaped] notice",
      !host.enqueueLog.some((e) => e.sessionId === "mgr2" && e.text.includes("[loom:cap-queue-ttl-reaped]")));
  } finally {
    try {
      const { removeWorktree } = await import("../dist/git/worktrees.js");
      for (const wt of [...new Set(worktreesC.filter(Boolean))]) { try { await removeWorktree(repoC, wt); } catch { /* best-effort */ } }
    } catch { /* best-effort */ }
    try { fs.rmSync(repoC, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

// ===================== Section D (Code Review follow-up, card 81b7e346): recycleWorker's drain =====================
// ===================== suppression guard — the sole backstop against overshooting maxConcurrentWorkers =====================
// during a recycle's predecessor-exit-to-successor-insert window. Own project (cap=2 — a plain 1:1 recycle
// swap never creates room for anything else, so this needs a SECOND, independently-freed slot to prove the
// finally's catch-up drain claims real leftover headroom once the swap settles) + manager "mgr3".
{
  const repoD = path.join(os.tmpdir(), `loom-wscq-repoD-${Date.now()}-${process.pid}`);
  initRepo(repoD);
  const worktreesD = [];
  try {
    db.insertProject({ id: "pD", name: "D", repoPath: repoD, vaultPath: repoD, config: { orchestration: { maxConcurrentWorkers: 2 } }, createdAt: now, archivedAt: null });
    db.insertAgent({ id: "agentMgrD", projectId: "pD", name: "MgrD", startupPrompt: "MGR", position: 0, profileId: null });
    db.insertAgent({ id: "agentDevD", projectId: "pD", name: "DevD", startupPrompt: "DEV", position: 1, profileId: null });
    db.insertSession({ id: "mgr3", projectId: "pD", agentId: "agentMgrD", engineSessionId: null, title: null,
      cwd: repoD, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    const mkTaskD = (n) => {
      const id = randomUUID();
      db.insertTask({ id, projectId: "pD", title: `task D${n}`, body: "", columnKey: "backlog", position: n, priority: "p2", createdAt: now, updatedAt: now });
      return id;
    };
    const taskD = Object.fromEntries([1, 2, 3, 4].map((n) => [n, mkTaskD(n)]));

    const routerD = new OrchestrationMcpRouter(db, svc);
    const serverD = routerD.buildServer("mgr3", "manager");
    const [clientTD, serverTD] = InMemoryTransport.createLinkedPair();
    await serverD.connect(serverTD);
    const clientD = new Client({ name: "worker-spawn-cap-queue-test-D", version: "0" });
    await clientD.connect(clientTD);
    const callD = async (nameArgs, args) => parse(await clientD.callTool({ name: nameArgs, arguments: args ?? {} }));
    const retireAndDrainD = async (workerSessionId) => { events.onExit(workerSessionId, 0, { intended: true }); await lastDrainPromise; };

    // ===================== (18)/(19) suppressed DURING a recycle, fires from the finally catch-up drain AFTER =====================
    const spawnD1 = await callD("worker_spawn", { taskId: taskD[1], agentId: "agentDevD", kickoffPrompt: "GO D1 — will be recycled" });
    check("(18 setup) taskD1 live", !!spawnD1.workerSessionId);
    const spawnD4 = await callD("worker_spawn", { taskId: taskD[4], agentId: "agentDevD", kickoffPrompt: "GO D4 — retires independently mid-recycle" });
    check("(18 setup) taskD4 live, cap now full (2/2)", !!spawnD4.workerSessionId);
    const rejD2 = await callD("worker_spawn", { taskId: taskD[2], agentId: "agentDevD", kickoffPrompt: "GO D2 — should survive the recycle window, then auto-fire" });
    check("(18 setup) taskD2 cap-queued", !!rejD2.capQueued);

    let releaseVerify;
    let verifyEnteredSignal;
    host.verifyHold = new Promise((r) => { releaseVerify = r; });
    const verifyEntered = new Promise((r) => { verifyEnteredSignal = r; });
    host.verifyEntered = verifyEnteredSignal;
    const recyclePromise = svc.recycleWorker("mgr3", spawnD1.workerSessionId, "recycle — testing the drain-suppression guard");
    // recycleWorker has an await BEFORE holdCapQueueDrain (the current-plan read), so suppression is NOT
    // active when the call above returns. A drain in that earlier window is harmless (the predecessor is still
    // live and counted — no slot is being re-claimed yet); the guard under test only covers the window AFTER the
    // predecessor's hard stop. Wait until the recycle is parked inside that window, then free the slot.
    await verifyEntered;
    await retireAndDrainD(spawnD4.workerSessionId); // an UNRELATED worker frees a slot WHILE mgr3 is suppressed
    const listMid = await callD("worker_list");
    check("(18) D2 stays cap-queued mid-recycle even though D4 just freed a slot (suppression holds)",
      listMid.some((w) => w.processState === "cap-queued" && w.taskId === taskD[2]));
    check("(18) no overshoot mid-recycle — never more live workers than the cap (2) allows",
      listMid.filter((w) => w.processState === "live").length <= 2);

    releaseVerify(); host.verifyHold = null; host.verifyEntered = null; // close the held window: the recycle may now insert its successor
    await recyclePromise; // recycleWorker's own finally unsuppresses + fires a fire-and-forget catch-up drain
    // Real-worktree-spawn-live poll — same flake surface as rate-limit-clear-cap-queue-drain.mjs's taskB/
    // taskD polls (card f11f3aae, 2026-07-25: cap=2 merge-gate contention exceeded the old 1000ms default).
    // Widened identically; this is the one call site in this file where the "no real op takes this long"
    // reasoning above does NOT hold, since D2's fire is a real worktree provisioning, not a cheap op.
    const fired = await waitUntil(async () => (await callD("worker_list")).some((w) => w.taskId === taskD[2] && w.processState === "live"), { tries: 250, delayMs: 20 });
    check("(19) once the swap settles, the finally's catch-up drain fires D2 into the leftover headroom D4 left behind", fired);
    const listAfter = await callD("worker_list");
    check("(19) no overshoot the OTHER way either — exactly 2 live workers (D1's successor + D2), not 3", listAfter.filter((w) => w.processState === "live").length === 2);
    check("(19) no cap-queued placeholder remains", !listAfter.some((w) => w.processState === "cap-queued"));
    for (const w of listAfter) if (w.processState === "live") worktreesD.push(db.getSession(w.workerSessionId)?.worktreePath);

    // spawnWorker flips processState:"live" BEFORE it's fully done (M5 ordering, pre-existing/deliberate —
    // a still-outstanding `await findShippedCardMatch` git check runs AFTER, and only THEN does the
    // `finally` release its inFlightSpawnTaskIds claim). `waitUntil` above only proves D2 is *visible* as
    // live, not that the detached catch-up drain's OWN spawnWorker call has fully unwound — so wait for the
    // daemon-global in-flight claim set to drain to empty before starting the refcount test below, or its
    // own D3 spawn could spuriously cap-race against this call's still-open claim (white-box: same
    // TS-`private`-erased-at-runtime access as holdCapQueueDrain).
    const settled = await waitUntil(() => svc.inFlightSpawnTaskIds.size === 0);
    check("(19b) the recycle's detached catch-up drain fully unwinds (releases its in-flight claim) before continuing", settled);

    // ===================== (20)/(21)/(22) one hold per swap: no premature release =====================
    // White-box: holdCapQueueDrain/releaseCapDrainHold are TS `private` (compile-time only — the
    // emitted dist/ has no runtime enforcement), called directly here to simulate TWO overlapping recycles
    // on the SAME manager without the timing fragility of racing two real recycleWorker calls.
    const rejD3 = await callD("worker_spawn", { taskId: taskD[3], agentId: "agentDevD", kickoffPrompt: "GO D3 — refcount test" });
    check("(20 setup) taskD3 cap-queued (cap is full again: D1-successor + D2)", !!rejD3.capQueued);
    const liveNow = listAfter.find((w) => w.processState === "live");

    const hold1 = svc.holdCapQueueDrain("mgr3", "no-such-worker-1"); // simulated recycle #1 entering
    const hold2 = svc.holdCapQueueDrain("mgr3", "no-such-worker-2"); // simulated recycle #2 entering — two holds
    await retireAndDrainD(liveNow.workerSessionId); // frees a slot while both are held
    check("(20) D3 stays queued while both holds are out (both simulated recycles still in flight)",
      (await callD("worker_list")).some((w) => w.processState === "cap-queued" && w.taskId === taskD[3]));

    svc.releaseCapDrainHold(hold1); // simulated recycle #1 finishing — recycle #2 still holds
    svc.releaseCapDrainHold(hold1); // releasing the same hold again must not eat #2's
    await svc.maybeDrainCapQueue("mgr3"); // an explicit drain attempt with one hold out
    check("(21) D3 is STILL queued after only ONE of two holds is released — a boolean flag would have wrongly let this through",
      (await callD("worker_list")).some((w) => w.processState === "cap-queued" && w.taskId === taskD[3]));

    svc.releaseCapDrainHold(hold2); // simulated recycle #2 finishing — no hold left
    await svc.maybeDrainCapQueue("mgr3");
    const liveD3 = (await callD("worker_list")).find((w) => w.taskId === taskD[3] && w.processState === "live");
    check("(22) D3 fires only once BOTH simulated recycles have released their hold", !!liveD3);
    if (liveD3) worktreesD.push(db.getSession(liveD3.workerSessionId)?.worktreePath);

    // ===================== (23)/(24) worker_stop's neither-arg / both-arg validation =====================
    const neither = await callD("worker_stop", {});
    check("(23) worker_stop({}) — neither workerSessionId nor opId — a clear error, not a schema throw", neither.error === "worker_stop requires either workerSessionId or opId");
    const both = await callD("worker_stop", { workerSessionId: "some-id", opId: "some-op" });
    check("(24) worker_stop({workerSessionId, opId}) — BOTH given — rejected as ambiguous, not silently picking one", both.error === "worker_stop takes EITHER workerSessionId OR opId, not both");
  } finally {
    try {
      const { removeWorktree } = await import("../dist/git/worktrees.js");
      for (const wt of [...new Set(worktreesD.filter(Boolean))]) { try { await removeWorktree(repoD, wt); } catch { /* best-effort */ } }
    } catch { /* best-effort */ }
    try { fs.rmSync(repoD, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

// ===================== Section E (card daf7dfa1): a REVIEW spawn's target survives the cap-queue =====================
// ===================== round trip — own project/manager/repo ("pE"/"mgr4") =====================
{
  const repoE = path.join(os.tmpdir(), `loom-wscq-repoE-${Date.now()}-${process.pid}-${randomUUID()}`);
  initRepo(repoE);
  const worktreesE = [];
  try {
    db.insertProject({ id: "pE", name: "E", repoPath: repoE, vaultPath: repoE, config: { orchestration: { maxConcurrentWorkers: 1 } }, createdAt: now, archivedAt: null });
    db.insertAgent({ id: "agentMgrE", projectId: "pE", name: "MgrE", startupPrompt: "MGR", position: 0, profileId: null });
    db.insertAgent({ id: "agentDevE", projectId: "pE", name: "DevE", startupPrompt: "DEV", position: 1, profileId: null });
    db.insertAgent({ id: "agentCRE", projectId: "pE", name: "CRE", startupPrompt: "CR", position: 2, profileId: null });
    db.insertSession({ id: "mgr4", projectId: "pE", agentId: "agentMgrE", engineSessionId: null, title: null,
      cwd: repoE, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    const taskE1 = randomUUID();
    db.insertTask({ id: taskE1, projectId: "pE", title: "task E1", body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now });

    const routerE = new OrchestrationMcpRouter(db, svc);
    const serverE = routerE.buildServer("mgr4", "manager");
    const [clientTE, serverTE] = InMemoryTransport.createLinkedPair();
    await serverE.connect(serverTE);
    const clientE = new Client({ name: "worker-spawn-cap-queue-test-E", version: "0" });
    await clientE.connect(clientTE);
    const callE = async (nameArgs, args) => parse(await clientE.callTool({ name: nameArgs, arguments: args ?? {} }));
    const retireAndDrainE = async (workerSessionId) => { events.onExit(workerSessionId, 0, { intended: true }); await lastDrainPromise; };

    // Worker E1 fills the cap; give its branch a REAL commit so the reviewed tip sha is checkable.
    const spawnE1 = await callE("worker_spawn", { taskId: taskE1, agentId: "agentDevE", kickoffPrompt: "GO E1" });
    check("(30 setup) taskE1 fills the cap (cap=1)", !!spawnE1.workerSessionId);
    worktreesE.push(spawnE1.worktreePath);
    execSync(`git -C "${spawnE1.worktreePath}" ${GIT_ID} commit -q --allow-empty -m "feat: e1 marker commit"`);
    const reviewedHeadSha = execSync(`git -C "${spawnE1.worktreePath}" rev-parse HEAD`).toString().trim();

    // ===================== (30) a cap-rejected REVIEW spawn's capQueued + worker_list placeholder carry reviewOfWorkerSessionId =====================
    const rejCR = await callE("worker_spawn", { agentId: "agentCRE", kickoffPrompt: "Review E1's branch", reviewOfWorkerSessionId: spawnE1.workerSessionId });
    check("(30) cap-rejected REVIEW spawn's capQueued carries reviewOfWorkerSessionId",
      !!rejCR.capQueued && rejCR.capQueued.reviewOfWorkerSessionId === spawnE1.workerSessionId);
    const listE = await callE("worker_list");
    const placeholderE = listE.find((w) => w.processState === "cap-queued");
    check("(30) worker_list's cap-queued placeholder ALSO surfaces reviewOfWorkerSessionId (visible before it ever fires)",
      !!placeholderE && placeholderE.capQueued.reviewOfWorkerSessionId === spawnE1.workerSessionId);

    // ===================== (31) THE FIX: once the slot frees, the auto-fired worker's result carries reviewOf — =====================
    // ===================== NOT a plain HEAD-forked spawn. Must go RED on unfixed code (CapQueueEntry drops it). =====================
    await retireAndDrainE(spawnE1.workerSessionId);
    const listE2 = await callE("worker_list");
    const liveCR = listE2.find((w) => w.processState === "live" && w.taskId === null);
    check("(31) the queued review auto-fires into a real live worker", !!liveCR);
    // worker_list's own row shape doesn't project `reviewOf` (that's only on the DIRECT worker_spawn
    // response, which nobody receives for an auto-fired replay) — read the raw DB row instead (white-box,
    // same pattern as this file's other `svc.capQueue.entries.get(...)` access) to check what the auto-fire
    // ACTUALLY cut the worktree from.
    const liveCRRow = liveCR && db.getSession(liveCR.workerSessionId);
    check("(31) the auto-fired worker's reviewBaseSha matches E1's REAL commit tip (recorded a review fork, not a plain spawn)",
      !!liveCRRow && liveCRRow.reviewBaseSha === reviewedHeadSha);
    // Content-level proof, not just the recorded field: the auto-fired worktree's OWN checked-out HEAD is
    // E1's marker commit (a plain HEAD-forked spawn would instead sit on repoE's initial commit).
    const firedHeadSha = liveCRRow?.worktreePath && execSync(`git -C "${liveCRRow.worktreePath}" rev-parse HEAD`).toString().trim();
    check("(31) the auto-fired worktree's checked-out HEAD is E1's marker commit (NOT a fresh HEAD-forked spawn)",
      firedHeadSha === reviewedHeadSha);
    if (liveCR) worktreesE.push(liveCRRow?.worktreePath);

    // ===================== (32) if the reviewed session vanishes before the entry fires, the auto-fire FAILS loud =====================
    // ===================== (parity with worker_message's "dropped" deliveryState), never a silent wrong-target success =====================
    // liveCR is STILL live (cap=1, full) — queue a SECOND review, of liveCR's own session, behind the cap.
    const rejCR2 = await callE("worker_spawn", { agentId: "agentCRE", kickoffPrompt: "Review a soon-to-vanish session", reviewOfWorkerSessionId: liveCR.workerSessionId });
    check("(32 setup) a second review spawn (of the FIRST reviewer's own session) is cap-queued", !!rejCR2.capQueued);
    const vanishedId = liveCR.workerSessionId;
    db.deleteSession(vanishedId); // the reviewed session vanishes — this ALSO frees the cap slot it held (db.listWorkers no longer sees it)

    host.enqueueLog.length = 0;
    await svc.maybeDrainCapQueue("mgr4"); // deterministic — no onExit needed, deletion already freed the slot
    const listE3 = await callE("worker_list");
    // The ONLY worker rows left for mgr4 are E1 (exited) and the deleted liveCR (gone) — so ANY live row
    // here can only be a wrongly-fired fallback spawn for the vanished-target review.
    check("(32) the vanished-target review never becomes a live worker (no silent wrong-target fallback)",
      !listE3.some((w) => w.processState === "live"));
    check("(32) the manager IS notified via [loom:cap-queue-autofire-failed], naming the vanished reviewOfWorkerSessionId",
      host.enqueueLog.some((e) => e.sessionId === "mgr4" && e.text.includes("[loom:cap-queue-autofire-failed]") && e.text.includes(vanishedId)));
  } finally {
    try {
      const { removeWorktree } = await import("../dist/git/worktrees.js");
      for (const wt of [...new Set(worktreesE.filter(Boolean))]) { try { await removeWorktree(repoE, wt); } catch { /* best-effort */ } }
    } catch { /* best-effort */ }
    try { fs.rmSync(repoE, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

// ===================== Section F (card beb6f2b5): a successful taskless spawn must clear ONLY its own
// cap-queue marker, never a SIBLING taskless entry for the SAME agent queued behind a DIFFERENT review
// target. =====================
// THE REAL INCIDENT THIS REPRODUCES: two taskless Code Reviewer spawns (reviewing two DIFFERENT workers)
// were both cap-queued behind a full cap. The first auto-fired correctly; the second silently vanished —
// never popped, never TTL-reaped, never notified — because `clearTasklessForAgent` matched on `agentId`
// alone and bulk-cleared every taskless entry for that agent the instant ANY one of them (here, the
// first's own auto-fire) succeeded. This section queues two such entries behind a cap of 2 and frees
// BOTH slots (one via an auto-retire — the DoD's explicit repro shape — the other via a plain exit), then
// asserts BOTH entries eventually fire as real live workers (correct per-target routing of a fired
// review is already covered by Section E's (31); this section's own focus is that neither is dropped).
{
  const repoF = path.join(os.tmpdir(), `loom-wscq-repoF-${Date.now()}-${process.pid}-${randomUUID()}`);
  initRepo(repoF);
  const worktreesF = [];
  try {
    db.insertProject({ id: "pF", name: "F", repoPath: repoF, vaultPath: repoF, config: { orchestration: { maxConcurrentWorkers: 2 } }, createdAt: now, archivedAt: null });
    db.insertAgent({ id: "agentMgrF", projectId: "pF", name: "MgrF", startupPrompt: "MGR", position: 0, profileId: null });
    db.insertAgent({ id: "agentDevF", projectId: "pF", name: "DevF", startupPrompt: "DEV", position: 1, profileId: null });
    db.insertAgent({ id: "agentCRF", projectId: "pF", name: "CRF", startupPrompt: "CR", position: 2, profileId: null });
    db.insertSession({ id: "mgr5", projectId: "pF", agentId: "agentMgrF", engineSessionId: null, title: null,
      cwd: repoF, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });

    const routerF = new OrchestrationMcpRouter(db, svc);
    const serverF = routerF.buildServer("mgr5", "manager");
    const [clientTF, serverTF] = InMemoryTransport.createLinkedPair();
    await serverF.connect(serverTF);
    const clientF = new Client({ name: "worker-spawn-cap-queue-test-F", version: "0" });
    await clientF.connect(clientTF);
    const callF = async (nameArgs, args) => parse(await clientF.callTool({ name: nameArgs, arguments: args ?? {} }));

    // Fill the cap (2) with two plain taskless workers. Deliberately NO marker commit on either — F1's
    // own done report below claims noChanges:true, which the precheck only accepts when F1 is genuinely
    // 0-ahead of base; a worker that actually committed something could never honestly auto-retire this way.
    const spawnF1 = await callF("worker_spawn", { agentId: "agentDevF", kickoffPrompt: "GO F1" });
    check("(33 setup) F1 fills slot 1 of 2", !!spawnF1.workerSessionId);
    worktreesF.push(spawnF1.worktreePath);
    const spawnF2 = await callF("worker_spawn", { agentId: "agentDevF", kickoffPrompt: "GO F2" });
    check("(33 setup) F2 fills slot 2 of 2", !!spawnF2.workerSessionId);
    worktreesF.push(spawnF2.worktreePath);

    // Queue TWO taskless Code Reviewer spawns for the SAME agent, reviewing DIFFERENT workers.
    const rejCR1 = await callF("worker_spawn", { agentId: "agentCRF", kickoffPrompt: "Review F1", reviewOfWorkerSessionId: spawnF1.workerSessionId });
    check("(33) first review spawn (of F1) is cap-queued", !!rejCR1.capQueued);
    const rejCR2 = await callF("worker_spawn", { agentId: "agentCRF", kickoffPrompt: "Review F2", reviewOfWorkerSessionId: spawnF2.workerSessionId });
    check("(33) second review spawn (of F2 — SAME agentId as the first, DIFFERENT review target) is also cap-queued", !!rejCR2.capQueued);
    check("(33) both review spawns got DISTINCT opIds", rejCR1.capQueued.opId !== rejCR2.capQueued.opId);
    check("(33 setup) both entries are listed before anything fires", svc.capQueue.listByManager("mgr5").length === 2);

    // Free slot 1 via an AUTO-RETIRE (declared no-op done, zero commits ahead) — the DoD's own repro shape,
    // and the real incident's own slot-free trigger. workerReport's own auto-retire branch fires
    // maybeDrainCapQueue itself (fire-and-forget) — do NOT ALSO call it again here: a second, overlapping
    // call races the first (each runs its own `for(;;)` pop loop, and the two interleave at the first
    // await inside spawnWorker), which can pop BOTH entries concurrently instead of draining one at a
    // time. Poll for the effect instead, mirroring this file's other real-worktree-spawn waits.
    const liveCRCount = () => db.listWorkers("mgr5").filter((w) => w.processState === "live" && w.agentId === "agentCRF").length;
    const cr2StillQueued = () => svc.capQueue.listByManager("mgr5").some((e) => e.opId === rejCR2.capQueued.opId);
    const doneF1 = await svc.workerReport(spawnF1.workerSessionId, { status: "done", summary: "no findings", noChanges: true });
    check("(34 setup) F1's done report auto-retires (declared no-op)", doneF1.autoRetired === true);
    // Wait for the WHOLE drain to settle, not just CR1 going live — its own `for(;;)` loop continues
    // straight on to pop CR2 too (to check for leftover headroom), and CR2's own spawnWorker call needs a
    // moment to reach its cap-reject and requeueFront before the registry reflects its final, settled state.
    // Card 9c06fab1: this waits on a REAL worktree spawn reaching processState:"live" (CR1) — the SAME
    // flake surface this file's own :601 and sibling rate-limit-clear-cap-queue-drain.mjs (card f11f3aae)
    // already widen to, but this site was left on the bare 50*20=1000ms default. Widened identically.
    check("(34 setup) the drain settles: F1's review is live AND the sibling is back in a stable queued state",
      await waitUntil(() => liveCRCount() === 1 && cr2StillQueued(), { tries: 250, delayMs: 20 }));

    // ===== THE ASSERTION THAT MUST GO RED ON UNFIXED CODE: the SECOND entry must still be queued — not
    // ===== silently wiped as a side effect of the FIRST entry's own successful auto-fire. =====
    check("(34) the review of F1 auto-fired into a real live worker", liveCRCount() === 1);
    check("(34) the SIBLING entry (review of F2) is still cap-queued — NOT silently dropped by the first entry's own success",
      cr2StillQueued());
    check("(34) exactly one entry remains queued (not zero, not still two)", svc.capQueue.listByManager("mgr5").length === 1);

    // Free slot 2 via a PLAIN exit (mirrors the generic onExit-driven default slot-free trigger). This is
    // the ONLY maybeDrainCapQueue call in flight at this point (nothing else triggers one concurrently),
    // so awaiting it directly — rather than polling — is safe here.
    db.setProcessState(spawnF2.workerSessionId, "exited");
    db.setBusy(spawnF2.workerSessionId, false);
    await svc.maybeDrainCapQueue("mgr5");

    check("(35) the review of F2 ALSO eventually auto-fires into a real live worker (now TWO live reviewers)", liveCRCount() === 2);
    check("(35) the cap-queue for this manager is now fully drained", svc.capQueue.listByManager("mgr5").length === 0);
    for (const w of db.listWorkers("mgr5")) { if (w.worktreePath) worktreesF.push(w.worktreePath); }
  } finally {
    try {
      const { removeWorktree } = await import("../dist/git/worktrees.js");
      for (const wt of [...new Set(worktreesF.filter(Boolean))]) { try { await removeWorktree(repoF, wt); } catch { /* best-effort */ } }
    } catch { /* best-effort */ }
    try { fs.rmSync(repoF, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

// ===================== Section G (card e3c6ec8a): two residuals left over from beb6f2b5, NEITHER fixed
// by it. See docs/decisions/e3c6ec8a-cap-queue-residuals-exact-key-clear-and-reap-notify.md. =====================
// G1: two PLAIN taskless entries (NO review target at all — reviewOfWorkerSessionId/reviewOfTaskId both
//     undefined) for the SAME agent are STILL indistinguishable under beb6f2b5's own agent+review match
//     — that fix only disambiguates DIFFERENT review targets (see its own "Do not" section). This
//     reproduces the auto-DRAIN shape (Section F's own shape, but with NO review target on either side):
//     one entry pops and fires via maybeDrainCapQueue, the other must survive the first's own success.
// G2: the MANUAL-SPAWN fallback — when NO popped entry's opId exists to key off (a fresh, non-drain
//     worker_spawn call that happens to land while two plain siblings are still queued), the clear must
//     still only ever touch the OLDEST matching entry, never bulk-clear every sibling.
// G3: a PLAIN READ (worker_list → listByManager) must notify the manager via [loom:cap-queue-ttl-reaped]
//     when it silently TTL-reaps a stale entry — before this fix, only the drain's own
//     takeOldestOrReaped ever reported a reap; a plain read discarded it with no notice at all.
{
  const repoG = path.join(os.tmpdir(), `loom-wscq-repoG-${Date.now()}-${process.pid}-${randomUUID()}`);
  initRepo(repoG);
  const worktreesG = [];
  try {
    db.insertProject({ id: "pG", name: "G", repoPath: repoG, vaultPath: repoG, config: { orchestration: { maxConcurrentWorkers: 2 } }, createdAt: now, archivedAt: null });
    db.insertAgent({ id: "agentMgrG", projectId: "pG", name: "MgrG", startupPrompt: "MGR", position: 0, profileId: null });
    db.insertAgent({ id: "agentDevG", projectId: "pG", name: "DevG", startupPrompt: "DEV", position: 1, profileId: null });
    db.insertAgent({ id: "agentAdHocG", projectId: "pG", name: "AdHocG", startupPrompt: "ADHOC", position: 2, profileId: null });
    db.insertSession({ id: "mgr6", projectId: "pG", agentId: "agentMgrG", engineSessionId: null, title: null,
      cwd: repoG, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });

    const routerG = new OrchestrationMcpRouter(db, svc);
    const serverG = routerG.buildServer("mgr6", "manager");
    const [clientTG, serverTG] = InMemoryTransport.createLinkedPair();
    await serverG.connect(serverTG);
    const clientG = new Client({ name: "worker-spawn-cap-queue-test-G", version: "0" });
    await clientG.connect(clientTG);
    const callG = async (nameArgs, args) => parse(await clientG.callTool({ name: nameArgs, arguments: args ?? {} }));
    const liveAHCount = () => db.listWorkers("mgr6").filter((w) => w.processState === "live" && w.agentId === "agentAdHocG").length;

    // Fill the cap (2) with two plain taskless DEV workers — a DIFFERENT agentId, only here to occupy slots.
    const spawnG1 = await callG("worker_spawn", { agentId: "agentDevG", kickoffPrompt: "GO G1" });
    check("(G setup) G1 fills slot 1 of 2", !!spawnG1.workerSessionId);
    worktreesG.push(spawnG1.worktreePath);
    const spawnG2 = await callG("worker_spawn", { agentId: "agentDevG", kickoffPrompt: "GO G2" });
    check("(G setup) G2 fills slot 2 of 2", !!spawnG2.workerSessionId);
    worktreesG.push(spawnG2.worktreePath);

    // ===== G1: queue TWO PLAIN taskless entries for the SAME agent — NEITHER carries a review target =====
    const rejAH1 = await callG("worker_spawn", { agentId: "agentAdHocG", kickoffPrompt: "AdHoc G1" });
    check("(G1 setup) first ad-hoc taskless spawn (no review target) is cap-queued", !!rejAH1.capQueued);
    const rejAH2 = await callG("worker_spawn", { agentId: "agentAdHocG", kickoffPrompt: "AdHoc G2" });
    check("(G1 setup) second ad-hoc taskless spawn — SAME agentId, ALSO no review target — is also cap-queued", !!rejAH2.capQueued);
    check("(G1 setup) both entries got DISTINCT opIds", rejAH1.capQueued.opId !== rejAH2.capQueued.opId);
    check("(G1 setup) both entries are listed before anything fires", svc.capQueue.listByManager("mgr6").length === 2);

    // Free slot 1 via an AUTO-RETIRE (mirrors Section F's own repro shape) — workerReport's auto-retire
    // branch fires maybeDrainCapQueue itself (fire-and-forget); poll for the drain to settle rather than
    // racing a second overlapping call.
    const ah2StillQueued = () => svc.capQueue.listByManager("mgr6").some((e) => e.opId === rejAH2.capQueued.opId);
    const doneG1 = await svc.workerReport(spawnG1.workerSessionId, { status: "done", summary: "no findings", noChanges: true });
    check("(G1 setup) G1's done report auto-retires (declared no-op)", doneG1.autoRetired === true);
    // Card 9c06fab1: preventive — the identical real-worktree-spawn-live race as the (34 setup) site
    // above (not observed failing in the 5 gate logs this card was classified from), widened the same way
    // so it doesn't become the next twin flake.
    check("(G1 setup) the drain settles: the first ad-hoc entry is live AND the sibling is back in a stable queued state",
      await waitUntil(() => liveAHCount() === 1 && ah2StillQueued(), { tries: 250, delayMs: 20 }));

    // ===== THE ASSERTION THAT MUST GO RED ON UNFIXED CODE: the SECOND plain entry must still be queued —
    // ===== NOT silently wiped as a side effect of the FIRST entry's own successful auto-fire (both share
    // ===== the SAME undefined/undefined review identity, so beb6f2b5's own fix alone can't tell them apart).
    check("(G1) the first ad-hoc entry auto-fired into a real live worker", liveAHCount() === 1);
    check("(G1) the SIBLING plain entry is still cap-queued — NOT silently dropped by the first entry's own success",
      ah2StillQueued());
    check("(G1) exactly one entry remains queued (not zero, not still two)", svc.capQueue.listByManager("mgr6").length === 1);

    // Free slot 2 the same way — confirms the sibling eventually fires too (nothing was ever lost, just delayed).
    db.setProcessState(spawnG2.workerSessionId, "exited");
    db.setBusy(spawnG2.workerSessionId, false);
    await svc.maybeDrainCapQueue("mgr6");
    check("(G1) the sibling ad-hoc entry ALSO eventually auto-fires (now TWO live ad-hoc workers)", liveAHCount() === 2);
    check("(G1) the cap-queue for this manager is now fully drained", svc.capQueue.listByManager("mgr6").length === 0);
    for (const w of db.listWorkers("mgr6")) { if (w.worktreePath) worktreesG.push(w.worktreePath); }

    // ===== G2: the MANUAL-SPAWN fallback — no popped entry to key off, so clearTasklessForAgent must
    // ===== clear only the OLDEST matching entry, never bulk-clear every plain sibling.
    const rejAH3 = await callG("worker_spawn", { agentId: "agentAdHocG", kickoffPrompt: "AdHoc G3" });
    check("(G2 setup) a third ad-hoc spawn is cap-queued (cap is full again)", !!rejAH3.capQueued);
    const rejAH4 = await callG("worker_spawn", { agentId: "agentAdHocG", kickoffPrompt: "AdHoc G4" });
    check("(G2 setup) a fourth ad-hoc spawn — SAME agent, also no review target — is also cap-queued", !!rejAH4.capQueued);
    check("(G2 setup) two entries queued again", svc.capQueue.listByManager("mgr6").length === 2);

    // Free BOTH live ad-hoc slots WITHOUT ever calling maybeDrainCapQueue — a raw DB write never triggers
    // the real onExit-driven drain (same technique Section C's (13)/(25) already use), so the queue is
    // left completely untouched by this free — simulating a slot-free that a manual, direct worker_spawn
    // later lands on top of, rather than a drain replay.
    for (const w of db.listWorkers("mgr6").filter((w) => w.agentId === "agentAdHocG" && w.processState === "live")) {
      db.setProcessState(w.id, "exited");
      db.setBusy(w.id, false);
    }
    // A completely FRESH, direct worker_spawn call for the SAME agent (taskless, no review target) — this
    // bypasses the queue/drain entirely (the cap now has room) and hits spawnWorker's ordinary success
    // path, which has NO popped entry's opId to key off.
    const freshAH = await callG("worker_spawn", { agentId: "agentAdHocG", kickoffPrompt: "AdHoc fresh, not a drain replay" });
    check("(G2 setup) the fresh manual spawn succeeds directly (bypasses the queue)", !!freshAH.workerSessionId);
    worktreesG.push(freshAH.worktreePath);

    const remainingG2 = svc.capQueue.listByManager("mgr6");
    check("(G2) exactly ONE of the two plain siblings was cleared — not both, not neither", remainingG2.length === 1);
    check("(G2) the SURVIVING entry is the NEWER one (AH4) — the OLDEST (AH3) is what a manual spawn with no exact key clears",
      remainingG2[0]?.opId === rejAH4.capQueued.opId);

    // Confirm the spared sibling (AH4) wasn't just spared BY ACCIDENT — it still drains normally once a
    // real drain actually runs, filling the cap back up for G3 below.
    await svc.maybeDrainCapQueue("mgr6");
    check("(G2) the spared sibling (AH4) still drains normally once the drain runs (cap now full again: freshAH + AH4)",
      liveAHCount() === 2 && svc.capQueue.listByManager("mgr6").length === 0);
    for (const w of db.listWorkers("mgr6")) { if (w.worktreePath) worktreesG.push(w.worktreePath); }

    // ===== G3: a PLAIN READ (worker_list → listByManager) must notify on a silent TTL reap — never just
    // ===== the drain's own takeOldestOrReaped.
    const rejStale = await callG("worker_spawn", { agentId: "agentAdHocG", kickoffPrompt: "AdHoc will TTL-reap via a plain read" });
    check("(G3 setup) a fifth ad-hoc spawn is cap-queued (cap is full again)", !!rejStale.capQueued);
    const rawStale = [...svc.capQueue.entries.values()].find((e) => e.opId === rejStale.capQueued.opId);
    check("(G3 setup) white-box access reaches the raw registry entry", !!rawStale);
    const staleQueuedAtG3 = new Date(Date.now() - CAP_QUEUE_TTL_MS - 1000).toISOString();
    rawStale.queuedAt = staleQueuedAtG3;

    host.enqueueLog.length = 0; // clean slate — only this plain read's own (if any) notification should show up below
    // THE ASSERTION THAT MUST GO RED ON UNFIXED CODE: worker_list is a PLAIN READ — it never calls
    // maybeDrainCapQueue — yet the manager must still be notified that the entry aged out.
    await callG("worker_list");
    check("(G3) the TTL-reaped entry is gone after a plain read alone (no drain call anywhere in this sequence)",
      !svc.capQueue.listByManager("mgr6").some((e) => e.opId === rejStale.capQueued.opId));
    check("(G3) the manager WAS notified via [loom:cap-queue-ttl-reaped] from a PLAIN READ, never a drain call",
      host.enqueueLog.some((e) => e.sessionId === "mgr6" && e.text.includes("[loom:cap-queue-ttl-reaped]")
        && e.text.includes(rejStale.capQueued.opId) && e.text.includes(staleQueuedAtG3)));
  } finally {
    try {
      const { removeWorktree } = await import("../dist/git/worktrees.js");
      for (const wt of [...new Set(worktreesG.filter(Boolean))]) { try { await removeWorktree(repoG, wt); } catch { /* best-effort */ } }
    } catch { /* best-effort */ }
    try { fs.rmSync(repoG, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

// ===================== Section B: CapQueueRegistry unit tests (injectable clock, no real wait) =====================
{
  let fakeNow = 1_000_000;
  const reg = new CapQueueRegistry(() => fakeNow);
  const e1 = reg.record("mgrX", "agentX", "taskTTL", "kickoff");
  check("(6 setup) a freshly-recorded entry is listed", reg.listByManager("mgrX").some((e) => e.opId === e1.opId));
  fakeNow += CAP_QUEUE_TTL_MS - 1;
  check("(6) an entry just under the TTL is STILL listed", reg.listByManager("mgrX").some((e) => e.opId === e1.opId));
  fakeNow += 2; // now past CAP_QUEUE_TTL_MS since queuedAt
  check("(6) an entry past the TTL is REAPED (no longer listed)", !reg.listByManager("mgrX").some((e) => e.opId === e1.opId));

  // (7) bounded at CAP_QUEUE_MAX — recording one more evicts the OLDEST.
  const reg2 = new CapQueueRegistry(() => fakeNow);
  const ids = [];
  for (let i = 0; i < CAP_QUEUE_MAX; i++) {
    fakeNow += 1;
    ids.push(reg2.record("mgrY", "agentY", `t${i}`, "kickoff").taskId);
  }
  check(`(7 setup) exactly ${CAP_QUEUE_MAX} entries recorded`, reg2.listByManager("mgrY").length === CAP_QUEUE_MAX);
  fakeNow += 1;
  reg2.record("mgrY", "agentY", "tOverflow", "kickoff");
  const after = reg2.listByManager("mgrY");
  check(`(7) the map NEVER grows past CAP_QUEUE_MAX`, after.length === CAP_QUEUE_MAX);
  check("(7) the OLDEST entry (t0) was evicted to make room", !after.some((e) => e.taskId === "t0"));
  check("(7) the newest entry (tOverflow) is present", after.some((e) => e.taskId === "tOverflow"));

  // (14)-(16): the new primitives maybeDrainCapQueue is built on (takeOldest/requeueFront/cancel), unit-tested directly.
  const reg3 = new CapQueueRegistry(() => fakeNow);
  const eZ1 = reg3.record("mgrZ", "agentZ", "tZ1", "kickoff Z1 — full text, over 4 chars anyway");
  const eZ2 = reg3.record("mgrZ", "agentZ", "tZ2", "kickoff Z2");
  const taken = reg3.takeOldest("mgrZ");
  check("(14) takeOldest returns the OLDEST entry (Z1, recorded first)", taken && taken.opId === eZ1.opId);
  check("(14) takeOldest carries the FULL kickoffPrompt (not just kickoffLabel)", taken && taken.kickoffPrompt === "kickoff Z1 — full text, over 4 chars anyway");
  check("(14) takeOldest REMOVES it — a second call now returns Z2", reg3.takeOldest("mgrZ")?.opId === eZ2.opId);
  check("(14) the queue is now empty for mgrZ", reg3.takeOldest("mgrZ") === undefined);

  const eZ3 = reg3.record("mgrZ", "agentZ", "tZ3", "kickoff Z3");
  const takenZ3 = reg3.takeOldest("mgrZ");
  reg3.record("mgrZ", "agentZ", "tZ4", "kickoff Z4"); // a newer entry, recorded AFTER Z3 was popped
  reg3.requeueFront(takenZ3);
  const afterRequeue = reg3.listByManager("mgrZ");
  check("(15) requeueFront puts the popped entry back", afterRequeue.some((e) => e.opId === eZ3.opId));
  check("(15) requeueFront restores it at the FRONT — takeOldest returns it again, not the newer Z4",
    reg3.takeOldest("mgrZ")?.opId === eZ3.opId);

  const eZ5 = reg3.record("mgrZ", "agentZ", "tZ5", "kickoff Z5");
  check("(16) cancel() refuses a DIFFERENT manager's opId (ownership-scoped)", reg3.cancel("someOtherMgr", eZ5.opId).outcome === "not-cancelled");
  check("(16) the wrongly-scoped cancel left the entry in place", reg3.listByManager("mgrZ").some((e) => e.opId === eZ5.opId));
  check("(16) cancel() by the OWNING manager removes it", reg3.cancel("mgrZ", eZ5.opId).outcome === "cancelled");
  const recancelZ5 = reg3.cancel("mgrZ", eZ5.opId);
  check("(16) a repeat cancel of an already-gone opId is a safe no-op (not-cancelled, not a throw)", recancelZ5.outcome === "not-cancelled");
  check("(16) a repeat cancel by FULL id (already-cancelled, not popped/reaped) reports reason 'not-found'", recancelZ5.reason === "not-found");

  // ===================== card 7878e45a: cancel() resolves an id-PREFIX, distinguishes ambiguous, and =====================
  // ===================== reports WHY a gone opId is gone when the registry can tell (already-fired/reaped) =====================
  const reg6 = new CapQueueRegistry(() => fakeNow);
  const eV1 = reg6.record("mgrV", "agentV", "tV1", "kickoff V1");

  // (33) an unambiguous PREFIX of a real opId cancels the queued intent (the exact bug card 7878e45a
  // reported: worker_stop({opId: <8-char prefix>}) used to fall through to a false {cancelled:false}).
  const prefixV1 = eV1.opId.slice(0, 8);
  const prefixCancel = reg6.cancel("mgrV", prefixV1);
  check("(33) an unambiguous 8-char PREFIX cancels the queued entry (outcome:'cancelled')", prefixCancel.outcome === "cancelled");
  check("(33) the entry is actually gone from the queue", !reg6.listByManager("mgrV").some((e) => e.opId === eV1.opId));

  // (34) an AMBIGUOUS prefix — two of this manager's own queued entries share one — errors naming both
  // candidate ids, rather than silently picking one or falling through to a false not-found.
  const eV2 = reg6.record("mgrV", "agentV", "tV2", "kickoff V2");
  const eV3 = reg6.record("mgrV", "agentV", "tV3", "kickoff V3");
  // White-box (TS `private` erased at runtime — same pattern this file already uses for `entries`):
  // force a shared 8-char prefix, since record() mints a real randomUUID() and two of those colliding on
  // their first 8 chars is not something a test can reliably construct any other way.
  const rawV2 = reg6.entries.get("tV2");
  const rawV3 = reg6.entries.get("tV3");
  rawV2.opId = "feedface-0000-4000-8000-00000000000a";
  rawV3.opId = "feedface-0000-4000-8000-00000000000b";
  const ambiguousCancel = reg6.cancel("mgrV", "feedface");
  check("(34) an ambiguous 8-char prefix returns outcome:'ambiguous'", ambiguousCancel.outcome === "ambiguous");
  check("(34) the ambiguous result names BOTH candidate ids",
    ambiguousCancel.ids?.includes(rawV2.opId) && ambiguousCancel.ids?.includes(rawV3.opId));
  check("(34) an ambiguous cancel touches NEITHER candidate — both still queued",
    reg6.listByManager("mgrV").some((e) => e.opId === rawV2.opId) && reg6.listByManager("mgrV").some((e) => e.opId === rawV3.opId));

  // (35) full id still works (regression) — unambiguous even though it happens to share the same
  // 8-char prefix as another live entry, since resolveIdPrefix's exact-match check always wins first.
  const fullIdCancel = reg6.cancel("mgrV", rawV2.opId);
  check("(35) the FULL id still resolves even while its own 8-char prefix is ambiguous among siblings", fullIdCancel.outcome === "cancelled");
  check("(35) only V2 was removed — V3 (the OTHER ambiguous sibling) is untouched", reg6.listByManager("mgrV").some((e) => e.opId === rawV3.opId));

  // (36) reason:"already-fired" — popped via takeOldestOrReaped (what maybeDrainCapQueue's auto-fire uses).
  // NOTE: reg6.cancel() below must use rawV3.opId (the internal entry's CURRENT opId, post-mutation), not
  // eV3.opId — record()'s returned projection is a snapshot taken BEFORE the (34)/(35) white-box mutation
  // above, so eV3.opId still holds the entry's ORIGINAL (pre-mutation) randomUUID.
  const eV4 = reg6.record("mgrV", "agentV", "tV4", "kickoff V4");
  const poppedV3 = reg6.takeOldestOrReaped("mgrV").entry; // pops V3 (still the oldest live entry) — simulates an auto-fire attempt
  check("(36 setup) V3 (the mutated-opId entry) is what actually got popped", poppedV3?.opId === rawV3.opId);
  const firedCancel = reg6.cancel("mgrV", rawV3.opId);
  check("(36) cancelling an opId already popped for auto-fire reports reason:'already-fired'",
    firedCancel.outcome === "not-cancelled" && firedCancel.reason === "already-fired");

  // (37) reason:"reaped" — aged out past the TTL via prune() (never popped for a fire attempt at all).
  const staleAt = new Date(fakeNow - CAP_QUEUE_TTL_MS - 1000).toISOString();
  reg6.entries.get("tV4").queuedAt = staleAt; // white-box: simulate TTL lapse without a real 30-min wait
  reg6.listByManager("mgrV"); // any read path prunes — this is what actually reaps V4
  const reapedCancel = reg6.cancel("mgrV", eV4.opId);
  check("(37) cancelling a TTL-reaped opId reports reason:'reaped'",
    reapedCancel.outcome === "not-cancelled" && reapedCancel.reason === "reaped");

  // (38) a genuinely unknown opId (never existed) reports reason:'not-found', not a fabricated distinction.
  const unknownCancel = reg6.cancel("mgrV", "00000000-0000-4000-8000-000000000000");
  check("(38) a genuinely unknown opId reports reason:'not-found'",
    unknownCancel.outcome === "not-cancelled" && unknownCancel.reason === "not-found");

  // requeueFront undoes an "already-fired" marking — a transient drain failure puts the entry BACK on the
  // queue, so it's no longer "gone" and a subsequent cancel must resolve it live again, not report a stale reason.
  const eV5 = reg6.record("mgrV", "agentV", "tV5", "kickoff V5");
  const takenV5 = reg6.takeOldestOrReaped("mgrV").entry;
  check("(requeueFront setup) V5 was actually popped", takenV5?.opId === eV5.opId);
  reg6.requeueFront(takenV5);
  const requeuedCancel = reg6.cancel("mgrV", eV5.opId);
  check("(requeueFront) after being requeued, the SAME opId cancels live again — not a stale 'already-fired'",
    requeuedCancel.outcome === "cancelled");

  // (27)-(29): takeOldestOrReaped — the primitive maybeDrainCapQueue's TTL-reap notice (card 5ab3c664 Part 2) is built on.
  const reg4 = new CapQueueRegistry(() => fakeNow);
  const eW1 = reg4.record("mgrW", "agentW", "tW1", "kickoff W1");
  {
    const { entry, reapedForManager } = reg4.takeOldestOrReaped("mgrW");
    check("(27) takeOldestOrReaped returns the live entry when nothing has aged out", entry && entry.opId === eW1.opId);
    check("(27) reapedForManager is empty when nothing aged out", reapedForManager.length === 0);
  }
  const eW2 = reg4.record("mgrW", "agentW", "tW2", "kickoff W2");
  fakeNow += CAP_QUEUE_TTL_MS + 1; // age W2 out without a real 30-minute wait
  {
    const { entry, reapedForManager } = reg4.takeOldestOrReaped("mgrW");
    check("(28) takeOldestOrReaped returns undefined once the only queued entry has aged out", entry === undefined);
    check("(28) reapedForManager reports the TTL-lapsed entry (opId/taskId/queuedAt all present)",
      reapedForManager.length === 1 && reapedForManager[0].opId === eW2.opId && reapedForManager[0].taskId === "tW2" && typeof reapedForManager[0].queuedAt === "string");
  }
  // A reap for a DIFFERENT manager must never leak into this manager's reapedForManager.
  const reg5 = new CapQueueRegistry(() => fakeNow);
  reg5.record("mgrOther", "agentOther", "tOther", "kickoff");
  fakeNow += CAP_QUEUE_TTL_MS + 1; // age it out too
  {
    const { entry, reapedForManager } = reg5.takeOldestOrReaped("mgrW"); // nothing was ever queued for mgrW here
    check("(29) a different manager's TTL-reaped entry never leaks into another manager's reapedForManager", reapedForManager.length === 0);
    check("(29) and no entry is returned either", entry === undefined);
  }

  // ===================== card e3c6ec8a (registry-level, no SessionService needed): the two residuals =====================
  // ===================== directly on CapQueueRegistry's own public surface. =====================

  // (39) clearTasklessForAgent clears only the OLDEST matching entry — never every match — when TWO
  // entries for the same agent carry the identical (undefined/undefined) plain review identity.
  const regClear = new CapQueueRegistry(() => fakeNow);
  const ePlain1 = regClear.record("mgrClear", "agentClear", null, "plain kickoff 1");
  const ePlain2 = regClear.record("mgrClear", "agentClear", null, "plain kickoff 2");
  check("(39 setup) both plain taskless entries are queued", regClear.listByManager("mgrClear").length === 2);
  regClear.clearTasklessForAgent("mgrClear", "agentClear"); // no reviewOf — matches BOTH under the old bug
  const afterClear = regClear.listByManager("mgrClear");
  check("(39) exactly ONE entry remains — not zero (bulk-cleared), not still two (never cleared)", afterClear.length === 1);
  check("(39) the SURVIVING entry is the NEWER one (ePlain2) — the OLDEST (ePlain1) is what gets cleared",
    afterClear[0]?.opId === ePlain2.opId);
  // A second call with nothing left to match (ePlain2's own review identity is still undefined/undefined,
  // so it WOULD match again) proves this is a real single-entry clear, not a no-op that happened to leave 1.
  regClear.clearTasklessForAgent("mgrClear", "agentClear");
  check("(39) a second call clears the remaining entry too (confirms the match condition itself still fires)",
    regClear.listByManager("mgrClear").length === 0);

  // (40) clearByOpId — exact-key clear, scoped to the owning manager, a safe no-op otherwise.
  const regOp = new CapQueueRegistry(() => fakeNow);
  const eOpA = regOp.record("mgrOp", "agentOp", null, "op A");
  const eOpB = regOp.record("mgrOp", "agentOp", null, "op B");
  regOp.clearByOpId("mgrOp", eOpA.opId);
  check("(40) clearByOpId removes ONLY the exact-matching entry", !regOp.listByManager("mgrOp").some((e) => e.opId === eOpA.opId));
  check("(40) the sibling (eOpB) is untouched", regOp.listByManager("mgrOp").some((e) => e.opId === eOpB.opId));
  check("(40) clearByOpId scoped to the WRONG manager is a safe no-op", (() => {
    regOp.clearByOpId("someOtherMgr", eOpB.opId);
    return regOp.listByManager("mgrOp").some((e) => e.opId === eOpB.opId);
  })());
  check("(40) clearByOpId against an already-gone opId never throws", (() => {
    regOp.clearByOpId("mgrOp", eOpA.opId);
    return true;
  })());

  // (41)-(43) onReap: EVERY public method that triggers a prune() pass reports what it reaped through the
  // injected callback — not just takeOldestOrReaped (what the drain alone used to rely on).
  const reapedCalls = [];
  const regNotify = new CapQueueRegistry(() => fakeNow, (entries) => reapedCalls.push(...entries));
  const eN1 = regNotify.record("mgrN", "agentN", "tN1", "kickoff N1");
  fakeNow += CAP_QUEUE_TTL_MS + 1; // age it out
  check("(41 setup) nothing reported yet — the entry hasn't been read since aging out", reapedCalls.length === 0);
  regNotify.listByManager("mgrN"); // a PLAIN READ — never takeOldest/takeOldestOrReaped
  check("(41) a PLAIN listByManager READ reports the reap via onReap (not just the drain's own takeOldestOrReaped)",
    reapedCalls.length === 1 && reapedCalls[0].opId === eN1.opId && reapedCalls[0].taskId === "tN1");

  reapedCalls.length = 0;
  const eN2 = regNotify.record("mgrN", "agentN", "tN2", "kickoff N2");
  fakeNow += CAP_QUEUE_TTL_MS + 1;
  regNotify.record("mgrN", "agentN", "tN3", "kickoff N3"); // record() itself also prunes before inserting
  check("(42) record() ALSO reports a reap it triggers while inserting a new entry",
    reapedCalls.some((e) => e.opId === eN2.opId));

  reapedCalls.length = 0;
  const eN4 = regNotify.record("mgrN", "agentN", "tN4", "kickoff N4");
  fakeNow += CAP_QUEUE_TTL_MS + 1;
  regNotify.cancel("mgrN", "nonexistent-opId-does-not-matter"); // cancel() also prunes first
  check("(43) cancel() ALSO reports a reap it triggers while pruning", reapedCalls.some((e) => e.opId === eN4.opId));

  // (44) a bare construction with NO onReap callback never throws when a reap happens — the default stays
  // fully backward-compatible (every pre-existing `new CapQueueRegistry(fn)` single-arg construction in
  // this file is exactly this shape).
  const regBare = new CapQueueRegistry(() => fakeNow);
  regBare.record("mgrBare", "agentBare", "tBare", "kickoff");
  fakeNow += CAP_QUEUE_TTL_MS + 1;
  check("(44) a reap with no onReap callback configured never throws", (() => {
    regBare.listByManager("mgrBare");
    return true;
  })());
}

db.close();
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(failures === 0
  ? "\n✅ ALL PASS — a cap-rejected worker_spawn (tasked or taskless) records + surfaces a bounded, TTL-reaped, additive-only cap-queued marker in worker_list, distinct from a live/pendingSpawn/awaiting-review row, cleared on a successful re-spawn, and completely invisible under the cap — claude-free, network-free."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

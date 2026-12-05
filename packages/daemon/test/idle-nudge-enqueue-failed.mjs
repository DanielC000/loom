import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 67feb275 (follow-up to 1cfe617c): a manager-bound idle nudge whose `enqueueStdin` THREW used to be
// logged but still RETURNED as if sent ("sent-other"/"broken-spawn"/"never-completed"), so consumers recorded a
// failed send as a sent one. notifyManagerOfIdleWorker now returns a distinct "enqueue-failed".
//
// (1)-(3) the new outcome on every send path (taskless silent-finish, taskless broken-spawn, tasked stranded),
//         each paired with a working-enqueue control that must keep returning the OLD outcome.
// (4)     the throw is logged loudly via logManagerNudgeFailure (content-safe: id + class only).
// (5)     IdleWatcher.tickIdleWorkers consumer: "enqueue-failed" must NOT stamp lastIdleNudgeAt (a stamp would
//         pace the retry a whole idleWorkerMinutes out); a later tick with a working enqueue DOES nudge+stamp.
// (6)     the bare `catch { /* manager not live */ }` around manager-bound enqueueStdin is gone from the sites
//         this card converted (source scan, with a positive control proving the pattern hits).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("idle-nudge-enq-failed-");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { IdleWatcher } = await import("../dist/orchestration/idle-watcher.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const NOW = new Date("2026-07-12T12:00:00.000Z");
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60_000).toISOString();

function makeEnv() {
  const dbFile = path.join(os.tmpdir(), `loom-enqfail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  const db = new Db(dbFile);
  const projId = `ef-${Math.random().toString(36).slice(2, 8)}`;
  const agentId = `efa-${Math.random().toString(36).slice(2, 8)}`;
  db.insertProject({ id: projId, name: "EnqFail", repoPath: projId, vaultPath: projId, config: {}, createdAt: NOW.toISOString(), archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "orchestrate", position: 0 });
  const alive = new Set();
  const enqueued = [];
  const state = { throwOnEnqueue: false };
  const pty = {
    isAlive: (id) => alive.has(id),
    enqueueStdin: (id, text) => {
      if (state.throwOnEnqueue) throw new Error("M2 invariant violated: simulated");
      enqueued.push({ id, text });
      return { delivered: true };
    },
    getPendingEntries: () => [],
    purgeQueuedWorkerIdleNudges: () => 0,
    hasFirstTurnStarted: () => true,
  };
  const control = new OrchestrationControl();
  const sessions = new SessionService(db, pty, control);
  const idleWatcher = new IdleWatcher({
    db, pty, control, recycleRatio: 0,
    notifyIdleWorker: (id) => sessions.notifyManagerOfIdleWorker(id),
    isWorkerStranded: (id) => sessions.isWorkerGenuinelyStranded(id),
  });
  return { dbFile, db, projId, agentId, alive, enqueued, state, sessions, idleWatcher };
}
function seedManager(e, id) {
  e.db.insertSession({
    id, projectId: e.projId, agentId: e.agentId, engineSessionId: "eng-" + id, title: null, cwd: e.projId,
    processState: "live", resumability: "resumable", busy: false,
    createdAt: minutesAgo(60), lastActivity: minutesAgo(60), lastError: null, role: "manager",
    ctxInputTokens: null, ctxTurns: null, model: null,
  });
  e.alive.add(id);
}
function seedWorker(e, id, parentId, { taskId = null, engineSessionId = "eng-" + id } = {}) {
  e.db.insertSession({
    id, projectId: e.projId, agentId: e.agentId, engineSessionId, title: null, cwd: e.projId,
    processState: "live", resumability: "resumable", busy: false,
    createdAt: minutesAgo(60), lastActivity: minutesAgo(60), lastError: null, role: "worker",
    parentSessionId: parentId, taskId, ctxInputTokens: null, ctxTurns: null, model: null,
  });
  e.alive.add(id);
}
function seedTask(e, id) {
  e.db.insertTask({ id, projectId: e.projId, title: "T-" + id, body: "", columnKey: "in_progress", position: 0, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
}
function cleanup(e) {
  try { e.db.close(); } catch { /* ignore */ }
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(e.dbFile + ext, { force: true }); } catch { /* ignore */ } }
}
// Capture console.error for the duration of fn.
function captureErrors(fn) {
  const orig = console.error; const lines = [];
  console.error = (...a) => { lines.push(a.join(" ")); };
  try { return { result: fn(), lines }; } finally { console.error = orig; }
}

// ============ (1) taskless silent-finish ============
{
  const e = makeEnv(); seedManager(e, "m1"); seedWorker(e, "w1", "m1");
  e.db.incrementTurnSeq("w1");
  check("(1) control: working enqueue -> sent-other", e.sessions.notifyManagerOfIdleWorker("w1") === "sent-other");
  e.state.throwOnEnqueue = true;
  const { result, lines } = captureErrors(() => e.sessions.notifyManagerOfIdleWorker("w1"));
  check("(1) throwing enqueue -> enqueue-failed (not sent-other)", result === "enqueue-failed");
  check("(4) the throw is logged via logManagerNudgeFailure, naming the manager", lines.some((l) => /\[nudge\] enqueue into manager m1 THREW/.test(l)));
  cleanup(e);
}
// ============ (2) taskless broken-spawn ============
{
  const e = makeEnv(); seedManager(e, "m2"); seedWorker(e, "w2", "m2", { engineSessionId: null });
  check("(2) control: working enqueue -> broken-spawn", e.sessions.notifyManagerOfIdleWorker("w2") === "broken-spawn");
  e.state.throwOnEnqueue = true;
  const { result } = captureErrors(() => e.sessions.notifyManagerOfIdleWorker("w2"));
  check("(2) throwing enqueue -> enqueue-failed (not broken-spawn)", result === "enqueue-failed");
  cleanup(e);
}
// ============ (3) tasked stranded ============
{
  const e = makeEnv(); seedManager(e, "m3"); seedTask(e, "t3"); seedWorker(e, "w3", "m3", { taskId: "t3" });
  check("(3) control: working enqueue -> sent-other", e.sessions.notifyManagerOfIdleWorker("w3") === "sent-other");
  e.state.throwOnEnqueue = true;
  const { result } = captureErrors(() => e.sessions.notifyManagerOfIdleWorker("w3"));
  check("(3) throwing enqueue -> enqueue-failed (not sent-other)", result === "enqueue-failed");
  cleanup(e);
}
// ============ (5) IdleWatcher consumer: no pacing stamp on a failed send ============
{
  const e = makeEnv(); seedManager(e, "m5"); seedTask(e, "t5"); seedWorker(e, "w5", "m5", { taskId: "t5" });
  e.state.throwOnEnqueue = true;
  captureErrors(() => e.idleWatcher.tick(NOW));
  const failedStamp = e.db.getIdleNudgeState("w5")?.lastIdleNudgeAt ?? null;
  check("(5) tick with a THROWING enqueue does not stamp lastIdleNudgeAt", failedStamp === null);
  e.state.throwOnEnqueue = false;
  e.idleWatcher.tick(new Date(NOW.getTime() + 60_000));
  check("(5) the next tick (enqueue working) nudges the manager", e.enqueued.some((x) => x.id === "m5" && /worker-idle/.test(x.text)));
  check("(5) ...and only now stamps lastIdleNudgeAt (control: a real send still paces)", (e.db.getIdleNudgeState("w5")?.lastIdleNudgeAt ?? null) !== null);
  cleanup(e);
}
// ============ (6) no bare manager-not-live catch left around a manager-bound enqueueStdin ============
{
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const files = ["orchestration/busy-worker-watcher.ts", "orchestration/context-watcher.ts", "orchestration/resume-doc-watcher.ts",
    "orchestration/worktree-vanished-watcher.ts", "orchestration/crash-recovery-watcher.ts", "gateway/server.ts", "sessions/service.ts"];
  const bare = /enqueueStdin\([^\n]*\)\s*;?\s*\}\s*catch\s*\{\s*\/\*\s*(manager|Lead|parent) not live/;
  const hits = [];
  for (const f of files) {
    const lines = fs.readFileSync(path.join(src, f), "utf8").split(/\r?\n/);
    lines.forEach((l, i) => { if (bare.test(l)) hits.push(`${f}:${i + 1}`); });
  }
  check(`(6) no single-line bare catch around a manager-bound enqueueStdin (hits: ${hits.join(", ") || "none"})`, hits.length === 0);
  check("(6) positive control: the pattern hits a known-bad line", bare.test("try { pty.enqueueStdin(m.id, note); } catch { /* manager not live */ }"));
  // multi-line sites (`} catch {` on its own line after a multi-line enqueue): the only remaining
  // `catch { /* manager not live` in service.ts must be the purgeQueuedWorkerIdleNudges ones (a purge, not a send).
  const svcLines = fs.readFileSync(path.join(src, "sessions/service.ts"), "utf8").split(/\r?\n/);
  const left = svcLines.filter((l) => /catch \{ \/\* (manager|Lead) not live/.test(l) && !/purgeQueuedWorkerIdleNudges/.test(l));
  check(`(6) service.ts: every remaining 'not live' bare catch is a purge, not a send (left: ${left.length})`, left.length === 0);
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

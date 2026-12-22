import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A message queued while the recipient had NO pty (parked/stopped) was never written anywhere, so its
// first redrive on resume must arrive plain; a write-attempted (ambiguous) row keeps the possible-duplicate tag.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-pqfd-${Date.now()}-${process.pid}`);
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

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmpHome, "nogitconfig") };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" }).toString();

const exitCbs = new Map();
const writes = new Map();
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
  createPty(opts) { return makeFakePty(opts.sessionId); }
  reapExitedDescendants(_rootPid) {} async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow() { return null; }
}
function writeFakeTranscript(cwd, engineSessionId) {
  const engineDir = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(cwd)));
  fs.mkdirSync(engineDir, { recursive: true });
  fs.writeFileSync(path.join(engineDir, `${engineSessionId}.jsonl`), "");
}

let n = 0;
function makeHarness() {
  const tag = `h${++n}`;
  const db = new Db(path.join(tmpHome, `${tag}.db`));
  let sessions;
  const events = {
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onContextStats() {}, onRateLimited() {},
    onBusy(id, busy) { sessions.handleBusyEdge(id, busy); },
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); const e = db.getSession(id); if (e) sessions.archiveOnExit(e); },
  };
  const host = new TestPtyHost(events);
  const origStop = host.stop.bind(host);
  host.stop = (id, mode) => origStop(id, "hard");
  sessions = new SessionService(db, host, new OrchestrationControl());
  const wakes = new WakeService({
    db, pty: host, resume: (id) => sessions.resumeForWake(id),
    enqueueDurable: (id, text, ctx) => sessions.enqueueSystemNudge(id, text, ctx),
  });
  const now = new Date().toISOString();
  const P = `pq-${tag}`;
  const repoDir = path.join(tmpHome, `repo-${tag}`);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-q");
  git(repoDir, "commit", "-q", "--allow-empty", "-m", "init");
  db.insertProject({ id: P, name: P, repoPath: repoDir, vaultPath: repoDir, config: {}, createdAt: now, archivedAt: null });
  const agentId = `${P}-agent`;
  db.insertAgent({ id: agentId, projectId: P, name: "Worker", startupPrompt: "", position: 0 });
  db.setProjectConfig(P, { permission: { startupModeCycles: 0 }, orchestration: { maxConcurrentWorkers: 5 } });
  const insertManager = (id) => db.insertSession({
    id, projectId: P, agentId, engineSessionId: `eng-${id}`, title: null, cwd: repoDir,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager",
  });
  const makeWorker = (id, parentId) => {
    const wt = path.join(tmpHome, `wt-${tag}-${id}`);
    fs.mkdirSync(wt, { recursive: true });
    const taskId = `T-${id}`;
    db.insertTask({ id: taskId, projectId: P, title: id, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const br = `loom/${taskId}`;
    git(repoDir, "branch", br);
    db.insertSession({
      id, projectId: P, agentId, engineSessionId: null, title: null, cwd: wt, processState: "live", resumability: "resumable",
      busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: parentId,
      taskId, branch: br, worktreePath: wt,
    });
    host.spawn({ sessionId: id, cwd: wt, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
    host.deliverHook(id, { hook_event_name: "SessionStart", session_id: `eng-${id}` });
    writeFakeTranscript(wt, `eng-${id}`);
    db.incrementTurnSeq(id);
    return id;
  };
  return { db, host, sessions, wakes, insertManager, makeWorker };
}
const wakeAndReady = async (h, id, minutes = 11) => {
  await h.wakes.tick(new Date(Date.now() + minutes * 60000));
  h.host.markReady(id);
  await new Promise((r) => setTimeout(r, 400));
};
/** The write chunk(s) carrying `needle`, joined. */
const carrying = (id, needle) => (writes.get(id) ?? []).filter((w) => w.includes(needle)).join("");
const TAG = "[loom:possible-duplicate";
/** A durable queued row exactly as a message HELD on a live pty leaves it (no `neverWritten`): write-ambiguous. */
const appendHeldRow = (h, workerId, mgrId, msgId, text) => h.db.appendEvent({
  id: `ev-${msgId}`, ts: new Date().toISOString(), managerSessionId: mgrId, workerSessionId: workerId, taskId: null,
  kind: "session_message_queued", detail: { msgId, text, sender: mgrId, kind: "agent", rootMsgId: msgId, chainDepth: 0 },
});

try {
  // (1) parked -> message -> unpark: ONE delivery, NOT tagged; row carries the never-written stamp.
  {
    const h = makeHarness();
    h.insertManager("m1"); h.makeWorker("w1", "m1");
    h.sessions.parkWorker("m1", "w1", { minutes: 10 });
    const res = h.sessions.messageWorker("m1", "w1", "OWNER-ORDER-ONE");
    check("(1) parked/queued", res.reason === "parked" && res.queued === true);
    const row = h.db.listUnresolvedQueuedMessagesForWorker("w1")[0];
    check("(1) the durable row is stamped neverWritten", row?.detail?.neverWritten === true);
    await wakeAndReady(h, "w1");
    const w = carrying("w1", "OWNER-ORDER-ONE");
    check("(1) delivered exactly once", (w.match(/OWNER-ORDER-ONE/g) ?? []).length === 1);
    check("(1) NOT possible-duplicate tagged", !w.includes(TAG));
    check("(1) the redrive attempt is recorded durably", h.db.hasQueuedMessageRedriveAttempt(res.msgId) === true);
  }

  // (2) NEGATIVE CONTROL: a write-ambiguous row (held on a live pty, no stamp) is still tagged on redrive.
  {
    const h = makeHarness();
    h.insertManager("m2"); h.makeWorker("w2", "m2");
    h.sessions.parkWorker("m2", "w2", { minutes: 10 });
    appendHeldRow(h, "w2", "m2", "held-2", "AMBIGUOUS-TWO");
    await wakeAndReady(h, "w2");
    const w = carrying("w2", "AMBIGUOUS-TWO");
    check("(2) ambiguous row delivered once", (w.match(/AMBIGUOUS-TWO/g) ?? []).length === 1);
    check("(2) ambiguous row IS possible-duplicate tagged", w.includes(TAG));
    check("(2) no redrive-attempt marker for an unstamped row", h.db.hasQueuedMessageRedriveAttempt("held-2") === false);
  }

  // (3) one redrive carrying both kinds: stamped row plain, unstamped row tagged.
  {
    const h = makeHarness();
    h.insertManager("m3"); h.makeWorker("w3", "m3");
    h.sessions.parkWorker("m3", "w3", { minutes: 10 });
    h.sessions.messageWorker("m3", "w3", "NEVER-WRITTEN-THREE");
    appendHeldRow(h, "w3", "m3", "held-3", "AMBIGUOUS-THREE");
    await wakeAndReady(h, "w3");
    const all = (writes.get("w3") ?? []).join("");
    check("(3) both delivered once", (all.match(/NEVER-WRITTEN-THREE/g) ?? []).length === 1 && (all.match(/AMBIGUOUS-THREE/g) ?? []).length === 1);
    // Same sender => one coalesced write, so judge by position: the tag must sit between the two bodies.
    const iNever = all.indexOf("NEVER-WRITTEN-THREE"), iTag = all.indexOf(TAG), iAmb = all.indexOf("AMBIGUOUS-THREE");
    check("(3) exactly one tag, and the stamped row is not under it", all.split(TAG).length === 2 && iNever < iTag);
    check("(3) unstamped row tagged (tag directly precedes its body)", iTag < iAmb && !all.slice(iTag, iAmb).includes("NEVER-WRITTEN"));
  }

  // (4) a stamped row whose redrive was ALREADY attempted once (crash after the write, before the delivered marker) is tagged.
  {
    const h = makeHarness();
    h.insertManager("m4"); h.makeWorker("w4", "m4");
    h.sessions.parkWorker("m4", "w4", { minutes: 10 });
    const res = h.sessions.messageWorker("m4", "w4", "REATTEMPT-FOUR");
    h.db.appendEvent({
      id: "ev-attempt-4", ts: new Date().toISOString(), managerSessionId: "m4", workerSessionId: "w4", taskId: null,
      kind: "session_message_redrive_attempted", detail: { msgId: res.msgId },
    });
    await wakeAndReady(h, "w4");
    const w = carrying("w4", "REATTEMPT-FOUR");
    check("(4) re-attempted stamped row delivered once and tagged", (w.match(/REATTEMPT-FOUR/g) ?? []).length === 1 && w.includes(TAG));
  }

  // (5) stamped across a DAEMON RESTART: the new daemon's first redrive is plain.
  {
    const h = makeHarness();
    h.insertManager("m5"); h.makeWorker("w5", "m5");
    h.sessions.parkWorker("m5", "w5", { minutes: 10 });
    h.sessions.messageWorker("m5", "w5", "RESTART-FIVE");
    let s2;
    const host2 = new TestPtyHost({
      onEngineSessionId(id, eng) { h.db.setEngineSessionId(id, eng); }, onContextStats() {}, onRateLimited() {},
      onBusy(id, busy) { s2.handleBusyEdge(id, busy); },
      onExit(id) { h.db.setProcessState(id, "exited"); h.db.setBusy(id, false); const e = h.db.getSession(id); if (e) s2.archiveOnExit(e); },
    });
    s2 = new SessionService(h.db, host2, new OrchestrationControl());
    const wakes2 = new WakeService({ db: h.db, pty: host2, resume: (id) => s2.resumeForWake(id), enqueueDurable: (id, text, ctx) => s2.enqueueSystemNudge(id, text, ctx) });
    await wakes2.tick(new Date(Date.now() + 11 * 60000));
    host2.markReady("w5");
    await new Promise((r) => setTimeout(r, 400));
    const w = carrying("w5", "RESTART-FIVE");
    check("(5) after restart: delivered once, untagged", (w.match(/RESTART-FIVE/g) ?? []).length === 1 && !w.includes(TAG));
  }
} catch (e) {
  console.error("UNEXPECTED", e);
  failures++;
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
process.exit(failures === 0 ? 0 : 1);

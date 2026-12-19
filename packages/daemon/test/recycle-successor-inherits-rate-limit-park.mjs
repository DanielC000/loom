import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card be7cda6f: a WORKER or PLATFORM LEAD recycle successor inherits its predecessor's usage-cap park, starts
// held, and its handoff kickoff is delivered EXACTLY ONCE after the lift (198fcd14 did this for a manager).
//
// Hermetic: REAL Db + SessionService + a REAL PtyHost over the seam fixture (fake pty, no claude), a real temp git
// repo/worktree, the REAL RateLimitWatcher. The predecessor's exit handler mirrors index.ts (it clears the park
// columns, which is why the worker park must be snapshotted BEFORE the stop). No daemon, no network.
//   (W1) worker recycle while parked: the successor ROW carries until/deadline/lastError, starts held, the handoff is
//        queued (not written into the cap), the lift delivers it once with no replay of the killed turn.
//   (W2) worker recycle while NOT parked: no park on the successor, unheld, handoff delivered once as before.
//   (W3) premise: the predecessor row's park is already cleared when the recycle returns (so a post-stop read finds nothing).
//   (L1) Platform Lead recycle while parked: same as W1.   (L2) unparked Lead: unchanged.
//   (W4/L3/M1) the successor carries the CAP INSTANT (all three recycle paths, the manager one too): its lift clears the
//        global usage latch at the reset; recapCount/lastResumedAt/bailed are not carried and the loop-breaker cannot misfire.
//   (W5) the resume-at is already past at recycle: held at start, lifted before ready, the handoff delivered once.
//   (F1-F3) a pre-spawn throw leaves NO parked failed successor, for a worker, a Lead and a manager.
// NOT covered: the real StopFailure hook path (the durable park is stamped directly, as worker_spawn's deferral does),
// a real engine, a codex successor (codex has no park detector; recorded in the decision record, not scanned here).
// Run: 1) build, 2) node test/recycle-successor-inherits-rate-limit-park.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-rsirp-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_DEV = "1"; // the generic Platform Lead recycle path (same pin as platform-lead-recycle.mjs)
process.env.LOOM_FIRST_TURN_STALE_MS = "300"; // heal the spawn-time optimistic busy quickly (read at host.js import)
process.env.LOOM_RECYCLE_SUCCESSOR_SETTLE_FLUSH_DELAY_MS = "50";
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { recordClaudeRateLimit, clearClaudeRateLimit, readClaudeUsageState } = await import("../dist/orchestration/usage-awareness.js");
const { stepLoopBreaker } = await import("../dist/orchestration/usage-limit.js");

const repo = path.join(os.tmpdir(), `loom-rsirp-repo-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# probe\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=ws@loom -c user.name=ws");

const fakes = new Map(); // sessionId -> fake pty
class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.n = 0; }
  createPty(opts) {
    const writes = [];
    const fake = { ...super.createPty(opts), pid: 7200 + ++this.n, write: (d) => writes.push(d), writes };
    fakes.set(opts.sessionId, fake);
    return fake;
  }
}
const quiet = (fn) => { const l = console.log; const w = console.warn; const e = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {}; try { return fn(); } finally { console.log = l; console.warn = w; console.error = e; } };
const quietAsync = async (fn) => { const l = console.log; const w = console.warn; const e = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; console.error = e; } };
const written = (id) => (fakes.get(id)?.writes ?? []).join("");
const countIn = (id, marker) => written(id).split(marker).length - 1;

const now = new Date().toISOString();
const db = new Db();
const host = new SeamHost({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  // index.ts's exit handler: an exited session never auto-resumes, so its park columns are cleared.
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); db.clearRateLimit(id); db.clearRateLimitLoopBreakerState(id); db.setRateLimitBailedAt(id, null); },
  onFreshLive: (id) => { db.setRateLimitBailedAt(id, null); },
  isRateLimitParkedAtStart: (id) => db.isRateLimitParked(id), // index.ts's wiring
});
const svc = new SessionService(db, host, new OrchestrationControl());
db.insertProject({ id: "pW", name: "W", repoPath: repo, vaultPath: repo, config: { permission: { startupModeCycles: 0 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pW", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pW", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
db.insertProject({ id: "pHome", name: "Loom Platform", repoPath: repo, vaultPath: repo, config: { permission: { startupModeCycles: 0 } }, createdAt: now, archivedAt: null, reserved: true });
db.insertAgent({ id: "agentLead", projectId: "pHome", name: "Platform", startupPrompt: "LEAD WARMUP", position: 0, profileId: null });

const readyUp = (id) => { host.deliverHook(id, { hook_event_name: "SessionStart" }); host.markMcpSeen(id); };
const spawnLive = (id, role) => {
  quiet(() => host.spawn({ sessionId: id, cwd: db.getSession(id).cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    resumeId: `engine-${id}`, role, browserTesting: false, documentConversion: false, capabilities: [], restrictedTools: false, skills: null }));
  quiet(() => readyUp(id));
};
// A usage-cap park the way worker_spawn's deferral stamps it: durable row + the in-memory hold, plus the StopFailure shape
// (a cap-killed turn) so a wrongly-replayed predecessor prompt would show.
// `untilOffsetMs` places the resume-at relative to now (default +5h; negative = already past at recycle time).
// `withLatch` also arms the global usage latch the way a real cap does: the SAME instant stamps both the session's
// cap instant (the loop-breaker row's lastCapAt) and the latch's lastRateLimitAt, with a known reset +5h.
const parkLive = (id, { untilOffsetMs = 5 * 3600_000, withLatch = false } = {}) => {
  const capNow = new Date();
  const until = new Date(capNow.getTime() + untilOffsetMs).toISOString();
  if (withLatch) recordClaudeRateLimit(Math.floor((capNow.getTime() + 5 * 3600_000) / 1000), capNow);
  db.setRateLimitedUntil(id, until, `usage limit hit — resumes ${until}`);
  db.armRateLimitDeadline(id, new Date(capNow.getTime() + 6 * 3600_000).toISOString(), until, 30 * 60_000);
  db.setRateLimitLoopBreakerState(id, capNow.toISOString(), 0);
  host.holdForRateLimit(id);
  host.live.get(id).rateLimitKilledTurn = true;
};
const pastReset = () => new Date(Date.now() + 8 * 3600_000);
const insideWindowLift = () => new Date(Date.now() + 5.5 * 3600_000); // past the +5h reset, inside the 6h recency window of the cap
const healBusy = (id) => waitUntil(() => { quiet(() => host.reconcile()); return host.isBusy(id) === false; }, { timeoutMs: 20_000, label: `${id}: optimistic busy healed while held` });

try {
  // ============ worker ============
  const mkWorker = async (suffix) => {
    const taskId = `task-${suffix}`;
    db.insertTask({ id: taskId, projectId: "pW", title: `t ${suffix}`, body: "", columnKey: "in_progress", position: 1, priority: "p2", createdAt: now, updatedAt: now });
    const { worktreePath, branch } = await createWorktree(repo, "pW", taskId);
    const mgr = `mgr-${suffix}`; const wid = `wk-${suffix}`;
    db.insertSession({ id: mgr, projectId: "pW", agentId: "agentMgr", engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    db.insertSession({ id: wid, projectId: "pW", agentId: "agentDev", engineSessionId: `eng-${wid}`, title: null, cwd: worktreePath, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null,
      role: "worker", parentSessionId: mgr, taskId, worktreePath, branch });
    spawnLive(wid, "worker");
    return { mgr, wid };
  };

  // (W1) parked worker predecessor
  {
    const { mgr, wid } = await mkWorker("w1");
    // A real predecessor turn, so "never replayed" is falsifiable: lastPrompt holds it and the cap "killed" it.
    quiet(() => host.enqueueStdin(wid, "PRED-PROMPT-W1", "system", undefined, undefined, "agent"));
    parkLive(wid);
    const pred = db.getSession(wid);
    check("(W1) premise: the predecessor has a real last prompt that the cap killed", host.live.get(wid).lastPrompt?.includes("PRED-PROMPT-W1") === true && countIn(wid, "PRED-PROMPT-W1") >= 1);
    check("(W1) premise: the predecessor is parked and held",pred.rateLimitedUntil != null && pred.rateLimitDeadline != null && host.live.get(wid).rateLimited === true && host.live.get(wid).rateLimitKilledTurn === true);
    const succ = await quietAsync(() => svc.recycleWorker(mgr, wid, "HANDOFF-W1"));
    const srow = db.getSession(succ.id);
    check("(W3) premise: the predecessor's park is already cleared by its exit (a post-stop read would find nothing)", db.getSession(wid).rateLimitedUntil === null && db.getSession(wid).rateLimitDeadline === null);
    check("(W1) the successor ROW inherits rate_limited_until", srow.rateLimitedUntil === pred.rateLimitedUntil && srow.rateLimitedUntil != null);
    check("(W1) the successor ROW inherits the give-up deadline", srow.rateLimitDeadline === pred.rateLimitDeadline && srow.rateLimitDeadline != null);
    check("(W1) the successor ROW inherits the banner", srow.lastError === pred.lastError && srow.lastError != null);
    check("(W1) the successor starts held, with its own kickoff pending and no killed turn", host.live.get(succ.id).rateLimited === true && host.live.get(succ.id).kickoffPending != null && host.live.get(succ.id).rateLimitKilledTurn === false);
    quiet(() => readyUp(succ.id));
    await waitUntil(() => host.getPending(succ.id).some((t) => t.includes("HANDOFF-W1")), { timeoutMs: 40_000, label: "(W1) the handoff is queued while held" });
    await healBusy(succ.id);
    check("(W1) the handoff is NOT written into the cap while held", countIn(succ.id, "HANDOFF-W1") === 0);
    check("(W1) the watcher can see the successor (live + deadline-armed)", db.listRateLimitEpisodes().some((s) => s.id === succ.id));
    quiet(() => new RateLimitWatcher({ db, pty: host, capQueue: svc }).tick(pastReset()));
    check("(W1) the watcher lifts the successor's hold and clears its park", host.live.get(succ.id).rateLimited === false && db.getSession(succ.id).rateLimitedUntil === null);
    await waitUntil(() => countIn(succ.id, "HANDOFF-W1") >= 1, { timeoutMs: 20_000, label: "(W1) the handoff is written after the lift" });
    check("(W1) EXACTLY ONE delivery, nothing left queued, the predecessor's prompt never replayed", countIn(succ.id, "HANDOFF-W1") === 1 && !host.getPending(succ.id).some((t) => t.includes("HANDOFF-W1")) && countIn(succ.id, "PRED-PROMPT-W1") === 0);
    check("(W1) the loop-breaker counters and bailed marker are NOT copied", db.getSession(succ.id).rateLimitBailedAt == null && (db.getRateLimitLoopBreakerState(succ.id)?.recapCount ?? 0) === 0);
  }

  // (W2) unparked worker predecessor: byte-identical to today
  {
    const { mgr, wid } = await mkWorker("w2");
    const succ = await quietAsync(() => svc.recycleWorker(mgr, wid, "HANDOFF-W2"));
    const srow = db.getSession(succ.id);
    check("(W2) no park on the successor row", srow.rateLimitedUntil == null && srow.rateLimitDeadline == null && srow.lastError == null);
    check("(W2) the successor starts unheld", host.live.get(succ.id).rateLimited === false);
    quiet(() => readyUp(succ.id));
    await waitUntil(() => countIn(succ.id, "HANDOFF-W2") >= 1, { timeoutMs: 45_000, label: "(W2) the handoff is delivered with no lift" });
    check("(W2) delivered exactly once", countIn(succ.id, "HANDOFF-W2") === 1);
  }

  // ============ platform lead ============
  const mkLead = (suffix) => {
    const id = `lead-${suffix}`;
    db.insertSession({ id, projectId: "pHome", agentId: "agentLead", engineSessionId: `eng-${id}`, title: null, cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "platform" });
    spawnLive(id, "platform");
    return id;
  };

  // (L1) parked Lead predecessor
  {
    const lid = mkLead("l1");
    parkLive(lid);
    const pred = db.getSession(lid);
    check("(L1) premise: the Lead predecessor is parked and held", pred.rateLimitedUntil != null && host.live.get(lid).rateLimited === true);
    const succ = await quietAsync(() => svc.recyclePlatformLead(lid, "HANDOFF-L1"));
    const srow = db.getSession(succ.id);
    check("(L1) the successor ROW inherits until, deadline and banner", srow.rateLimitedUntil === pred.rateLimitedUntil && srow.rateLimitDeadline === pred.rateLimitDeadline && srow.lastError === pred.lastError && srow.rateLimitedUntil != null && srow.rateLimitDeadline != null);
    check("(L1) the successor starts held, kickoff pending, no killed turn", host.live.get(succ.id).rateLimited === true && host.live.get(succ.id).kickoffPending != null && host.live.get(succ.id).rateLimitKilledTurn === false);
    quiet(() => readyUp(succ.id));
    await waitUntil(() => host.getPending(succ.id).some((t) => t.includes("HANDOFF-L1")), { timeoutMs: 40_000, label: "(L1) the handoff is queued while held" });
    await healBusy(succ.id);
    check("(L1) the handoff is NOT written into the cap while held", countIn(succ.id, "HANDOFF-L1") === 0);
    check("(L1) the watcher can see the successor", db.listRateLimitEpisodes().some((s) => s.id === succ.id));
    quiet(() => new RateLimitWatcher({ db, pty: host, capQueue: svc }).tick(pastReset()));
    check("(L1) the watcher lifts the hold and clears the park", host.live.get(succ.id).rateLimited === false && db.getSession(succ.id).rateLimitedUntil === null);
    await waitUntil(() => countIn(succ.id, "HANDOFF-L1") >= 1, { timeoutMs: 20_000, label: "(L1) the handoff is written after the lift" });
    check("(L1) EXACTLY ONE delivery, nothing left queued", countIn(succ.id, "HANDOFF-L1") === 1 && !host.getPending(succ.id).some((t) => t.includes("HANDOFF-L1")));
  }

  // (L2) unparked Lead predecessor: unchanged
  {
    const lid = mkLead("l2");
    const succ = await quietAsync(() => svc.recyclePlatformLead(lid, "HANDOFF-L2"));
    const srow = db.getSession(succ.id);
    check("(L2) no park on the successor row and it starts unheld", srow.rateLimitedUntil == null && srow.rateLimitDeadline == null && host.live.get(succ.id).rateLimited === false);
    quiet(() => readyUp(succ.id));
    await waitUntil(() => countIn(succ.id, "HANDOFF-L2") >= 1, { timeoutMs: 45_000, label: "(L2) the handoff is delivered with no lift" });
    check("(L2) delivered exactly once", countIn(succ.id, "HANDOFF-L2") === 1);
  }

  // ============ cap instant: the successor's lift clears the global usage latch at the reset (all three recycle paths) ============
  // The latch has a known reset (+5h). The lift is inside the 6h recency window of the cap (+5.5h): the watcher keeps the latch
  // ("window-ahead") for a session with an UNKNOWN cap instant, and clears it only when the successor carries the predecessor's.
  const mkManager = (suffix) => {
    const id = `mgr-live-${suffix}`;
    db.insertSession({ id, projectId: "pW", agentId: "agentMgr", engineSessionId: `eng-${id}`, title: null, cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    spawnLive(id, "manager");
    return id;
  };
  const latchCase = async (label, makePredecessor, recycle) => {
    clearClaudeRateLimit();
    const pid = await makePredecessor();
    parkLive(pid, { withLatch: true });
    const predCap = db.getRateLimitLoopBreakerState(pid).lastCapAt;
    const succ = await quietAsync(() => recycle(pid));
    const sstate = db.getRateLimitLoopBreakerState(succ.id);
    check(`(${label}) the successor carries the predecessor's CAP INSTANT`, predCap != null && sstate.lastCapAt === predCap);
    check(`(${label}) recapCount, lastResumedAt and the bailed marker are NOT carried`, sstate.recapCount === 0 && sstate.lastResumedAt == null && db.getSession(succ.id).rateLimitBailedAt == null);
    check(`(${label}) the loop-breaker cannot misfire: its next cap on the successor is not 'quick' (no lastResumedAt)`, stepLoopBreaker(sstate, sstate.lastResumedAt, new Date()).tripped === false);
    check(`(${label}) premise: the global latch is armed with a known reset`, readClaudeUsageState().lastRateLimitAt != null);
    quiet(() => new RateLimitWatcher({ db, pty: host, capQueue: svc }).tick(insideWindowLift()));
    check(`(${label}) the successor's lift clears the usage latch at the reset (not window-ahead / park-instant-unknown)`, readClaudeUsageState().lastRateLimitAt == null && host.live.get(succ.id).rateLimited === false);
    return succ;
  };
  await latchCase("W4", async () => (await mkWorker("w4")).wid, (wid) => svc.recycleWorker(db.getSession(wid).parentSessionId, wid, "HANDOFF-W4"));
  await latchCase("L3", async () => mkLead("l3"), (lid) => svc.recyclePlatformLead(lid, "HANDOFF-L3"));
  await latchCase("M1", async () => mkManager("m1"), (mid) => svc.recycleManager(mid, "HANDOFF-M1"));

  // ============ (W5) the resume-at is already PAST at recycle time: the successor still starts held, is lifted before ready, handoff once ============
  {
    clearClaudeRateLimit();
    const { mgr, wid } = await mkWorker("w5");
    parkLive(wid, { untilOffsetMs: -60_000 });
    const succ = await quietAsync(() => svc.recycleWorker(mgr, wid, "HANDOFF-W5"));
    check("(W5) the successor row carries the past resume-at and starts held", db.getSession(succ.id).rateLimitedUntil != null && host.live.get(succ.id).rateLimited === true);
    quiet(() => new RateLimitWatcher({ db, pty: host, capQueue: svc }).tick(new Date()));
    check("(W5) the watcher lifts it before the pty is ready; nothing is written yet", host.live.get(succ.id).rateLimited === false && host.live.get(succ.id).ready === false && countIn(succ.id, "HANDOFF-W5") === 0);
    quiet(() => readyUp(succ.id));
    await waitUntil(() => countIn(succ.id, "HANDOFF-W5") >= 1, { timeoutMs: 45_000, label: "(W5) the handoff is delivered once ready" });
    check("(W5) delivered exactly once, nothing left queued", countIn(succ.id, "HANDOFF-W5") === 1 && !host.getPending(succ.id).some((t) => t.includes("HANDOFF-W5")));
  }

  // ============ (F) a pre-spawn throw: the failed successor must not stay parked (every role; reconcileFailedSpawn clears it) ============
  {
    const throwOnce = () => { const real = host.spawn; host.spawn = () => { host.spawn = real; throw new Error("boom-injected"); }; };
    const failedRow = (parent, notIds) => db.listChildSessions(parent).find((s) => !notIds.includes(s.id));
    const parked = (s) => s && (s.rateLimitedUntil != null || s.rateLimitDeadline != null);
    clearClaudeRateLimit();
    const { mgr, wid } = await mkWorker("f1");
    parkLive(wid, { withLatch: true });
    throwOnce();
    const werr = await quietAsync(() => svc.recycleWorker(mgr, wid, "HANDOFF-F1").then(() => null, (e) => e));
    const wrow = failedRow(mgr, [wid]);
    check("(F1) premise: the worker recycle failed pre-spawn and left a failed successor row", werr?.message === "boom-injected" && !!wrow && wrow.processState === "exited");
    check("(F1) the failed worker successor is NOT parked and carries no cap instant", !parked(wrow) && db.getRateLimitLoopBreakerState(wrow.id).lastCapAt == null);

    const lid = mkLead("f2");
    parkLive(lid, { withLatch: true });
    throwOnce();
    const lerr = await quietAsync(() => svc.recyclePlatformLead(lid, "HANDOFF-F2").then(() => null, (e) => e));
    check("(F2) premise: the Lead recycle failed pre-spawn", lerr?.message === "boom-injected");
    const failedByError = (agentId, notId) => { const r = db.db.prepare("SELECT id FROM sessions WHERE agent_id = ? AND id <> ? AND last_error LIKE ?").get(agentId, notId, "%boom-injected%"); return r ? db.getSession(r.id) : undefined; }; // the failed successor is archived, so listSessions hides it
    const lfail = failedByError("agentLead", lid);
    check("(F2) the failed Lead successor is archived (the premise for 'no parked archived row')", !!lfail && lfail.archivedAt != null);
    check("(F2) the failed Lead successor is NOT parked and carries no cap instant", !!lfail && !parked(lfail) && db.getRateLimitLoopBreakerState(lfail.id).lastCapAt == null);

    const mid = mkManager("f3");
    parkLive(mid, { withLatch: true });
    throwOnce();
    const merr = await quietAsync(() => svc.recycleManager(mid, "HANDOFF-F3").then(() => null, (e) => e));
    const mfail = failedByError("agentMgr", mid);
    check("(F3) premise: the manager recycle failed pre-spawn", merr?.message === "boom-injected");
    check("(F3) the failed manager successor is NOT parked and carries no cap instant", !!mfail && !parked(mfail) && db.getRateLimitLoopBreakerState(mfail.id).lastCapAt == null);
  }
} finally {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

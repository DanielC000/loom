import { requireHermeticEnv } from "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// MCP connect check (card 80c113f7) — a live claude session whose mounted Loom MCP server never completed
// its `initialize` handshake (the engine's 30s connect timeout, which it never retries) must be classified
// `connect-failed`, DISTINCT from the mcp-silence watchdog (which needs a router that WAS seen and then went
// quiet), recovered ONCE (a worker is recycled once per task; a manager/Lead gets a durable notice), and
// never judged from a stale clock. NO claude: IdleWatcher takes an injected pty slice, so this drives tick()
// directly against a recording stub on a deterministic clock with a hermetic temp DB, and drives
// SessionService.handleMcpConnectFailed with a minimal `this` (its recycle-once/escalate logic is pure given
// getMeta/setMeta/recycleWorker/enqueueSystemNudge).
import os from "node:os";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("mcp-connect-failed-watcher-");
requireHermeticEnv();
const { Db } = await import("../dist/db.js");
const { IdleWatcher, MCP_CONNECT_FAILED_AFTER_MS, MCP_SILENCE_LAG_MULTIPLIER } = await import("../dist/orchestration/idle-watcher.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { mountedFirstPartyRouters } = await import("../dist/pty/tool-attribution.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const NOW = new Date("2026-12-22T12:00:00.000Z").getTime();
const INTERVAL_MS = 60_000;
const minutesAgo = (m) => new Date(NOW - m * 60_000).toISOString();

function makeEnv() {
  const dbFile = path.join(os.tmpdir(), `loom-mcpconnfail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  const db = new Db(dbFile);
  const projId = `ip-${Math.random().toString(36).slice(2, 8)}`;
  const agentId = `it-${Math.random().toString(36).slice(2, 8)}`;
  db.insertProject({ id: projId, name: "ConnFail", repoPath: projId, vaultPath: projId, config: {}, createdAt: new Date(NOW).toISOString(), archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "x", position: 0 });
  const alive = new Set();
  /** sessionId -> the getMcpConnectCheck result (or null) */
  const checks = new Map();
  const handled = [];
  const pty = {
    isAlive: (id) => alive.has(id),
    enqueueStdin: () => ({ delivered: true }),
    getMcpConnectCheck: (id) => checks.get(id) ?? null,
  };
  const watcher = new IdleWatcher({
    db, pty, control: new OrchestrationControl(), recycleRatio: 0.8, intervalMs: INTERVAL_MS,
    notifyIdleWorker: () => {}, isWorkerStranded: () => true,
    handleMcpConnectFailed: (a) => { handled.push(a); return { action: a.role === "worker" ? "resumed" : "noticed" }; },
  });
  return { db, projId, agentId, alive, checks, handled, watcher };
}
function seed(e, id, role, parentId = null, taskId = null) {
  e.db.insertSession({
    id, projectId: e.projId, agentId: e.agentId, engineSessionId: "eng-" + id, title: null, cwd: e.projId,
    processState: "live", resumability: "resumable", busy: false,
    createdAt: minutesAgo(5), lastActivity: minutesAgo(1), lastError: null, role,
    ...(parentId ? { parentSessionId: parentId } : {}), ...(taskId ? { taskId } : {}),
  });
  e.alive.add(id);
}
/** A claude check whose engine became ready `sinceReadyMs` before NOW. */
const claudeCheck = (sinceReadyMs, { mounted = ["task", "orchestration"], seen = ["task", "orchestration"], completed = ["orchestration"], generation = 1111 } = {}) => ({
  judgeable: true, generation, anchorAt: NOW - sinceReadyMs, mountedRouters: mounted, seenRouters: seen, initCompletedRouters: completed,
});
const connectFailedEvents = (e, sid) => e.db.listEventsForSession(sid).filter((ev) => ev.kind === "mcp_silence_detected" && ev.detail?.shape === "connect-failed");
const settle = () => new Promise((r) => setImmediate(r)).then(() => new Promise((r) => setImmediate(r)));

// ---- (0) pure: only first-party HTTP mounts are judged; stdio / third-party http are not ----
{
  const mounted = mountedFirstPartyRouters({
    "loom-tasks": { type: "http", url: "http://x/mcp/S" }, "loom-orchestration": { type: "http", url: "http://x/mcp-orch/S" },
    playwright: { type: "stdio", command: "node" }, markitdown: { type: "stdio", command: "m" },
    codescape: { type: "http", url: "http://x/cs" }, "loom-fake": { type: "http", url: "http://x/y" },
  });
  check(`(0) only the mounted first-party HTTP routers are judged (got ${JSON.stringify(mounted)})`, JSON.stringify(mounted) === JSON.stringify(["task", "orchestration"]));
  check("(0) a first-party id mounted as stdio is NOT judged (negative control)", mountedFirstPartyRouters({ "loom-tasks": { type: "stdio" } }).length === 0);
}

// ---- (1) DoD: the tasks handshake is delayed past the engine's connect timeout -> connect-failed, NOT mcp-silence ----
{
  const e = makeEnv();
  seed(e, "mgr1", "manager");
  // The daemon DID eventually see loom-tasks (a late dispatch after the engine gave up) but never answered
  // initialize in full; loom-orchestration completed. mcpRouterSeenAt alone would call this healthy.
  e.checks.set("mgr1", claudeCheck(MCP_CONNECT_FAILED_AFTER_MS + 5_000, { seen: ["task", "orchestration"], completed: ["orchestration"] }));
  e.watcher.tick(new Date(NOW));
  await settle();
  check("(1) handleMcpConnectFailed called exactly once", e.handled.length === 1);
  check("(1) it names ONLY the failed server (loom-tasks), not the healthy one", JSON.stringify(e.handled[0]?.missingServers) === JSON.stringify(["loom-tasks"]));
  check("(1) loom-tasks was seen late, so it is NOT reported as unreached", e.handled[0]?.unreachedServers.length === 0);
  const evs = connectFailedEvents(e, "mgr1");
  check("(1) one durable mcp_silence_detected event with shape=connect-failed", evs.length === 1);
  check("(1) the mcp-silence classifier produced NO silence-shaped event for it", e.db.listEventsForSession("mgr1").filter((ev) => ev.kind === "mcp_silence_detected" && ev.detail?.shape !== "connect-failed").length === 0);
  check("(1) the event records the action taken", evs[0]?.detail?.action === "noticed");
  // never loop: further ticks (and a fresh watcher on the same DB = a daemon restart) do nothing for the same generation
  e.watcher.tick(new Date(NOW + INTERVAL_MS)); e.watcher.tick(new Date(NOW + 2 * INTERVAL_MS)); await settle();
  check("(1) later ticks never re-fire for the same spawn generation", e.handled.length === 1 && connectFailedEvents(e, "mgr1").length === 1);
  const w2 = new IdleWatcher({ db: e.db, pty: { isAlive: (id) => e.alive.has(id), enqueueStdin: () => ({ delivered: true }), getMcpConnectCheck: (id) => e.checks.get(id) ?? null }, control: new OrchestrationControl(), recycleRatio: 0.8, intervalMs: INTERVAL_MS, notifyIdleWorker: () => {}, isWorkerStranded: () => true, handleMcpConnectFailed: (a) => { e.handled.push(a); return { action: "noticed" }; } });
  w2.tick(new Date(NOW + 3 * INTERVAL_MS)); await settle();
  check("(1) the claim is DURABLE: a fresh watcher on the same DB (daemon restart) does not re-fire", e.handled.length === 1);
  // a NEW spawn (new generation) failing again is a new episode
  e.checks.set("mgr1", claudeCheck(MCP_CONNECT_FAILED_AFTER_MS + 5_000, { generation: 2222, seen: [], completed: [] }));
  w2.tick(new Date(NOW + 4 * INTERVAL_MS)); await settle();
  check("(1) a respawn (new generation) that fails again is judged again", e.handled.length === 2 && e.handled[1].unreachedServers.length === 2);
}

// ---- (2) a mounted router that IS answered within T is never connect-failed (negative control family) ----
{
  const e = makeEnv();
  seed(e, "mgr2", "manager");
  e.checks.set("mgr2", claudeCheck(10 * MCP_CONNECT_FAILED_AFTER_MS, { completed: ["task", "orchestration"] }));
  e.watcher.tick(new Date(NOW)); await settle();
  check("(2) every mounted router answered -> not judged, however long ago ready", e.handled.length === 0);
  // not yet T after readiness (a slow boot must not be judged from spawn)
  const t2 = NOW + INTERVAL_MS; // anchors below are RELATIVE TO THIS TICK, not to NOW
  e.checks.set("mgr2", { ...claudeCheck(0, { completed: [] }), anchorAt: t2 - (MCP_CONNECT_FAILED_AFTER_MS - 10_000) });
  e.watcher.tick(new Date(t2)); await settle();
  check("(2) a router with no answer yet but still INSIDE the window after readiness is not judged", e.handled.length === 0);
  // the same state one second past the window IS judged (proves the check above could fail)
  const t3 = NOW + 2 * INTERVAL_MS;
  e.checks.set("mgr2", { ...claudeCheck(0, { completed: [] }), anchorAt: t3 - (MCP_CONNECT_FAILED_AFTER_MS + 1_000) });
  e.watcher.tick(new Date(t3)); await settle();
  check("(2) positive control: the identical state just past the window IS judged", e.handled.length === 1);
}

// ---- (3) never judged: not ready yet (anchor null), codex, no check, no mounts ----
{
  const e = makeEnv();
  seed(e, "m-null", "manager"); seed(e, "m-codex", "manager"); seed(e, "m-none", "manager"); seed(e, "m-nomount", "manager");
  e.checks.set("m-null", { ...claudeCheck(0, { completed: [] }), anchorAt: null });
  e.checks.set("m-codex", { ...claudeCheck(10 * MCP_CONNECT_FAILED_AFTER_MS, { completed: [] }), judgeable: false });
  e.checks.set("m-nomount", claudeCheck(10 * MCP_CONNECT_FAILED_AFTER_MS, { mounted: [], seen: [], completed: [] }));
  e.watcher.tick(new Date(NOW)); await settle();
  check("(3) not-yet-ready (anchorAt null), codex, no check and no mounted routers are never judged", e.handled.length === 0);
}

// ---- (4) tick lag: no judging inside the post-lag grace window ----
{
  const f = makeEnv();
  seed(f, "mgr4", "manager");
  f.checks.set("mgr4", claudeCheck(0, { completed: [] })); // ready just now: inside the window, not judged
  f.watcher.tick(new Date(NOW));
  // The watcher itself was starved: a huge gap since its last tick, and the engine is now long past the window.
  const lagged = NOW + (MCP_SILENCE_LAG_MULTIPLIER + 2) * INTERVAL_MS;
  f.checks.set("mgr4", { ...claudeCheck(0, { completed: [] }), anchorAt: NOW });
  f.watcher.tick(new Date(lagged)); await settle();
  check("(4) a lagged tick (watcher itself starved) does not judge from its stale clock", f.handled.length === 0);
  // Positive control: the very same state on a NON-lagged tick (grace over) IS judged.
  f.watcher.tick(new Date(lagged + INTERVAL_MS)); await settle();
  check("(4) still inside the post-lag grace window one interval later: not judged", f.handled.length === 0);
  for (let t = lagged + 2 * INTERVAL_MS; t <= lagged + 11 * 60_000; t += INTERVAL_MS) f.watcher.tick(new Date(t)); // ordinary cadence, so no further lag
  await settle();
  check("(4) positive control: once the grace window has passed the same state IS judged", f.handled.length === 1);
}

// ---- (5) SessionService.handleMcpConnectFailed: a tasked worker is stopped and RESUMED IN PLACE once per task; never recycled ----
// A real SessionService prototype (so the private stop/resume/carry helpers are the real code) over a recording stub.
function makeSvc({ exitAfterPolls = 0, hardKillOnly = false, neverDies = false, resumeThrows = null, flushed = [], parentOf = "mgrX", refusal = null, busyPolls = 0, parkOnStop = false, takeoverOnStop = false, rlPark = null, bQueue = [], takeoverDuringBusy = false, switchAfterFlushCalls = 0 } = {}) {
  const metas = new Map();
  const nudges = []; const recycles = []; const leadCalls = []; const events = [];
  const requeued = []; const rl = { snapshotReads: 0, applied: [], cleared: 0, loopCleared: 0 };
  const state = { alive: true, polls: 0, stoppedAt: -1, parked: false, incarnation: { n: 1 }, busyLeft: busyPolls, flushCalls: 0 };
  // One pending queue PER incarnation (a flush resolves to the CURRENT Live by id, exactly like PtyHost.flushPending).
  const queues = new Map([[state.incarnation, flushed]]);
  const takeover = () => { state.incarnation = { n: 2 }; queues.set(state.incarnation, bQueue); }; // a manager worker_resume respawned it: same id, a NEW Live B
  const svc = Object.create(SessionService.prototype);
  svc.strandedCompanionCarry = new Map();
  svc.capDrainHolds = new Set();
  svc.resolveSpawnOwner = (id) => id; // no manager recycle in this stub's world
  svc.control = new OrchestrationControl(); // the in-place resume reads the kill-all count
  svc.mcpResumeStopTiming = { pollMs: 1, gracefulPolls: 12, hardPolls: 6, busyWaitMs: 5_000 };
  svc.db = {
    getMeta: (k) => metas.get(k) ?? null, setMeta: (k, v) => metas.set(k, v),
    getFirstPrompt: () => undefined, // this worker's first prompt was taken long ago: no record
    getSession: (id) => ({ id, role: "worker", parentSessionId: parentOf, taskId: "t", cwd: "c", worktreePath: null, engineSessionId: "e" }),
    isWorkerParked: () => state.parked,
    getRateLimitParkSnapshot: () => (state.stoppedAt >= 0 ? null : rlPark), // the exit handler clears the park, so only a PRE-stop read sees it
    applyRateLimitParkSnapshot: (id, snap) => { rl.applied.push(snap); events.push("park-applied"); },
    clearRateLimit: () => { rl.cleared++; }, clearRateLimitLoopBreakerState: () => { rl.loopCleared++; },
  };
  svc.resumeInPlaceRefusal = () => refusal;
  svc.pty = {
    isAlive: () => {
      if (state.stoppedAt >= 0 && !neverDies && !takeoverOnStop && !(hardKillOnly && !events.includes("stop:hard"))) {
        state.polls++;
        if (state.polls > exitAfterPolls) state.alive = false;
      }
      return state.alive;
    },
    liveIncarnation: () => (state.alive ? state.incarnation : null),
    isBusy: () => { if (state.busyLeft > 0) { state.busyLeft--; events.push("busy-poll"); if (takeoverDuringBusy && state.busyLeft === 0) takeover(); return true; } return false; },
    holdDrain: () => events.push("hold"), releaseDrain: () => events.push("release"),
    flushPending: () => {
      const out = queues.get(state.incarnation).splice(0);
      state.flushCalls++;
      if (switchAfterFlushCalls && state.flushCalls === switchAfterFlushCalls) takeover(); // the manager's resume lands inside this tick's sleep
      return out;
    },
    requeueQueuedMessage: (id, msg) => { requeued.push(msg); events.push("requeue"); },
    stop: (id, mode) => {
      events.push(`stop:${mode}`); if (state.stoppedAt < 0) state.stoppedAt = 0;
      svc.exitHookDrains.push(svc.capDrainHolds.size); // the index.ts exit hook calls maybeDrainCapQueue(parent) here
      if (parkOnStop) state.parked = true;
      if (takeoverOnStop) takeover();
    },
  };
  svc.exitHookDrains = [];
  svc.drainCalls = [];
  svc.maybeDrainCapQueue = async (m) => { svc.drainCalls.push({ m, suppressedAtCall: svc.capDrainHolds.size, resumesAtCall: resumes.length }); };
  const resumes = [];
  svc.resume = (id) => { resumes.push({ id, aliveAtResume: state.alive, events: [...events] }); if (resumeThrows) throw new Error(resumeThrows); events.push("resume"); return { id }; };
  svc.recycleWorker = async (mgr, wid, handoff) => { recycles.push({ mgr, wid, handoff }); return { id: `succ-of-${wid}` }; };
  svc.enqueueSystemNudge = (to, text) => { nudges.push({ to, text }); return { delivered: true }; };
  svc.notifyMcpSilenceLead = (sid, text, opts) => { leadCalls.push({ sid, text, opts }); return { leadNotified: true, leadBoardTaskId: "t-lead" }; };
  const call = (a) => SessionService.prototype.handleMcpConnectFailed.call(svc, a);
  return { svc, metas, nudges, recycles, leadCalls, events, resumes, state, call, requeued, rl };
}
{
  const { metas, nudges, recycles, leadCalls, events, resumes, call } = makeSvc({ exitAfterPolls: 3 });
  const w = { sessionId: "w1", role: "worker", parentSessionId: "mgrX", taskId: "task9", missingServers: ["loom-tasks", "loom-orchestration"], unreachedServers: ["loom-tasks"], staleForMs: 120_000 };
  const r1 = await call(w);
  check("(R1) first connect-failure of a task's worker -> resumed in place", r1.action === "resumed" && resumes.length === 1 && resumes[0].id === "w1");
  check("(R1) the SAME session id is resumed and Loom never recycles it", recycles.length === 0 && resumes.every((r) => r.id === "w1"));
  check("(R1) a graceful stop, never the hard one, when the worker exits in time", events.includes("stop:graceful") && !events.includes("stop:hard"));
  check("(R1) the manager is told ONCE (before the stop), naming the task", nudges.filter((n) => n.to === "mgrX").length === 1 && /task9/.test(nudges[0].text) && /resuming it in place/.test(nudges[0].text));
  check("(R1) the worker gets its own system nudge (not a from-manager frame), naming all missing tool globs", (() => { const n = nudges.find((x) => x.to === "w1"); return !!n && !/from-manager/.test(n.text) && n.text.includes("mcp__loom-tasks__*") && n.text.includes("mcp__loom-orchestration__*") && !/Your predecessor's/.test(n.text); })());
  check("(R1) the marker is the round-2 task key and was claimed", metas.has("mcp-connect-recycled:task9"));
  // R2: slow exit — resume must wait for the exit.
  check("(R2) the resume ran only AFTER the slow exit (pty not alive at resume time)", resumes[0].aliveAtResume === false);
  // R4: a repeat for the same task (a restart between stop and resume / the successor id) never runs it twice.
  const r2 = await call({ ...w, sessionId: "w1-again" });
  check("(R4) the marker is already claimed: a repeat is escalated, never stopped or resumed again", r2.action === "already-handled-escalated" && resumes.length === 1 && events.filter((e) => e.startsWith("stop:")).length === 1 && recycles.length === 0);
  check("(R4) the manager is told Loom is not doing it again", /NOT doing it again/.test(nudges[nudges.length - 1].text));
  const m = await call({ sessionId: "mgr1", role: "manager", parentSessionId: null, taskId: null, missingServers: ["loom-tasks"], unreachedServers: [], staleForMs: 99_000 });
  const toSelf = nudges.filter((n) => n.to === "mgr1");
  check("(5) a manager gets ONE durable notice in its own pty naming the missing server", m.action === "noticed" && toSelf.length === 1 && toSelf[0].text.includes("loom-tasks") && toSelf[0].text.includes("recycle_me"));
  check("(5) the Lead filing happens once through the shared silence-filing path", leadCalls.length === 1 && leadCalls[0].sid === "mgr1" && m.leadBoardTaskId === "t-lead");
  const m2 = await call({ sessionId: "mgr2", role: "manager", parentSessionId: null, taskId: null, missingServers: ["loom-orchestration"], unreachedServers: [], staleForMs: 99_000 });
  const toSelf2 = nudges.find((n) => n.to === "mgr2");
  check("(5) when loom-orchestration itself is missing the notice does NOT tell the manager to call recycle_me", m2.action === "noticed" && !!toSelf2 && !/call recycle_me/.test(toSelf2.text));
  // B1: a TASKLESS worker (and a successor with taskId null) is escalated to its manager, never recycled or resumed.
  const resumesBefore = resumes.length; const stopsBefore = events.length; const metaCountBefore = metas.size;
  const tl = { sessionId: "wt1", role: "worker", parentSessionId: "mgrX", taskId: null, missingServers: ["loom-tasks"], unreachedServers: ["loom-tasks"], staleForMs: 120_000 };
  const t1 = await call(tl);
  const t2 = await call({ ...tl, sessionId: "wt1-successor" });
  check("(B1) a taskless worker is escalated only: no recycle, no stop, no resume", t1.action === "escalated" && t2.action === "escalated" && recycles.length === 0 && resumes.length === resumesBefore && events.length === stopsBefore);
  check("(B1) a taskless escalation writes no marker (nothing a successor could be keyed on)", metas.size === metaCountBefore);
  const tn = nudges.filter((n) => n.to === "mgrX" && n.text.includes("wt1"));
  check("(B1) the manager is told, in words that do not promise a recovery", tn.length >= 1 && /does NOT auto-recycle or auto-resume/.test(tn[0].text));
  const lead = await call({ sessionId: "lead1", role: "platform", parentSessionId: null, taskId: null, missingServers: ["loom-platform"], unreachedServers: [], staleForMs: 99_000 });
  const leadSelf = nudges.find((n) => n.to === "lead1");
  check("(n5) the Lead's own notice never claims Loom told the Platform Lead", lead.action === "noticed" && !!leadSelf && !/told the Platform Lead/.test(leadSelf.text));
  check("(n5) a manager's notice still says Loom told the Lead when recycle_me is gone", /told the Platform Lead/.test(nudges.find((n) => n.to === "mgr2")?.text ?? ""));
  const noParent = await call({ ...w, sessionId: "w3", parentSessionId: null });
  check("(5) a worker with no parent is left alone", noParent.action === "none");
}

// ---- (R3) failure paths: reported ONCE, never retried, never recycled ----
const wf = { sessionId: "wf", role: "worker", parentSessionId: "mgrF", taskId: "taskF", missingServers: ["loom-tasks"], unreachedServers: [], staleForMs: 99_000 };
{
  // resume refuses (worktree reclaim / missing transcript / throws)
  const t = makeSvc({ exitAfterPolls: 1, resumeThrows: "session is no longer resumable (engine transcript missing)" });
  const r = await t.call(wf);
  const failNotices = t.nudges.filter((n) => n.to === "mgrF" && /could not resume it in place/.test(n.text));
  check("(R3) a resume refusal -> action resume-failed carrying the error", r.action === "resume-failed" && /transcript missing/.test(r.error ?? ""));
  check("(R3) a resume refusal escalates exactly ONCE and never falls back to a recycle", failNotices.length === 1 && t.recycles.length === 0 && t.resumes.length === 1);
  check("(R3) the marker stays claimed, so a later failure for the same task is never retried", t.metas.has("mcp-connect-recycled:taskF") && (await t.call({ ...wf, sessionId: "wf2" })).action === "already-handled-escalated" && t.resumes.length === 1);
}
{
  // graceful stop never takes effect; the hard stop does
  const t = makeSvc({ exitAfterPolls: 2, hardKillOnly: true });
  const r = await t.call(wf);
  check("(R2) a worker that ignores the graceful stop is hard-stopped, then resumed after it exits", r.action === "resumed" && t.events.indexOf("stop:graceful") < t.events.indexOf("stop:hard") && t.resumes[0].aliveAtResume === false);
}
{
  // never exits at all
  const t = makeSvc({ neverDies: true });
  const r = await t.call(wf);
  check("(R2) a worker that never exits is NOT resumed (no double pty) and is reported once", r.action === "resume-failed" && t.resumes.length === 0 && t.recycles.length === 0 && t.nudges.filter((n) => /could not resume it in place/.test(n.text)).length === 1);
  check("(R2) the drain hold is always released, even on a failed stop", t.events.filter((e) => e === "hold").length === t.events.filter((e) => e === "release").length);
}
// ---- round 3: the protections recycleWorker had, which the in-place resume must keep ----
const qm = (text, extra = {}) => ({ id: `m-${text}`, text, source: "system", kind: "agent", logicalId: `l-${text}`, ...extra });
{
  // BLOCKING: the cap. The intended stop's exit hook calls maybeDrainCapQueue(parent); a drain admitted then would land cap+1.
  const t = makeSvc({ exitAfterPolls: 2 });
  const r = await t.call(wf);
  await settle();
  check("(C1) the cap-queue drain is SUPPRESSED at the stop's exit-hook moment", r.action === "resumed" && t.svc.exitHookDrains.length >= 1 && t.svc.exitHookDrains.every((n) => n > 0));
  check("(C1) after the resume the suppression is released and exactly one catch-up drain fires, AFTER resume()", t.svc.drainCalls.length === 1 && t.svc.drainCalls[0].m === "mgrX" && t.svc.drainCalls[0].suppressedAtCall === 0 && t.svc.drainCalls[0].resumesAtCall === 1);
  check("(C1) no suppression is left behind", t.svc.capDrainHolds.size === 0);
  const f = makeSvc({ exitAfterPolls: 1, resumeThrows: "boom" });
  await f.call(wf);
  check("(C2) a resume() that throws still releases the suppression and still drains (the slot is genuinely free then)", f.svc.capDrainHolds.size === 0 && f.svc.drainCalls.length === 1);
  const n = makeSvc({ neverDies: true });
  await n.call(wf);
  check("(C2) a stop that never takes effect releases it too", n.svc.capDrainHolds.size === 0 && n.svc.drainCalls.length === 1);
}
{
  // m1: the usage-cap park survives the stop (the exit handler clears it) and is stamped back BEFORE resume().
  const park = { until: "2026-12-22T13:00:00Z", reason: "cap" };
  const t = makeSvc({ exitAfterPolls: 2, rlPark: park });
  await t.call(wf);
  check("(P1) the pre-stop park snapshot is re-applied before resume()", t.rl.applied.length === 1 && t.rl.applied[0] === park && t.events.indexOf("park-applied") < t.events.indexOf("resume"));
  const f = makeSvc({ exitAfterPolls: 1, rlPark: park, resumeThrows: "boom" });
  await f.call(wf);
  check("(P2) a resume() throw clears the stamped park and the loop-breaker state", f.rl.applied.length === 1 && f.rl.cleared === 1 && f.rl.loopCleared === 1);
  const none = makeSvc({ exitAfterPolls: 1 });
  await none.call(wf);
  check("(P3) negative control: no park -> nothing applied or cleared", none.rl.applied.length === 0 && none.rl.cleared === 0);
}
{
  // m2(a): a manager worker_resume respawned it in the stop window -> quiet abort; never hard-stop or resume over it.
  const kept = [qm("keep-me")];
  const t = makeSvc({ takeoverOnStop: true, flushed: kept });
  const r = await t.call(wf);
  check("(M2a) a different live incarnation after the stop -> action superseded, NO hard stop, NO resume", r.action === "superseded" && !t.events.includes("stop:hard") && t.resumes.length === 0 && t.events.filter((e) => e.startsWith("stop:")).length === 1);
  check("(M2a) it is quiet: the worker is not nudged and no failure notice is sent", !t.nudges.some((x) => x.to === "wf") && !t.nudges.some((x) => /could not resume/.test(x.text)));
  check("(M2a) the drained non-durable entry goes back onto the new Live", t.requeued.length === 1 && t.requeued[0].text === "keep-me");
  check("(M2a) suppression released and the hold released", t.svc.capDrainHolds.size === 0 &&t.events.filter((e) => e === "hold").length === t.events.filter((e) => e === "release").length);
}
{
  // Round 4 M1: after a takeover, the in-place path must never flush the NEW Live's queue (the manager's resume already redrove its
  // durable rows onto it; splicing them out strands their in-flight marks). Live B holds a durable (onDeliver) entry + a plain one.
  const mkB = () => [qm("durable-on-B", { onDeliver: () => {} }), qm("plain-on-B")];
  const bTexts = (q) => q.map((m) => m.text).join(",");
  const a = mkB();
  const afterStop = makeSvc({ takeoverOnStop: true, flushed: [qm("plain-from-A")], bQueue: a });
  const ra = await afterStop.call(wf);
  check("(M1a) takeover at the stop: superseded and Live B's queue is UNTOUCHED (durable + plain both still there, in order)", ra.action === "superseded" && bTexts(a) === "durable-on-B,plain-on-B");
  check("(M1a) only A's own drained entry is replayed onto B (never B's own)", afterStop.requeued.map((m) => m.text).join(",") === "plain-from-A");
  const b = mkB();
  const duringBusy = makeSvc({ busyPolls: 2, takeoverDuringBusy: true, flushed: [qm("plain-from-A")], bQueue: b });
  const rb = await duringBusy.call(wf);
  check("(M1b) takeover during the busy wait (BEFORE the first drain): B's queue untouched, no stop issued at all", rb.action === "superseded" && bTexts(b) === "durable-on-B,plain-on-B" && !duringBusy.events.some((e) => e.startsWith("stop:")));
  // m1: a takeover inside the LAST graceful tick must not get the manager's fresh Live hard-killed.
  const c = mkB();
  const lastTick = makeSvc({ neverDies: true, flushed: [], bQueue: c, switchAfterFlushCalls: 1 + 12 }); // pre-stop drain + one per graceful poll (gracefulPolls=12)
  const rc = await lastTick.call(wf);
  check("(m1) a takeover in the last graceful tick -> NO hard stop is issued on the manager's Live", rc.action === "superseded" && lastTick.events.includes("stop:graceful") && !lastTick.events.includes("stop:hard") && lastTick.resumes.length === 0);
  check("(m1) B's queue is untouched there too", bTexts(c) === "durable-on-B,plain-on-B");
}
{
  // m2(b): a worker_park landing in the stop window is honoured.
  const t = makeSvc({ exitAfterPolls: 1, parkOnStop: true });
  const r = await t.call(wf);
  const notices = t.nudges.filter((x) => x.to === "mgrF" && /could not resume it in place/.test(x.text));
  check("(M2b) parked during the window -> NOT resumed, reported ONCE naming the park", r.action === "resume-failed" && t.resumes.length === 0 && notices.length === 1 && /parked/.test(notices[0].text));
  check("(M2b) no park snapshot stamped and the cap suppression released", t.rl.applied.length === 0 && t.svc.capDrainHolds.size === 0);
  // m3: the park case does BOTH: the unpark/wake resume replays the stash, and the notice names the entries for a recycle.
  const p = makeSvc({ exitAfterPolls: 1, parkOnStop: true, flushed: [qm("plain-park"), qm("durable-park", { onDeliver: () => {} })] });
  await p.call(wf);
  const pn = p.nudges.find((x) => x.to === "mgrF" && /could not resume it in place/.test(x.text));
  const stash = p.svc.strandedCompanionCarry.get("wf") ?? [];
  check("(m3) a park after the stop stashes the non-durable entry for the next resume (not the durable one)", stash.length === 1 && stash[0].text === "plain-park");
  check("(m3) AND names it in the notice (a recycle never replays the stash)", !!pn && pn.text.includes("plain-park") && !pn.text.includes("durable-park"));
}
{
  // m2(c): a resume() certain to refuse is dry-run BEFORE the stop, so the worker keeps its process.
  const t = makeSvc({ refusal: "its engine transcript is missing, so it cannot be resumed" });
  const r = await t.call(wf);
  check("(M2c) a structural refusal is escalated WITHOUT stopping (no hold, no stop, no resume, no suppression)", r.action === "resume-failed" && !t.events.some((e) => e.startsWith("stop:") || e === "hold") && t.resumes.length === 0 && t.svc.drainCalls.length === 0);
  check("(M2c) the manager is told once and the message carries the refusal", t.nudges.filter((x) => x.to === "mgrF" && /transcript is missing/.test(x.text) && /could not resume it in place/.test(x.text)).length === 1);
}
{
  // m2(c) real helper: each refusal the dry-run claims to mirror fires for a real SessionService, and a healthy row does not.
  const probe = (session, over = {}) => {
    const s = Object.create(SessionService.prototype);
    s.db = { isWorkerParked: () => false, hasWorkerEventKind: () => false, isWorkerRetirementActive: () => false, ...over };
    s.worktreeRemovalInFlight = () => false; s.resumeTaskClaimRefusalDetail = () => undefined;
    return SessionService.prototype.resumeInPlaceRefusal.call(s, session);
  };
  const base = { id: "p1", role: "worker", engineSessionId: null, cwd: os.tmpdir(), worktreePath: null, harness: null };
  check("(M2c) no engine session id refuses", /no engine session id/.test(probe(base) ?? ""));
  check("(M2c) a parked worker refuses", /parked/.test(probe({ ...base, engineSessionId: "x" }, { isWorkerParked: () => true }) ?? ""));
  check("(M2c) a malformed engine session id refuses", probe({ ...base, engineSessionId: "x" }) !== undefined);
  check("(M2c) a non-worker refuses", /not a worker/.test(probe({ ...base, role: "manager" }) ?? ""));
  // NOT covered here: the transcript-missing / retirement / task-claim legs sit behind a real engine transcript on disk; they are
  // one-line mirrors of resume()'s own checks and are exercised only through the stubbed refusal above.
}
{
  // m2(d) + m3: the message carry.
  const flushed = [qm("plain-one"), qm("durable-one", { onDeliver: () => {} })];
  const ok = makeSvc({ exitAfterPolls: 1, flushed });
  const r = await ok.call(wf);
  check("(M3) on success a NON-durable entry is requeued after the resume", r.action === "resumed" && ok.requeued.some((m) => m.text === "plain-one") && ok.events.indexOf("resume") < ok.events.indexOf("requeue"));
  check("(M3) a DURABLE (onDeliver) entry is NOT requeued (it is re-driven from the DB)", !ok.requeued.some((m) => m.text === "durable-one"));
  const bad = makeSvc({ exitAfterPolls: 1, resumeThrows: "no go", flushed: [qm("plain-two"), qm("durable-two", { onDeliver: () => {} })] });
  const rb = await bad.call(wf);
  const notice = bad.nudges.find((x) => x.to === "mgrF" && /could not resume it in place/.test(x.text));
  check("(M2d) on a resume() throw the non-durable entry's excerpt is in the failure notice (survives a manager recycle)", rb.action === "resume-failed" && !!notice && notice.text.includes("plain-two"));
  check("(M2d) the durable entry is not duplicated into the notice, and nothing is requeued onto the dead pty", !!notice && !notice.text.includes("durable-two") && bad.requeued.length === 0);
  const long = makeSvc({ exitAfterPolls: 1, resumeThrows: "no go", flushed: [qm("x".repeat(5000))] });
  await long.call(wf);
  check("(M2d) the excerpt is bounded", (long.nudges.find((x) => /could not resume it in place/.test(x.text))?.text.length ?? 99999) < 1500);
}
{
  // nit: wait (bounded) for the turn to go idle BEFORE the graceful stop.
  const t = makeSvc({ exitAfterPolls: 1, busyPolls: 4 });
  await t.call(wf);
  const firstStop = t.events.indexOf("stop:graceful");
  check("(N1) a busy turn is waited out before the graceful stop", t.events.slice(0, firstStop).filter((e) => e === "busy-poll").length === 4);
  const stuck = makeSvc({ exitAfterPolls: 1, busyPolls: 1e9 });
  stuck.svc.mcpResumeStopTiming.busyWaitMs = 40;
  const r = await stuck.call(wf);
  const polls = stuck.events.filter((e) => e === "busy-poll").length;
  check("(N1) a turn that never goes idle is stopped anyway once the bound passes (not hung, not skipped)", r.action === "resumed" && stuck.events.includes("stop:graceful") && polls > 0 && polls < 5000);
}

// Crash-recovery guard: an INTENDED stop (what resumeWorkerInPlace issues) records no session_died, so the
// CrashRecoveryWatcher has no trigger to independently resume the session between the stop and the resume.
{
  const { recordUnexpectedExit } = await import("../dist/orchestration/crash-recovery-watcher.js");
  const e = makeEnv();
  seed(e, "wi", "worker", "mgrI", "taskI");
  const before = e.db.listEventsForWorker("wi").filter((ev) => ev.kind === "session_died").length;
  const intendedRecorded = recordUnexpectedExit(e.db, "wi", true);
  const afterIntended = e.db.listEventsForWorker("wi").filter((ev) => ev.kind === "session_died").length;
  const unexpectedRecorded = recordUnexpectedExit(e.db, "wi", false);
  const afterUnexpected = e.db.listEventsForWorker("wi").filter((ev) => ev.kind === "session_died").length;
  check("(guard) an intended stop records NO session_died (crash recovery has no trigger)", intendedRecorded === false && afterIntended === before);
  check("(guard) positive control: an unexpected exit of the same session DOES record one", unexpectedRecorded === true && afterUnexpected === before + 1);
}

if (failures > 0) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log("\nall mcp-connect-failed-watcher checks passed");
process.exit(0);

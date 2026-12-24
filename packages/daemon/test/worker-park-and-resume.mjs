import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Cards e6277d9c + 06a8eec6 — park/unpark a worker between rounds, and a manager `worker_resume` for a
// worker it STOPPED, over ONE resume core (SessionService.resumeWorkerForManager / resumeForWake).
//
// Proves (each with an in-file negative control):
//   (A) park: no process, still resumable, NOT retired, wake kept, task/worktree/branch intact, not archived,
//       still in listWorkers. Control: worker_stop retires + cancels the wake + archives.
//   (B) the timed wake resumes the SAME engine session (resumeId == the parked worker's engine id), clears the park.
//       Control: a stopped (retired) worker's due wake is refused (wake_dropped, not resumed).
//   (C) manager unpark resumes (same engine id), cancels the pending park wake, queues the nudge.
//   (D) park refusals (not-your-worker, retired, not-live, busy, queued-direction, gate-in-flight,
//       merge-in-flight) change nothing; the same fixture WITHOUT the condition parks.
//   (E) worker_resume of a STOPPED worker: same engine id, worker_retirement_lifted filed, archive cleared;
//       Controls: a plain automatic resume() of it is still refused; each guard refuses with its reason and
//       mutates nothing (other manager, merged, already-live, worktree gone, branch gone, merge in flight,
//       other project, elevated role, task claimed by another live worker, cap-full), and the adopted-worker
//       case is ACCEPTED.
//   (F) cap: a parked worker does not count against the cap; cap-full refuses unpark; a due park wake at a full
//       cap defers (wake kept) with exactly ONE manager nudge event per episode, then resumes once a slot frees.
//   (G) per-task mutex: the spawn-side predicate refuses a task whose worker is parked, naming it.
//   (H) boot: crash-orphan derivation and the boot archive backstop skip a parked worker (control: an
//       un-parked twin IS derived / archived); a recycle re-parents a parked (exited) worker; the wake still
//       fires on a fresh SessionService over the same DB (a "restart").
//   (I) watchdogs/report resolution: parked produces no exited-without-report notice and is not in
//       listLiveWorkers; parking does NOT resolve an awaiting-review report (control: worker_stop does).
//   (J) park_me: wake mandatory; the park happens at the idle edge, not before; a refusal at the edge leaves it live.
//
// HERMETIC — a REAL PtyHost (fake pty backend) driving a REAL Db + SessionService + WakeService, plus a real
// tmp git repo (identity via env) for the branch-exists guard. No claude, no network, no daemon.
//
// NOT covered: the MCP tool wiring (covered by the surface tests named in the card report), kickoff-confirm-window
// refusal, and delivery of the nudge text to the worker's terminal (only `nudgeQueued` is asserted).
//
// Run: 1) build (turbo builds shared first), 2) node test/worker-park-and-resume.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-wpr-${Date.now()}-${process.pid}`);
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
const { deriveCrashOrphanedWorkers } = await import("../dist/orchestration/crash-orphaned-workers.js");
const { snapshotAndArchiveRecovered } = await import("../dist/sessions/boot-backstop.js");
const { deriveAwaitingReview, REPORT_RESOLVED_EVENT_KINDS } = await import("../dist/orchestration/report-resolution.js");

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmpHome, "nogitconfig") };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" }).toString();

const exitCbs = new Map();
const spawned = []; // every createPty call: { sessionId, resumeId }
function makeFakePty(sessionId) {
  return {
    pid: 4242, write: () => {}, onData: () => ({ dispose() {} }),
    onExit(cb) { exitCbs.set(sessionId, cb); return { dispose() {} }; },
    kill() { const cb = exitCbs.get(sessionId); if (cb) cb({ exitCode: 0 }); },
    resize: () => {},
  };
}
class TestPtyHost extends PtyHost {
  sweepOrphanedDescendants(_rootPid) {}
  createPty(opts) { spawned.push({ sessionId: opts.sessionId, resumeId: opts.resumeId ?? null }); return makeFakePty(opts.sessionId); }
  reapExitedDescendants(_rootPid) {} async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow() { return null; }
}

function writeFakeTranscript(cwd, engineSessionId) {
  const engineDir = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(cwd)));
  fs.mkdirSync(engineDir, { recursive: true });
  fs.writeFileSync(path.join(engineDir, `${engineSessionId}.jsonl`), "");
}

let n = 0;
function makeHarness(cap = 5) {
  const tag = `h${++n}`;
  const dbFile = path.join(tmpHome, `${tag}.db`);
  const db = new Db(dbFile);
  let sessions;
  const events = {
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onContextStats() {}, onRateLimited() {},
    onBusy(id, busy) { sessions.handleBusyEdge(id, busy); },
    onExit(id) {
      db.setProcessState(id, "exited"); db.setBusy(id, false);
      const exited = db.getSession(id);
      if (exited) sessions.archiveOnExit(exited);
    },
  };
  const host = new TestPtyHost(events);
  // The fake pty has no engine to answer a graceful Ctrl-C, so every stop is a hard kill (the exit path under
  // test — archiveOnExit, the parked marker — is identical; only the escalation timing differs).
  const origStop = host.stop.bind(host);
  host.stop = (id, mode) => origStop(id, "hard");
  const control = new OrchestrationControl();
  sessions = new SessionService(db, host, control);
  const mkWakes = (s, h) => new WakeService({
    db, pty: h, resume: (id) => s.resumeForWake(id),
    enqueueDurable: (id, text, ctx) => s.enqueueSystemNudge(id, text, ctx),
  });
  const wakes = mkWakes(sessions, host);

  const now = new Date().toISOString();
  const P = `wpr-${tag}`;
  const repoDir = path.join(tmpHome, `repo-${tag}`);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-q");
  git(repoDir, "commit", "-q", "--allow-empty", "-m", "init");
  db.insertProject({ id: P, name: P, repoPath: repoDir, vaultPath: repoDir, config: {}, createdAt: now, archivedAt: null });
  const agentId = `${P}-agent`;
  db.insertAgent({ id: agentId, projectId: P, name: "Worker", startupPrompt: "", position: 0 });
  const setCap = (c) => db.setProjectConfig(P, { permission: { startupModeCycles: 0 }, orchestration: { maxConcurrentWorkers: c } });
  setCap(cap);

  const insertManager = (id, projectId = P) => db.insertSession({
    id, projectId, agentId, engineSessionId: `eng-${id}`, title: null, cwd: repoDir,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager",
  });
  const mkTask = (id, projectId = P, columnKey = "in_progress") => db.insertTask({ id, projectId, title: id, body: "", columnKey, position: 1, createdAt: now, updatedAt: now });
  /** A live, resumable worker with a real worktree dir, a real branch and a fake transcript. */
  const makeWorker = (id, parentId, { taskId = `T-${id}`, projectId = P, role = "worker", branch = true } = {}) => {
    const wt = path.join(tmpHome, `wt-${tag}-${id}`);
    fs.mkdirSync(wt, { recursive: true });
    if (taskId && !db.getTask(taskId)) mkTask(taskId, projectId);
    const br = `loom/${taskId}`;
    if (branch) { try { git(repoDir, "branch", br); } catch { /* exists */ } }
    db.insertSession({
      id, projectId, agentId, engineSessionId: null, title: null, cwd: wt, processState: "live", resumability: "resumable",
      busy: false, createdAt: now, lastActivity: now, lastError: null, role, parentSessionId: parentId,
      taskId, branch: br, worktreePath: wt,
    });
    host.spawn({ sessionId: id, cwd: wt, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
    host.deliverHook(id, { hook_event_name: "SessionStart", session_id: `eng-${id}` });
    writeFakeTranscript(wt, `eng-${id}`);
    db.incrementTurnSeq(id); // a worker that already completed a turn: past its kickoff-confirm window
    return id;
  };
  return { db, host, sessions, control, wakes, mkWakes, P, repoDir, agentId, now, insertManager, makeWorker, mkTask, setCap, dbFile };
}
const asleep = (h, id) => h.host.isAlive(id) === false;

try {
  // ==================== (A) park keeps everything; (control) stop retires ====================
  {
    const h = makeHarness();
    h.insertManager("a-mgr");
    h.makeWorker("a-w", "a-mgr");
    h.makeWorker("a-s", "a-mgr");
    const before = h.db.getSession("a-w");
    const r = h.sessions.parkWorker("a-mgr", "a-w", { minutes: 10 });
    check(`(A) parkWorker returns parked:true with a wake (got ${JSON.stringify(r)})`, r.parked === true && !!r.wakeId && !!r.wakeAt);
    check("(A) no process remains", asleep(h, "a-w") && h.db.getSession("a-w").processState === "exited");
    check("(A) parked marker present, NOT retired", h.db.isWorkerParked("a-w") === true && h.db.isWorkerRetirementActive("a-w") === false);
    check("(A) wake kept", h.db.listWakesForSession("a-w").length === 1);
    check("(A) not archived and still in listWorkers", !h.db.getSession("a-w").archivedAt && h.db.listWorkers("a-mgr").some((w) => w.id === "a-w"));
    const after = h.db.getSession("a-w");
    check("(A) still resumable; task/worktree/branch/engine id intact",
      after.resumability === "resumable" && after.taskId === before.taskId && after.worktreePath === before.worktreePath && after.branch === before.branch && after.engineSessionId === "eng-a-w");
    check("(A) worker_parked filed", h.db.hasWorkerEventKind("a-w", "worker_parked"));
    // control: worker_stop on a sibling
    h.db.insertWake({ id: "a-s-wake", sessionId: "a-s", wakeAt: new Date(Date.now() + 600000).toISOString(), note: "n", createdAt: h.now });
    await h.sessions.stopWorker("a-mgr", "a-s", "hard");
    check("(A control) stop RETIRES (bar active), cancels wakes, archives, is not parked",
      h.db.isWorkerRetirementActive("a-s") && h.db.listWakesForSession("a-s").length === 0 && !!h.db.getSession("a-s").archivedAt && !h.db.isWorkerParked("a-s"));
    // parking an already parked worker is idempotent
    const again = h.sessions.parkWorker("a-mgr", "a-w", { minutes: 10 });
    check("(A) re-park is idempotent (alreadyParked, no second wake)", again.parked === true && again.alreadyParked === true && h.db.listWakesForSession("a-w").length === 1);
  }

  // ==================== (B) timed wake resumes the SAME engine session ====================
  {
    const h = makeHarness();
    h.insertManager("b-mgr");
    h.makeWorker("b-w", "b-mgr");
    h.makeWorker("b-s", "b-mgr");
    h.sessions.parkWorker("b-mgr", "b-w", { minutes: 10 });
    spawned.length = 0;
    await h.wakes.tick(new Date(Date.now() + 11 * 60000));
    check("(B) the wake resumed the parked worker (process alive)", h.host.isAlive("b-w") === true);
    check("(B) spawned with --resume of the SAME engine session id", spawned.some((s) => s.sessionId === "b-w" && s.resumeId === "eng-b-w"));
    check("(B) park cleared (worker_unparked), wake consumed", !h.db.isWorkerParked("b-w") && h.db.hasWorkerEventKind("b-w", "worker_unparked") && h.db.listWakesForSession("b-w").length === 0);
    check("(B) un-archived and on the rail", !h.db.getSession("b-w").archivedAt);
    // control: a STOPPED worker's due wake must not resume it
    await h.sessions.stopWorker("b-mgr", "b-s", "hard");
    h.db.insertWake({ id: "b-s-late", sessionId: "b-s", wakeAt: new Date(Date.now() - 1000).toISOString(), note: "n", createdAt: h.now });
    await h.wakes.tick(new Date());
    check("(B control) a retired worker's due wake is refused, not resumed", h.host.isAlive("b-s") === false
      && h.db.listEvents("b-s").some((e) => e.kind === "wake_dropped" && /administratively retired/.test(e.detail?.reason ?? "")));
  }

  // ==================== (C) manager unpark ====================
  {
    const h = makeHarness();
    h.insertManager("c-mgr");
    h.makeWorker("c-w", "c-mgr");
    h.sessions.parkWorker("c-mgr", "c-w", { minutes: 10 });
    spawned.length = 0;
    const r = await h.sessions.resumeWorkerForManager("c-mgr", "c-w", { source: "unpark", nudge: "round 2 starts now" });
    check("(C) unpark resumed:true, wasParked, nudgeQueued", r.resumed === true && r.wasParked === true && r.nudgeQueued === true);
    check("(C) same engine session resumed", spawned.some((s) => s.sessionId === "c-w" && s.resumeId === "eng-c-w") && r.engineSessionId === "eng-c-w");
    check("(C) the pending park wake was cancelled (no double nudge)", h.db.listWakesForSession("c-w").length === 0);
    check("(C) parked cleared", !h.db.isWorkerParked("c-w"));
    const notParked = await h.sessions.resumeWorkerForManager("c-mgr", "c-w", { source: "unpark" });
    check("(C) a second unpark is refused (already-live)", notParked.resumed === false && notParked.reason === "already-live");
    h.makeWorker("c-x", "c-mgr");
    await h.sessions.stopWorker("c-mgr", "c-x", "hard");
    const wrong = await h.sessions.resumeWorkerForManager("c-mgr", "c-x", { source: "unpark" });
    check("(C control) unpark on a STOPPED (not parked) worker refuses not-parked and does not resume", wrong.resumed === false && wrong.reason === "not-parked" && h.host.isAlive("c-x") === false);
  }

  // ==================== (D) park refusals change nothing ====================
  {
    const h = makeHarness();
    h.insertManager("d-mgr"); h.insertManager("d-other");
    for (const id of ["d-1", "d-2", "d-3", "d-4", "d-5", "d-6"]) h.makeWorker(id, "d-mgr");
    const unchanged = (id) => h.host.isAlive(id) && !h.db.isWorkerParked(id) && h.db.listWakesForSession(id).length === 0 && !h.db.hasWorkerEventKind(id, "worker_parked");
    let threw = null;
    try { h.sessions.parkWorker("d-other", "d-1", { minutes: 10 }); } catch (e) { threw = e; }
    check("(D) not-your-worker throws", !!threw && /not your worker/.test(threw.message) && unchanged("d-1"));
    const origBusy = h.host.isBusy.bind(h.host);
    h.host.isBusy = (id) => id === "d-2" || origBusy(id);
    const busy = h.sessions.parkWorker("d-mgr", "d-2", { minutes: 10 });
    check("(D) busy refuses, nothing changed (no wake inserted either)", busy.parked === false && busy.reason === "busy" && unchanged("d-2"));
    h.host.isBusy = origBusy;
    const origPending = h.host.pendingAgentCount.bind(h.host);
    h.host.pendingAgentCount = (id) => (id === "d-3" ? 1 : origPending(id));
    const q = h.sessions.parkWorker("d-mgr", "d-3", { minutes: 10 });
    check("(D) queued direction refuses", q.parked === false && q.reason === "queued-direction" && unchanged("d-3"));
    h.host.pendingAgentCount = origPending;
    const origGate = h.sessions.hasLiveGateForSession.bind(h.sessions);
    h.sessions.hasLiveGateForSession = (id) => id === "d-4" || origGate(id);
    const g = h.sessions.parkWorker("d-mgr", "d-4", { minutes: 10 });
    check("(D) gate in flight refuses (and nothing was cancelled)", g.parked === false && g.reason === "gate-in-flight" && unchanged("d-4"));
    h.sessions.hasLiveGateForSession = origGate;
    const origMerge = h.sessions.mergeInFlightOpIdForTask.bind(h.sessions);
    h.sessions.mergeInFlightOpIdForTask = (t) => (t === "T-d-5" ? "op-1" : origMerge(t));
    const m = h.sessions.parkWorker("d-mgr", "d-5", { minutes: 10 });
    check("(D) merge in flight refuses", m.parked === false && m.reason === "merge-in-flight" && unchanged("d-5"));
    h.sessions.mergeInFlightOpIdForTask = origMerge;
    let badWake = null;
    try { h.sessions.parkWorker("d-mgr", "d-6", { minutes: 0.1 }); } catch (e) { badWake = e; }
    check("(D) a too-short wake window throws BEFORE any park state", !!badWake && /at least/.test(badWake.message) && unchanged("d-6"));
    // control: the SAME fixtures park once the condition is gone
    check("(D control) without the conditions the same workers park", h.sessions.parkWorker("d-mgr", "d-2", { minutes: 10 }).parked === true
      && h.sessions.parkWorker("d-mgr", "d-4", {}).parked === true && h.db.isWorkerParked("d-4"));
    await h.sessions.stopWorker("d-mgr", "d-1", "hard");
    const ret = h.sessions.parkWorker("d-mgr", "d-1", { minutes: 10 });
    check("(D) a stopped (retired) worker cannot be parked", ret.parked === false && (ret.reason === "retired"));
  }

  // ==================== (E) worker_resume of a STOPPED worker + guards ====================
  {
    const h = makeHarness();
    h.insertManager("e-mgr"); h.insertManager("e-other");
    h.makeWorker("e-w", "e-mgr");
    await h.sessions.stopWorker("e-mgr", "e-w", "hard");
    check("(E pre) stopped: retired + archived + exited", h.db.isWorkerRetirementActive("e-w") && !!h.db.getSession("e-w").archivedAt && asleep(h, "e-w"));
    let autoThrew = null;
    try { h.sessions.resume("e-w"); } catch (e) { autoThrew = e; }
    check("(E control) a plain AUTOMATIC resume of a stopped worker is still refused", !!autoThrew && /administratively retired/.test(autoThrew.message) && asleep(h, "e-w"));
    spawned.length = 0;
    const r = await h.sessions.resumeWorkerForManager("e-mgr", "e-w", { source: "resume_tool", nudge: "welcome back" });
    check("(E) worker_resume resumed:true wasRetired", r.resumed === true && r.wasRetired === true);
    check("(E) SAME engine session id resumed (context kept), not a fork", spawned.some((s) => s.sessionId === "e-w" && s.resumeId === "eng-e-w") && r.engineSessionId === "eng-e-w");
    check("(E) same task/branch/worktree", r.taskId === "T-e-w" && r.branch === "loom/T-e-w" && r.worktreePath === h.db.getSession("e-w").worktreePath);
    check("(E) the bar is lifted ONLY via worker_retirement_lifted (retirement no longer active), archive cleared",
      h.db.hasWorkerEventKind("e-w", "worker_retirement_lifted") && !h.db.isWorkerRetirementActive("e-w") && !h.db.getSession("e-w").archivedAt);
    check("(E) no second session row was created (not a spawn)", h.db.listWorkers("e-mgr").filter((w) => w.taskId === "T-e-w").length === 1);
    // a LATER stop re-arms the bar
    await h.sessions.stopWorker("e-mgr", "e-w", "hard");
    check("(E) a later worker_stop re-arms the bar", h.db.isWorkerRetirementActive("e-w") === true);
  }
  {
    // guards: each refuses with its reason AND mutates nothing; the control for each is the success case above.
    const h = makeHarness(5);
    h.insertManager("g-mgr"); h.insertManager("g-other");
    const stopped = async (id, extra) => { h.makeWorker(id, "g-mgr", extra); await h.sessions.stopWorker("g-mgr", id, "hard"); return id; };
    const untouched = (id) => asleep(h, id) && h.db.isWorkerRetirementActive(id) && !h.db.hasWorkerEventKind(id, "worker_retirement_lifted") && !!h.db.getSession(id).archivedAt;
    const tryResume = (id, mgr = "g-mgr") => h.sessions.resumeWorkerForManager(mgr, id, { source: "resume_tool" });

    await stopped("g-lineage");
    let t1 = null; try { await tryResume("g-lineage", "g-other"); } catch (e) { t1 = e; }
    check("(E guard) another manager's worker: 'not your worker' + untouched", !!t1 && /not your worker/.test(t1.message) && untouched("g-lineage"));
    h.db.relinkWorkerToManager("g-lineage", "g-other"); // adopted by another manager (session_adopt_orphaned_workers re-parents the same way)
    const adopted = await tryResume("g-lineage", "g-other");
    check("(E guard) an ADOPTED worker (re-parented to the caller) is accepted", adopted.resumed === true);

    await stopped("g-merged"); h.db.appendEvent({ id: "g-md", ts: h.now, managerSessionId: "g-mgr", workerSessionId: "g-merged", taskId: "T-g-merged", kind: "merge_done", detail: {} });
    const merged = await tryResume("g-merged");
    check("(E guard) merged -> refused 'merged' naming worker_revive", merged.resumed === false && merged.reason === "merged" && /worker_revive/.test(merged.message) && untouched("g-merged"));

    h.makeWorker("g-live", "g-mgr");
    const live = await tryResume("g-live");
    check("(E guard) already live -> refused", live.resumed === false && live.reason === "already-live" && h.host.isAlive("g-live"));

    await stopped("g-nowt"); fs.rmSync(h.db.getSession("g-nowt").worktreePath, { recursive: true, force: true });
    const nowt = await tryResume("g-nowt");
    check("(E guard) worktree gone -> refused", nowt.resumed === false && nowt.reason === "worktree-gone" && untouched("g-nowt"));

    await stopped("g-nobr"); git(h.repoDir, "branch", "-D", "loom/T-g-nobr");
    const nobr = await tryResume("g-nobr");
    check("(E guard) branch gone -> refused (real git)", nobr.resumed === false && nobr.reason === "branch-gone" && untouched("g-nobr"));

    await stopped("g-mif");
    const origMerge = h.sessions.mergeInFlightOpIdForTask.bind(h.sessions);
    h.sessions.mergeInFlightOpIdForTask = (t) => (t === "T-g-mif" ? "op-9" : origMerge(t));
    const mif = await tryResume("g-mif");
    h.sessions.mergeInFlightOpIdForTask = origMerge;
    check("(E guard) merge op in flight for its task -> refused", mif.resumed === false && mif.reason === "merge-in-flight" && untouched("g-mif"));

    await stopped("g-proj");
    h.db.insertProject({ id: "g-proj2", name: "g-proj2", repoPath: h.repoDir, vaultPath: h.repoDir, config: {}, createdAt: h.now, archivedAt: null });
    h.db.insertAgent({ id: "g-proj2-agent", projectId: "g-proj2", name: "W2", startupPrompt: "", position: 0 });
    h.db.getSession("g-proj");
    h.db.db.prepare("UPDATE sessions SET project_id = 'g-proj2', agent_id = 'g-proj2-agent' WHERE id = 'g-proj'").run();
    const proj = await tryResume("g-proj");
    check("(E guard) other-project session -> refused", proj.resumed === false && proj.reason === "other-project" && untouched("g-proj"));

    await stopped("g-elev");
    h.db.db.prepare("UPDATE sessions SET role = 'platform' WHERE id = 'g-elev'").run();
    const elev = await tryResume("g-elev");
    check("(E guard) elevated (non-worker) role -> refused, never resumed", elev.resumed === false && elev.reason === "not-a-worker" && asleep(h, "g-elev"));

    await stopped("g-claim", { taskId: "T-shared" });
    h.makeWorker("g-holder", "g-mgr", { taskId: "T-shared" });
    const claim = await tryResume("g-claim");
    check("(E guard) another LIVE worker holds the task -> refused", claim.resumed === false && claim.reason === "task-claimed" && untouched("g-claim"));
  }
  {
    // cap respected (E): counts against the cap like a spawn; a freed slot admits it.
    const h = makeHarness(1);
    h.insertManager("k-mgr");
    h.makeWorker("k-stop", "k-mgr");
    await h.sessions.stopWorker("k-mgr", "k-stop", "hard");
    h.makeWorker("k-live", "k-mgr");
    const full = await h.sessions.resumeWorkerForManager("k-mgr", "k-stop", { source: "resume_tool" });
    check("(E cap) a full cap refuses 'cap-full' (not queued), nothing mutated", full.resumed === false && full.reason === "cap-full" && full.capacity?.cap === 1 && asleep(h, "k-stop") && h.db.isWorkerRetirementActive("k-stop"));
    await h.sessions.stopWorker("k-mgr", "k-live", "hard");
    const ok = await h.sessions.resumeWorkerForManager("k-mgr", "k-stop", { source: "resume_tool" });
    check("(E cap) once a slot frees the SAME call succeeds (control)", ok.resumed === true && ok.capacity.live === 1);
    // two concurrent resumes at cap-1 admit exactly one (cap check + resume are synchronous-adjacent)
    h.makeWorker("k-a", "k-mgr"); await h.sessions.stopWorker("k-mgr", "k-a", "hard");
    h.makeWorker("k-b", "k-mgr"); await h.sessions.stopWorker("k-mgr", "k-b", "hard");
    await h.sessions.stopWorker("k-mgr", "k-stop", "hard");
    const both = await Promise.all([
      h.sessions.resumeWorkerForManager("k-mgr", "k-a", { source: "resume_tool" }),
      h.sessions.resumeWorkerForManager("k-mgr", "k-b", { source: "resume_tool" }),
    ]);
    check("(E cap) two concurrent resumes at one free slot admit exactly ONE", both.filter((r) => r.resumed).length === 1 && both.filter((r) => r.reason === "cap-full").length === 1);
  }

  // ==================== (F) park vs capacity; deferred timed wake ====================
  {
    const h = makeHarness(1);
    h.insertManager("f-mgr");
    h.makeWorker("f-p", "f-mgr");
    h.sessions.parkWorker("f-mgr", "f-p", { minutes: 10 });
    check("(F) a parked worker does not count against the cap (capacity.free is the full cap)", h.sessions.getWorkerCapacity("f-mgr").free === 1 && h.sessions.getWorkerCapacity("f-mgr").live === 0);
    h.makeWorker("f-live", "f-mgr"); // fills the single slot while f-p is parked
    const refused = await h.sessions.resumeWorkerForManager("f-mgr", "f-p", { source: "unpark" });
    check("(F) unpark at a full cap refuses cap-full, stays parked", refused.resumed === false && refused.reason === "cap-full" && h.db.isWorkerParked("f-p"));
    const due = new Date(Date.now() + 11 * 60000);
    await h.wakes.tick(due);
    check("(F) a due park wake at a full cap DEFERS: not resumed, wake re-inserted, still parked", asleep(h, "f-p") && h.db.listWakesForSession("f-p").length === 1 && h.db.isWorkerParked("f-p"));
    await h.wakes.tick(new Date(due.getTime() + 1000));
    const deferredEvents = h.db.listEventsForWorker("f-p").filter((e) => e.kind === "worker_park_wake_deferred" && e.detail?.phase === "cap_full");
    check("(F) exactly ONE manager deferral notice per episode (two ticks)", deferredEvents.length === 1);
    await h.sessions.stopWorker("f-mgr", "f-live", "hard");
    await h.wakes.tick(new Date(due.getTime() + 2000));
    check("(F) once a slot frees the deferred wake resumes the worker (same engine id)", h.host.isAlive("f-p") && !h.db.isWorkerParked("f-p"));
  }

  // ==================== (G) per-task mutex ====================
  {
    const h = makeHarness();
    h.insertManager("m-mgr");
    h.makeWorker("m-w", "m-mgr", { taskId: "T-mutex" });
    check("(G control) before the park, a LIVE holder already blocks (existing behavior)", /live worker/.test(h.sessions.claimTaskWorktreeRefusal("T-mutex") ?? ""));
    h.sessions.parkWorker("m-mgr", "m-w", { minutes: 10 });
    const refusal = h.sessions.claimTaskWorktreeRefusal("T-mutex");
    check("(G) spawn-side predicate refuses a task whose worker is PARKED, naming it", /PARKED worker \(m-w\)/.test(refusal ?? "") && /worker_unpark or worker_stop/.test(refusal ?? ""));
    check("(G) the parked worker's own recycle path (excludeSessionId) is not self-blocked", h.sessions.claimTaskWorktreeRefusal("T-mutex", "m-w") === undefined);
    await h.sessions.resumeWorkerForManager("m-mgr", "m-w", { source: "unpark" });
    await h.sessions.stopWorker("m-mgr", "m-w", "hard");
    check("(G control) a STOPPED worker no longer holds the task (existing re-spawn behavior)", h.sessions.claimTaskWorktreeRefusal("T-mutex") === undefined);
  }

  // ==================== (H) boot / restart / recycle ====================
  {
    const h = makeHarness();
    h.insertManager("r-mgr");
    h.makeWorker("r-parked", "r-mgr"); h.makeWorker("r-twin", "r-mgr");
    // Shape of recoverStaleSessions' output: both were live at the instant the daemon died; r-parked was
    // mid-park (worker_parked filed, process not yet exited).
    h.db.appendEvent({ id: "r-pk", ts: h.now, managerSessionId: "r-mgr", workerSessionId: "r-parked", taskId: "T-r-parked", kind: "worker_parked", detail: {} });
    const recovered = [h.db.getSession("r-parked"), h.db.getSession("r-twin")];
    for (const id of ["r-parked", "r-twin"]) { h.db.setProcessState(id, "exited"); }
    const derived = deriveCrashOrphanedWorkers(h.db, recovered).map((w) => w.workerSessionId);
    check("(H) crash-orphan derivation SKIPS the parked worker", !derived.includes("r-parked"));
    check("(H control) the un-parked twin IS derived (the check can see a candidate)", derived.includes("r-twin"));
    snapshotAndArchiveRecovered(h.db, recovered);
    check("(H) boot archive backstop leaves the parked worker on the rail", !h.db.getSession("r-parked").archivedAt);
    check("(H control) the twin IS archived by the same call", !!h.db.getSession("r-twin").archivedAt);
  }
  {
    // wake survives a restart: a fresh PtyHost + SessionService + WakeService over the SAME db fires it.
    const h = makeHarness();
    h.insertManager("s-mgr");
    h.makeWorker("s-w", "s-mgr");
    h.sessions.parkWorker("s-mgr", "s-w", { minutes: 10 });
    const events2 = {
      onEngineSessionId(id, eng) { h.db.setEngineSessionId(id, eng); }, onContextStats() {}, onRateLimited() {},
      onBusy(id, busy) { sessions2.handleBusyEdge(id, busy); },
      onExit(id) { h.db.setProcessState(id, "exited"); const e = h.db.getSession(id); if (e) sessions2.archiveOnExit(e); },
    };
    const host2 = new TestPtyHost(events2);
    const sessions2 = new SessionService(h.db, host2, new OrchestrationControl());
    const wakes2 = h.mkWakes(sessions2, host2);
    check("(H) after a 'restart' nothing auto-resumed the parked worker", host2.isAlive("s-w") === false && h.db.isWorkerParked("s-w"));
    spawned.length = 0;
    await wakes2.tick(new Date(Date.now() + 11 * 60000));
    check("(H) the timed wake still fires after a restart and resumes the same engine session", host2.isAlive("s-w") && spawned.some((s) => s.sessionId === "s-w" && s.resumeId === "eng-s-w"));
  }
  {
    // manager recycle re-parents a parked (exited) worker
    const h = makeHarness();
    h.insertManager("c1-old"); h.insertManager("c1-new");
    h.makeWorker("c1-p", "c1-old"); h.makeWorker("c1-stopped", "c1-old");
    h.sessions.parkWorker("c1-old", "c1-p", { minutes: 10 });
    await h.sessions.stopWorker("c1-old", "c1-stopped", "hard");
    const moved = h.db.reparentLiveWorkers("c1-old", "c1-new");
    check("(H) recycle re-parents the PARKED worker onto the successor", h.db.getSession("c1-p").parentSessionId === "c1-new" && moved >= 1);
    check("(H control) a STOPPED (archived, not parked) worker is not swept along", h.db.getSession("c1-stopped").parentSessionId === "c1-old");
  }

  // ==================== (I) watchdogs + report resolution ====================
  {
    const h = makeHarness();
    h.insertManager("w-mgr");
    h.makeWorker("w-p", "w-mgr"); h.makeWorker("w-s", "w-mgr");
    const report = (id) => h.db.appendEvent({ id: `rep-${id}`, ts: new Date().toISOString(), managerSessionId: "w-mgr", workerSessionId: id, taskId: `T-${id}`, kind: "worker_report", detail: { status: "done", summary: "x" } });
    report("w-p"); report("w-s");
    check("(I pre) both are awaiting review", deriveAwaitingReview(h.db.listEventsForWorker("w-p")).awaitingReview && deriveAwaitingReview(h.db.listEventsForWorker("w-s")).awaitingReview);
    h.sessions.parkWorker("w-mgr", "w-p", { minutes: 10 });
    await h.sessions.stopWorker("w-mgr", "w-s", "hard");
    check("(I) parking does NOT resolve an awaiting-review report", deriveAwaitingReview(h.db.listEventsForWorker("w-p")).awaitingReview === true);
    check("(I control) worker_stop DOES resolve it (the check can see a resolver)", deriveAwaitingReview(h.db.listEventsForWorker("w-s")).awaitingReview === false);
    check("(I) park events are in no report-resolved list; stop_worker is (proves the set is the real one)",
      !REPORT_RESOLVED_EVENT_KINDS.has("worker_parked") && !REPORT_RESOLVED_EVENT_KINDS.has("worker_unparked") && !REPORT_RESOLVED_EVENT_KINDS.has("worker_park_wake_deferred") && REPORT_RESOLVED_EVENT_KINDS.has("stop_worker"));
    check("(I) a parked worker is not in listLiveWorkers (idle/stuck watchdogs iterate only live workers)", !h.db.listLiveWorkers().some((w) => w.id === "w-p"));
    h.sessions.notifyManagerOfExitedWorker("w-p", false);
    check("(I) the exited-without-report notice is NOT filed for a parked worker", !h.db.hasWorkerEventKind("w-p", "worker_exited_without_report"));
    check("(I) archivedWithoutReport is false for a parked worker", h.sessions.isArchivedWithoutReport("w-p") === false);
    // control: an un-parked, unreported, active-lane exited worker IS noticed
    h.makeWorker("w-c", "w-mgr");
    h.db.updateTask("T-w-c", { columnKey: "in_progress" });
    h.db.setProcessState("w-c", "exited");
    h.sessions.notifyManagerOfExitedWorker("w-c", false);
    check("(I control) the same notice DOES fire for an ordinary unexpected exit", h.db.hasWorkerEventKind("w-c", "worker_exited_without_report"));
  }

  // ==================== (J) park_me ====================
  {
    const h = makeHarness();
    h.insertManager("j-mgr");
    h.makeWorker("j-w", "j-mgr"); h.makeWorker("j-q", "j-mgr");
    let noWake = null; try { h.sessions.parkSelf("j-w", {}); } catch (e) { noWake = e; }
    check("(J) the wake is MANDATORY (no minutes/wakeAt throws, nothing scheduled)", !!noWake && /exactly one of minutes or wakeAt/.test(noWake.message) && h.db.listWakesForSession("j-w").length === 0);
    const s = h.sessions.parkSelf("j-w", { minutes: 5, note: "round 3: check the state file" });
    check("(J) park_me schedules the wake and reports parkScheduled", s.parkScheduled === true && !!s.wakeId);
    check("(J) it does NOT park mid-turn (process alive, not parked yet)", h.host.isAlive("j-w") && !h.db.isWorkerParked("j-w"));
    h.sessions.handleBusyEdge("j-w", false); // the turn ends
    check("(J) at the idle edge the worker parks (process gone, parked, wake kept)", asleep(h, "j-w") && h.db.isWorkerParked("j-w") && h.db.listWakesForSession("j-w").length === 1);
    check("(J) the wake carries the worker's own note", h.db.listWakesForSession("j-w")[0].note === "round 3: check the state file");
    // refusal at park_me time: queued direction
    const origPending = h.host.pendingAgentCount.bind(h.host);
    h.host.pendingAgentCount = (id) => (id === "j-q" ? 1 : origPending(id));
    const refused = h.sessions.parkSelf("j-q", { minutes: 5 });
    check("(J) park_me refuses with queued manager direction; nothing scheduled", refused.parkScheduled === false && refused.reason === "queued-direction" && h.db.listWakesForSession("j-q").length === 0);
    h.host.pendingAgentCount = origPending;
    // refusal AT the edge: schedule, then a gate appears before the turn ends -> stays live, wake kept
    h.sessions.parkSelf("j-q", { minutes: 5 });
    const origGate = h.sessions.hasLiveGateForSession.bind(h.sessions);
    h.sessions.hasLiveGateForSession = (id) => id === "j-q" || origGate(id);
    h.sessions.handleBusyEdge("j-q", false);
    h.sessions.hasLiveGateForSession = origGate;
    check("(J) a refusal at the idle edge skips the park: still live, not parked, wake kept", h.host.isAlive("j-q") && !h.db.isWorkerParked("j-q") && h.db.listWakesForSession("j-q").length === 1);
  }
  // ==================== (K) review round 1 ====================
  {
    // (1) park -> worker_stop -> worker_resume: the park epoch ended at the retirement and stays ended.
    const h = makeHarness();
    h.insertManager("k1-mgr");
    h.makeWorker("k1-w", "k1-mgr");
    h.sessions.parkWorker("k1-mgr", "k1-w", { minutes: 10 });
    await h.sessions.stopWorker("k1-mgr", "k1-w", "hard");
    check("(K1 pre) a stop on a parked worker retires it and ends the park", h.db.isWorkerRetirementActive("k1-w") && !h.db.isWorkerParked("k1-w"));
    const r = await h.sessions.resumeWorkerForManager("k1-mgr", "k1-w", { source: "resume_tool" });
    check("(K1) worker_resume after park+stop resumed", r.resumed === true && h.host.isAlive("k1-w"));
    check("(K1) the LIVE worker does not read parked after the retirement is lifted", h.db.isWorkerParked("k1-w") === false);
    h.db.incrementTurnSeq("k1-w");
    const again = h.sessions.parkWorker("k1-mgr", "k1-w", { minutes: 10 });
    check("(K1) a later park really parks it (not alreadyParked)", again.parked === true && !again.alreadyParked && asleep(h, "k1-w") && h.db.isWorkerParked("k1-w"));
  }
  {
    // (2) recycling a PARKED worker is refused (real recycleWorker); a row with a recycle successor is never parked.
    const h = makeHarness();
    h.insertManager("k2-mgr");
    h.makeWorker("k2-w", "k2-mgr");
    h.sessions.parkWorker("k2-mgr", "k2-w", { minutes: 10 });
    let threw = null;
    try { await h.sessions.recycleWorker("k2-mgr", "k2-w", "continue the work"); } catch (e) { threw = e; }
    check("(K2) real recycleWorker on a parked worker refuses, naming worker_unpark", !!threw && /PARKED/.test(threw.message) && /worker_unpark/.test(threw.message));
    check("(K2) nothing changed: no successor, still parked, still on the rail", !h.db.hasSuccessor("k2-w") && h.db.isWorkerParked("k2-w") && !h.db.getSession("k2-w").archivedAt);
    h.db.insertSession({
      id: "k2-succ", projectId: h.P, agentId: h.agentId, engineSessionId: null, title: null, cwd: h.db.getSession("k2-w").cwd,
      processState: "exited", resumability: "resumable", busy: false, createdAt: h.now, lastActivity: h.now, lastError: null, role: "worker",
      parentSessionId: "k2-mgr", taskId: "T-k2-w", recycledFrom: "k2-w",
    });
    check("(K2) a predecessor with a recycle successor is never parked", h.db.hasWorkerEventKind("k2-w", "worker_parked") && h.db.isWorkerParked("k2-w") === false);
    check("(K2) its task is no longer held by the stale park", !/PARKED/.test(h.sessions.claimTaskWorktreeRefusal("T-k2-w") ?? ""));
  }
  {
    // (3) adopt: a dead manager whose only workers are parked; and a mixed fleet lists both in the audit ids.
    const h = makeHarness();
    h.insertManager("k3-old"); h.insertManager("k3-new");
    h.makeWorker("k3-p", "k3-old");
    h.sessions.parkWorker("k3-old", "k3-p", { minutes: 10 });
    h.db.setProcessState("k3-old", "exited");
    let res = { workerIds: [] }; let adoptErr = null;
    try { res = h.sessions.adoptOrphanedWorkers("k3-old", "k3-new"); } catch (e) { adoptErr = e; }
    check(`(K3) adopt moves a parked-only fleet (${adoptErr ? adoptErr.message : "ok"})`, res.workerIds.includes("k3-p") && h.db.getSession("k3-p").parentSessionId === "k3-new");
    check("(K3) the adopted parked worker can now be unparked by the new manager", (await h.sessions.resumeWorkerForManager("k3-new", "k3-p", { source: "unpark" })).resumed === true);
    const h2 = makeHarness();
    h2.insertManager("k3b-old"); h2.insertManager("k3b-new");
    h2.makeWorker("k3b-p", "k3b-old"); h2.makeWorker("k3b-l", "k3b-old");
    h2.sessions.parkWorker("k3b-old", "k3b-p", { minutes: 10 });
    h2.db.setProcessState("k3b-old", "exited");
    const res2 = h2.sessions.adoptOrphanedWorkers("k3b-old", "k3b-new");
    check("(K3) a mixed live+parked fleet audits BOTH ids", res2.workerIds.includes("k3b-p") && res2.workerIds.includes("k3b-l"));
  }
  {
    // (3b) a park is always bounded: no window -> the 24h maximum wake
    const h = makeHarness();
    h.insertManager("k3c-mgr");
    h.makeWorker("k3c-w", "k3c-mgr");
    const r = h.sessions.parkWorker("k3c-mgr", "k3c-w", {});
    const delta = r.wakeAt ? (new Date(r.wakeAt).getTime() - Date.now()) / 3600000 : 0;
    check("(K3b) worker_park with no window still schedules a wake near the 24h cap", r.parked === true && !!r.wakeId && delta > 23 && delta <= 24);
  }
  {
    // (4) two concurrent resumes of the SAME stopped worker: exactly one resumes, one nudge
    const h = makeHarness();
    h.insertManager("k4-mgr");
    h.makeWorker("k4-w", "k4-mgr");
    await h.sessions.stopWorker("k4-mgr", "k4-w", "hard");
    const nudges = [];
    const origNudge = h.sessions.enqueueDurableNudge.bind(h.sessions);
    h.sessions.enqueueDurableNudge = (id, role, text, ...rest) => { nudges.push({ id, text }); return origNudge(id, role, text, ...rest); };
    const both = await Promise.all([
      h.sessions.resumeWorkerForManager("k4-mgr", "k4-w", { source: "resume_tool" }),
      h.sessions.resumeWorkerForManager("k4-mgr", "k4-w", { source: "resume_tool" }),
    ]);
    check("(K4) exactly one concurrent resume wins, the other is already-live", both.filter((r) => r.resumed).length === 1 && both.filter((r) => r.reason === "already-live").length === 1);
    check("(K4) exactly one resumed nudge was queued", nudges.filter((n) => n.id === "k4-w" && /resumed you/.test(n.text)).length === 1);
  }
  {
    // (5) a dropped park wake tells the manager; a merge in flight DEFERS instead of dropping
    const h = makeHarness();
    h.insertManager("k5-mgr");
    h.makeWorker("k5-d", "k5-mgr"); h.makeWorker("k5-m", "k5-mgr");
    const captured = [];
    h.sessions.enqueueDurableNudge = (id, role, text) => { captured.push({ id, text }); };
    h.sessions.parkWorker("k5-mgr", "k5-d", { minutes: 10 });
    h.sessions.parkWorker("k5-mgr", "k5-m", { minutes: 10 });
    fs.rmSync(h.db.getSession("k5-d").cwd, { recursive: true, force: true }); // unresumable at the wake
    const origMif = h.sessions.mergeInFlightOpIdForTask.bind(h.sessions);
    h.sessions.mergeInFlightOpIdForTask = (t) => (t === "T-k5-m" ? "op-k5" : origMif(t));
    await h.wakes.tick(new Date(Date.now() + 11 * 60000));
    check("(K5) a merge in flight DEFERS the park wake (re-inserted, still parked, no wake_dropped)",
      h.db.listWakesForSession("k5-m").length === 1 && h.db.isWorkerParked("k5-m") && asleep(h, "k5-m"));
    check("(K5) the dropped wake notified the manager", captured.some((c) => c.id === "k5-mgr" && /park-wake-dropped/.test(c.text) && c.text.includes("k5-d")));
    check("(K5) the deferred one did NOT send a drop notice", !captured.some((c) => /park-wake-dropped/.test(c.text) && c.text.includes("k5-m")));
    // dead / archived rows never hold a task
    const h2 = makeHarness();
    h2.insertManager("k5b-mgr");
    h2.makeWorker("k5b-w", "k5b-mgr", { taskId: "T-k5b" });
    h2.sessions.parkWorker("k5b-mgr", "k5b-w", { minutes: 10 });
    check("(K5 control) the parked worker holds its task", /PARKED/.test(h2.sessions.claimTaskWorktreeRefusal("T-k5b") ?? ""));
    h2.db.setResumability("k5b-w", "dead");
    // Reversed on purpose (card 20ddf9da): a park's protection rests on the park, not on the resume stamp, so a
    // wrongly stamped parked worker keeps its worktree. worker_stop ends it.
    check("(K5) a dead parked row still holds the task", /PARKED/.test(h2.sessions.claimTaskWorktreeRefusal("T-k5b") ?? ""));
  }
  {
    // (7) parkedWakeAt reads the park's OWN wake, not an earlier wake_me
    const h = makeHarness();
    h.insertManager("k7-mgr");
    h.makeWorker("k7-w", "k7-mgr");
    const r = h.sessions.parkWorker("k7-mgr", "k7-w", { minutes: 60 });
    h.db.insertWake({ id: "k7-wakeme", sessionId: "k7-w", wakeAt: new Date(Date.now() + 5 * 60000).toISOString(), note: "wake_me", createdAt: h.now });
    const own = h.db.getParkWakeForSession("k7-w");
    check("(K7) the park's own wake is returned (not the earlier wake_me)", own?.id === r.wakeId && own?.wakeAt === r.wakeAt);
  }
  {
    // (8) reparent control with a non-parked EXITED but UNARCHIVED worker (SQL alone does not exclude it)
    const h = makeHarness();
    h.insertManager("k8-old"); h.insertManager("k8-new");
    h.makeWorker("k8-p", "k8-old"); h.makeWorker("k8-x", "k8-old");
    h.sessions.parkWorker("k8-old", "k8-p", { minutes: 10 });
    h.db.setProcessState("k8-x", "exited");
    check("(K8 pre) the control is exited and NOT archived", !h.db.getSession("k8-x").archivedAt && !h.db.isWorkerParked("k8-x"));
    h.db.reparentLiveWorkers("k8-old", "k8-new");
    check("(K8) the parked worker moved", h.db.getSession("k8-p").parentSessionId === "k8-new");
    check("(K8) an exited, unarchived, non-parked worker is NOT moved", h.db.getSession("k8-x").parentSessionId === "k8-old");
  }
  // ==================== (K) review round 2 ====================
  {
    // (1a) killAllWorkers retires a PARKED worker too: its wake is gone, so even after the pause is lifted it never resumes
    const h = makeHarness();
    h.insertManager("k9-mgr");
    h.makeWorker("k9-p", "k9-mgr"); h.makeWorker("k9-l", "k9-mgr");
    const r = h.sessions.parkWorker("k9-mgr", "k9-p", { minutes: 10 });
    check("(K9 pre) the control is parked with a wake and the sibling is live", r.parked === true && h.db.isWorkerParked("k9-p") && h.db.listWakesForSession("k9-p").length === 1 && h.host.isAlive("k9-l"));
    const n = await h.sessions.killAllWorkers();
    check("(K9) killAll reports the live worker it hard-stopped", n === 1 && asleep(h, "k9-l"));
    check("(K9) the parked worker is retired, no longer parked, its wake cancelled", h.db.isWorkerRetirementActive("k9-p") && !h.db.isWorkerParked("k9-p") && h.db.listWakesForSession("k9-p").length === 0);
    h.control.resume("global");
    await h.wakes.tick(new Date(Date.now() + 11 * 60000));
    check("(K9) after unpause and a tick past the old wake it is still NOT live", asleep(h, "k9-p"));
  }
  {
    // (1b) a latched pause (global, then the manager's own) DEFERS a due park wake; unpausing releases it
    const h = makeHarness();
    h.insertManager("k10-mgr");
    h.makeWorker("k10-g", "k10-mgr"); h.makeWorker("k10-m", "k10-mgr");
    h.sessions.parkWorker("k10-mgr", "k10-g", { minutes: 10 });
    h.sessions.parkWorker("k10-mgr", "k10-m", { minutes: 10 });
    const late = new Date(Date.now() + 11 * 60000);
    h.control.pause("global");
    await h.wakes.tick(late);
    check("(K10) a global pause defers the due park wake (kept, still parked, not live, no wake_dropped)",
      asleep(h, "k10-g") && h.db.isWorkerParked("k10-g") && h.db.listWakesForSession("k10-g").length === 1
      && !h.db.listEvents("k10-g").some((e) => e.kind === "wake_dropped"));
    h.control.resume("global");
    h.control.pause("k10-mgr");
    await h.wakes.tick(late);
    check("(K10) the PARENT manager's own pause defers it too", asleep(h, "k10-m") && h.db.isWorkerParked("k10-m") && h.db.listWakesForSession("k10-m").length === 1);
    h.control.resume("k10-mgr");
    await h.wakes.tick(late);
    check("(K10) unpausing releases it: both resume, parks cleared", h.host.isAlive("k10-g") && h.host.isAlive("k10-m") && !h.db.isWorkerParked("k10-g") && !h.db.isWorkerParked("k10-m"));
  }
  {
    // (3) every transient in-flight claim kind defers the park wake (typed, not message-matched): spawn/recycle AND merge
    const h = makeHarness();
    h.insertManager("k11-mgr");
    h.makeWorker("k11-s", "k11-mgr"); h.makeWorker("k11-m", "k11-mgr"); h.makeWorker("k11-d", "k11-mgr");
    h.sessions.parkWorker("k11-mgr", "k11-s", { minutes: 10 });
    h.sessions.parkWorker("k11-mgr", "k11-m", { minutes: 10 });
    h.sessions.parkWorker("k11-mgr", "k11-d", { minutes: 10 });
    h.sessions.inFlightSpawnTaskIds.add("T-k11-s");
    const origMif = h.sessions.mergeInFlightOpIdForTask.bind(h.sessions);
    h.sessions.mergeInFlightOpIdForTask = (t) => (t === "T-k11-m" ? "op-k11" : origMif(t));
    fs.rmSync(h.db.getSession("k11-d").cwd, { recursive: true, force: true });
    const captured = [];
    h.sessions.enqueueDurableNudge = (id, role, text) => { captured.push({ id, text }); };
    await h.wakes.tick(new Date(Date.now() + 11 * 60000));
    check("(K11) a spawn/recycle in flight DEFERS (wake re-inserted, still parked)", h.db.listWakesForSession("k11-s").length === 1 && h.db.isWorkerParked("k11-s") && asleep(h, "k11-s"));
    check("(K11) a merge in flight DEFERS (wake re-inserted, still parked)", h.db.listWakesForSession("k11-m").length === 1 && h.db.isWorkerParked("k11-m") && asleep(h, "k11-m"));
    check("(K11 control) a non-transient failure still DROPS with a manager notice", h.db.listWakesForSession("k11-d").length === 0 && captured.some((c) => /park-wake-dropped/.test(c.text) && c.text.includes("k11-d")));
    check("(K11) neither deferred worker sent a drop notice", !captured.some((c) => /park-wake-dropped/.test(c.text) && (c.text.includes("k11-s") || c.text.includes("k11-m"))));
    h.sessions.inFlightSpawnTaskIds.delete("T-k11-s");
  }
  {
    // (4) a resume() that is NOT the manager core (human REST /resume, restart mid-stop) deletes the park's own wake
    const h = makeHarness();
    h.insertManager("k12-mgr");
    h.makeWorker("k12-w", "k12-mgr");
    h.db.insertWake({ id: "k12-wakeme", sessionId: "k12-w", wakeAt: new Date(Date.now() + 5 * 60000).toISOString(), note: "wake_me", createdAt: h.now });
    const r = h.sessions.parkWorker("k12-mgr", "k12-w", { minutes: 10 });
    check("(K12 pre) the park's own wake and an unrelated wake_me both pend", !!h.db.getWake(r.wakeId) && h.db.listWakesForSession("k12-w").length === 2);
    h.sessions.resume("k12-w");
    check("(K12) the plain resume ended the park and deleted the park's OWN wake", h.host.isAlive("k12-w") && !h.db.isWorkerParked("k12-w") && !h.db.getWake(r.wakeId));
    check("(K12) the unrelated wake_me is untouched", !!h.db.getWake("k12-wakeme"));
  }
  {
    // (5) a park at the pending-wake maximum is a structured refusal (nothing changed), for worker_park and park_me
    const h = makeHarness();
    h.insertManager("k13-mgr");
    h.makeWorker("k13-w", "k13-mgr"); h.makeWorker("k13-s", "k13-mgr");
    for (let i = 0; i < 10; i++) for (const id of ["k13-w", "k13-s"]) h.db.insertWake({ id: `k13-${id}-${i}`, sessionId: id, wakeAt: new Date(Date.now() + 600000).toISOString(), note: "n", createdAt: h.now });
    const r = h.sessions.parkWorker("k13-mgr", "k13-w", { minutes: 10 });
    check("(K13) worker_park at the wake maximum refuses with too-many-wakes", r.parked === false && r.refused === true && r.reason === "too-many-wakes");
    check("(K13) nothing changed: still live, not parked, still 10 wakes", h.host.isAlive("k13-w") && !h.db.isWorkerParked("k13-w") && h.db.listWakesForSession("k13-w").length === 10);
    const s = h.sessions.parkSelf("k13-s", { minutes: 10 });
    check("(K13) park_me at the wake maximum refuses with too-many-wakes", s.parkScheduled === false && s.reason === "too-many-wakes" && h.db.listWakesForSession("k13-s").length === 10);
  }
} catch (e) {
  console.error("UNEXPECTED", e);
  failures++;
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
process.exit(failures === 0 ? 0 : 1);

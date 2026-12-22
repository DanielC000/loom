import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// The automatic dist-importer advisory must never delay merge or landing-check work (card 64ec5bef). Real GateSemaphore and
// real SessionService; only the check's own cut/build/run-set/remove steps are stubbed (the distImporterCheck* seams, as in
// dist-importer-supersede.mjs). Every await on a promise this file does not control is bounded, so a regression goes RED on
// a NAMED line instead of hanging.
//
//   (1) PREEMPT: advisory RUNNING + cap saturated + a merge queues => the merge is admitted WITHOUT any holder releasing; the
//       advisory settles as cancelled+preempted (never a failure, no failure/cancel nudge), then re-queues behind the merge
//       and re-runs at the SAME sha/modules once the merge is done (never lost).
//   (2) a queued LANDING CHECK (low tier, landingCheckOnly) preempts too; a plain low-tier worker self-check does NOT.
//   (3) HOLD: with FREE cap but a queued merge blocked on the per-repo guard, an arriving advisory is NOT admitted
//       (advisoryDeferred shows in gate_queue); it runs as soon as the real work is admitted.
//   (4) cancelling that queued merge releases the held advisory at once (no wait for an unrelated release).
//   (5) idle queue: an advisory runs immediately and is never marked deferred.
//
// Run: 1) build (pnpm build), 2) node test/dist-importer-preempt.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup } from "./_tmp-fixture.mjs";
import { waitUntil, deferred } from "./_wait.mjs";

process.env.LOOM_HOME = path.join(os.tmpdir(), `lm-dipre-${Date.now().toString(36)}-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
registerForCleanup(process.env.LOOM_HOME);
delete process.env.LOOM_SUPERVISED;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { isAdvisoryPreemptReason } = await import("../dist/orchestration/gate-semaphore.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
async function bounded(p, label, timeoutMs = 15_000) {
  const s = { done: false };
  p.then(() => { s.done = true; }, () => { s.done = true; });
  try { await waitUntil(() => s.done, { label, timeoutMs }); }
  catch { console.log(`FAIL  ${label} (did not settle within ${timeoutMs}ms)`); process.exit(1); }
  return p;
}
/** A FAST, labelled assertion that a loop promise ended: a miss is one FAIL line (after 3 s) and the file carries on — it never aborts the rest of the run. */
async function ended(e, p, label, ms = 3_000) {
  const s = { d: false };
  p.then(() => { s.d = true; }, () => { s.d = true; });
  let ok = true;
  try { await waitUntil(() => s.d, { label, timeoutMs: ms }); } catch { ok = false; }
  check(label, ok);
  if (!ok) e.cancelAdvisories(); // unblock the leftover run so the next scenario starts clean
  return ok;
}
const lb = (p, label) => ({ then: (res, rej) => bounded(p, label).then(res, rej) });
const GIT_ID = "-c user.email=dipre@loom -c user.name=dipre";
const now = new Date().toISOString();
const sfx = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

const REPO = path.join(os.tmpdir(), `lm-dipre-repo-${sfx}`);
registerForCleanup(REPO);
fs.mkdirSync(REPO, { recursive: true });
fs.writeFileSync(path.join(REPO, "README.md"), "# dipre\n");
execSync("git init -q -b main", { cwd: REPO });
commitAll(REPO, "init", GIT_ID);

const dbs = [];
let n = 0;
function mkEnv(wantCap = 2, opts = {}) {
  n++;
  const P = { projId: `dipre-p${n}-${sfx}`, agentId: `dipre-a${n}-${sfx}`, mgrId: `dipre-m${n}-${sfx}` };
  const db = new Db(path.join(os.tmpdir(), `lm-dipre-db${n}-${sfx}.db`)); dbs.push(db);
  db.setPlatformConfig({ maxConcurrentGates: wantCap }); // the advisory + every helper below read this same live cap
  db.insertProject({ id: P.projId, name: "DIPRE", repoPath: REPO, vaultPath: REPO, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: P.agentId, projectId: P.projId, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({ id: P.mgrId, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: os.tmpdir(), processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  const rec = { cuts: [], builds: 0, nudges: [] };
  const sessions = new SessionService(db, {
    stop() {}, isAlive() { return false; }, enqueueStdin() { return { delivered: true }; },
    getPersistablePendingSnapshot: () => ({ texts: [], holds: {}, mintedAt: {} }), isComposerDirty: () => false,
  }, new OrchestrationControl(), {
    gateCancelVerifyMs: 100,
    runGate: async () => ({ passed: true, steps: [] }),
    reapWorktreeProcesses: async () => ({ killedPids: [] }),
    distImporterCheckCreateWorktree: async (_r, _p, taskId, _o, repoKey, sha) => {
      const wt = fs.mkdtempSync(path.join(os.tmpdir(), "lm-dipre-wt-"));
      registerForCleanup(wt);
      rec.cuts.push({ taskId, repoKey, sha });
      return { worktreePath: wt, branch: `loom/dipre-${rec.cuts.length}` };
    },
    // The build parks until the run is ABORTED (a preempt or a test cleanup) — a "long-running advisory".
    distImporterCheckBuild: async (_wt, signal) => {
      rec.builds++;
      // `ignoreAbort`: the FIRST build ignores the abort until the test releases it (a phase that does not observe the signal), so a test can act
      // while the preempted advisory is still unwinding. Later builds park until aborted as usual.
      if (opts.ignoreAbort && rec.builds === 1) { await new Promise((res) => { rec.releaseBuild = res; }); return { ok: true }; }
      await new Promise((res) => { if (signal?.aborted) return res(); signal?.addEventListener("abort", () => res(), { once: true }); });
      return { ok: true };
    },
    distImporterCheckComputeRunSet: async () => ({ ok: true, candidates: [{ path: "packages/daemon/test/a.mjs", touchedCount: 1 }], corpusSize: 4 }),
    distImporterCheckRemoveWorktree: async () => ({ removed: true, wedged: false, aborted: false }),
    distImporterCheckListCheckedOutBranches: async () => new Set(),
  });
  const origEnq = sessions.enqueueDurableMessage.bind(sessions);
  sessions.enqueueDurableMessage = (id, text, ctx) => { rec.nudges.push({ id, text }); return origEnq(id, text, ctx); };
  const cap = sessions.gateQueueForManager(P.projId).cap;
  const sem = sessions.gateSemaphore;
  const hold = (gateType) => {
    const d = deferred(); const started = deferred();
    const run = sem.runExclusive(cap, { gateType, projectId: P.projId, sessionId: P.mgrId, taskId: null, branch: null, opId: `${gateType}-h-${Math.random().toString(36).slice(2, 8)}` },
      async () => { started.resolve(); await d.promise; return "ok"; }, "high").catch(() => "rejected");
    return { run: lb(run, "holder settled"), release: () => d.resolve(), started: lb(started.promise, "holder admitted") };
  };
  /** A gate whose body the test controls; `priority` and `extra` let the test shape merge / landing-check / self-check entries. */
  const gate = (gateType, extra = {}, priority = "high") => {
    const fin = deferred(); const started = deferred();
    const opId = `${gateType}-g-${Math.random().toString(36).slice(2, 8)}`;
    const run = sem.runExclusive(cap, { gateType, projectId: P.projId, sessionId: P.mgrId, taskId: null, branch: null, opId, ...extra },
      async () => { started.resolve(); await fin.promise; return { passed: true, steps: [] }; }, priority).then((v) => ({ ok: true, v }), (err) => ({ ok: false, err }));
    return { run: lb(run, `gate ${opId} settled`), started: lb(started.promise, `gate ${opId} admitted`), opId, finish: () => fin.resolve() };
  };
  const advisoryEntries = () => sem.snapshot().entries.filter((x) => x.distImporterCheckOnly);
  const kick = (sha, paths) => lb(sessions.enqueueDistImporterCheck(P.projId, "primary", REPO, P.mgrId, sha, paths), `advisory check ${sha.slice(0, 4)} settled`);
  const events = () => db.listEvents(P.mgrId).filter((x) => x.kind === "worker_gate" && x.detail?.distImporterCheckOnly === true);
  const queuedOpIds = () => sem.snapshot().entries.filter((x) => x.phase === "queued").map((x) => x.opId);
  const cancelAdvisories = () => advisoryEntries().forEach((x) => { if (x.phase === "running") sem.cancelRunning(x.id, "test cleanup"); else sem.cancelQueued(x.id, "manual", "test cleanup"); });
  const kickRaw = (sha, paths) => sessions.enqueueDistImporterCheck(P.projId, "primary", REPO, P.mgrId, sha, paths);
  return { P, db, sessions, sem, rec, cap, hold, gate, advisoryEntries, kick, kickRaw, events, queuedOpIds, cancelAdvisories };
}
const D = (m) => `packages/daemon/dist/${m}.js`;
const A = "a".repeat(40);

check("(0) isAdvisoryPreemptReason matches only the preempt prefix", isAdvisoryPreemptReason("preempted by queued merge abcd1234") && !isAdvisoryPreemptReason("cancelled by manager x via gate_cancel") && !isAdvisoryPreemptReason(undefined));

// ── (1) PREEMPT: running advisory + saturated cap + queued merge (cap 1 = the 2026-12-22 incident shape; cap 2 = owner default) ──
for (const wantCap of [1, 2]) {
  const e = mkEnv(wantCap);
  const cap = e.cap;
  check(`(1/cap${wantCap}) the env really resolved cap ${wantCap}`, cap === wantCap);
  const adv = e.kick(A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1, { label: "(1) advisory running" });
  const holders = [];
  for (let i = 0; i < cap - 1; i++) { const h = e.hold("deploy"); await h.started; holders.push(h); }
  check("(1) precondition: the cap is saturated (advisory + holders)", e.sem.snapshot().active === cap);
  const advEntry = e.advisoryEntries()[0];
  const g = e.gate("merge", { repoPath: REPO });
  await g.started; // admitted with NO holder released: only a preempt can have freed its slot
  check("(1) the merge was admitted without waiting out the advisory (no holder released)", e.sem.snapshot().entries.some((x) => x.opId === g.opId && x.phase === "running") && holders.length === cap - 1);
  await waitUntil(() => e.events().length === 1, { label: "(1) the preempted advisory recorded its settle event" });
  const ev = e.events();
  check("(1) the advisory settled as cancelled + PREEMPTED, never a failure", ev.length === 1 && ev[0].detail.cancelled === true && ev[0].detail.preempted === true && ev[0].detail.mechanismLike !== true && ev[0].detail.passed !== false && /^preempted by queued merge/.test(ev[0].detail.cancelDetail));
  check("(1) no nudge to the manager (not a cancel notice, not a failure)", e.rec.nudges.filter((x) => x.id === e.P.mgrId).length === 0);
  check("(1) the old advisory entry is gone and it re-queued BEHIND the merge (not running, not lost)", !e.advisoryEntries().some((x) => x.id === advEntry.id) && e.advisoryEntries().length === 1 && e.advisoryEntries()[0].phase === "queued" && e.rec.builds === 1);
  g.finish(); await g.run;
  await waitUntil(() => e.rec.builds === 2, { label: "(1) the preempted advisory re-ran after the merge" });
  check("(1) it re-ran at the SAME sha and modules (never lost)", e.rec.cuts.length === 2 && e.rec.cuts[1].sha === A && [...e.sessions.activeDistImporterRuns.values()].every((r) => r.landedSha === A && JSON.stringify(r.touchedDistPaths) === JSON.stringify([D("foo")])));
  e.cancelAdvisories(); await adv;
  holders.forEach((h) => h.release()); await Promise.all(holders.map((h) => h.run));
}

// ── (2) a queued LANDING CHECK preempts; a plain low-tier worker self-check does not ─────────────────────
for (const wantCap of [1, 2]) {
  const e = mkEnv(wantCap);
  const cap = e.cap;
  const adv = e.kick(A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1, { label: "(2) advisory running" });
  const holders = [];
  for (let i = 0; i < cap - 1; i++) { const h = e.hold("deploy"); await h.started; holders.push(h); }
  const selfCheck = e.gate("worker", {}, "low");
  await waitUntil(() => e.queuedOpIds().includes(selfCheck.opId), { label: "(2) self-check queued" });
  check("(2) a plain low-tier worker self-check does NOT preempt the advisory", e.advisoryEntries()[0].phase === "running" && e.events().length === 0);
  // Withdraw the self-check so the landing check (same low tier, FIFO) is the one the freed slot goes to.
  e.sem.cancelQueued(e.sem.snapshot().entries.find((x) => x.opId === selfCheck.opId).id, "manual", "test");
  await selfCheck.run;
  const lc = e.gate("worker", { landingCheckOnly: true }, "low");
  await lc.started;
  await waitUntil(() => e.events().length === 1, { label: "(2) the preempted advisory recorded its settle event" });
  check("(2) a queued landing check (low tier) preempts it and is admitted", e.events().length === 1 && e.events()[0].detail.preempted === true);
  lc.finish(); await lc.run;
  await waitUntil(() => e.rec.builds === 2, { label: "(2) the advisory re-ran after the real work" });
  e.cancelAdvisories(); await adv;
  holders.forEach((h) => h.release()); await Promise.all(holders.map((h) => h.run));
}

// ── (3)+(4) HOLD: free cap, queued merge blocked on the per-repo guard ──────────────────────────────────
{
  const e = mkEnv(2);
  const cap = e.cap;
  const m1 = e.gate("merge", { repoPath: REPO });
  await m1.started;
  // A batch-fallback merge: still "real work" and still repo-guard contended, but (unlike an ordinary full merge) it does not
  // SUPERSEDE a queued advisory on admission, so this scenario isolates the hold from the supersede path.
  const m2 = e.gate("merge", { repoPath: REPO, fallbackOfBatchOpId: "batch-op-1" });
  await waitUntil(() => e.queuedOpIds().includes(m2.opId), { label: "(3) second merge queued on the repo guard" });
  check("(3) precondition: cap has headroom but the merge is queued (repo guard)", e.sem.snapshot().active < cap && e.sem.snapshot().entries.find((x) => x.opId === m2.opId).repoContended === true);
  const adv = e.kick(A, [D("foo")]);
  await waitUntil(() => e.advisoryEntries().length === 1, { label: "(3) advisory registered" });
  check("(3) the advisory is NOT admitted ahead of the waiting merge (no build, still queued) despite free cap", e.advisoryEntries()[0].phase === "queued" && e.rec.builds === 0 && e.rec.cuts.length === 0);
  check("(3) the snapshot marks it deferred; gate_queue shows advisoryDeferred:true on that entry only", e.advisoryEntries()[0].advisoryDeferred === true
    && e.sessions.gateQueueForManager(e.P.projId).queued.filter((x) => x.advisoryDeferred === true).length === 1
    && e.sessions.gateQueueForManager(e.P.projId).queued.find((x) => x.distImporterCheckOnly)?.advisoryDeferred === true
    && !("advisoryDeferred" in e.sessions.gateQueueForManager(e.P.projId).queued.find((x) => x.opId === m2.opId)));
  m1.finish(); await m1.run;
  await m2.started;
  await waitUntil(() => e.rec.builds === 1, { label: "(3) the advisory ran once the real work was admitted" });
  check("(3) the advisory runs when no real work is waiting (not deferred any more)", e.advisoryEntries()[0].phase === "running" && e.advisoryEntries()[0].advisoryDeferred === false);
  m2.finish(); await m2.run;
  e.cancelAdvisories(); await adv;
}
{
  const e = mkEnv();
  const m1 = e.gate("merge", { repoPath: REPO });
  await m1.started;
  const m2 = e.gate("merge", { repoPath: REPO });
  await waitUntil(() => e.queuedOpIds().includes(m2.opId), { label: "(4) second merge queued" });
  const adv = e.kick(A, [D("foo")]);
  await waitUntil(() => e.advisoryEntries().length === 1, { label: "(4) advisory registered" });
  check("(4) held while the merge waits", e.advisoryEntries()[0].phase === "queued" && e.rec.builds === 0);
  const m2Id = e.sem.snapshot().entries.find((x) => x.opId === m2.opId).id;
  check("(4) the queued merge is cancelled", e.sem.cancelQueued(m2Id, "manual", "test"));
  await waitUntil(() => e.rec.builds === 1, { label: "(4) the held advisory was released the moment the real work left the queue" });
  check("(4) ...while m1 still runs (no unrelated release was needed)", e.sem.snapshot().entries.some((x) => x.opId === m1.opId && x.phase === "running"));
  await m2.run;
  m1.finish(); await m1.run;
  e.cancelAdvisories(); await adv;
}

// ── (6) a preempt that lands while a daemon restart's pre-empt is in force rides the restart's refire set (never dropped) ──
{
  const e = mkEnv(1);
  const adv = e.kick(A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1, { label: "(6) advisory running" });
  e.sessions.distImporterPaused = true; // what preemptAdvisoryDistImporterChecks sets first; the drain after a run must NOT re-queue
  const g = e.gate("merge", { repoPath: REPO });
  await g.started;
  await waitUntil(() => e.sessions.distImporterPausedArrivals.size === 1, { label: "(6) the preempted landing was folded into the paused arrivals" });
  const arrival = [...e.sessions.distImporterPausedArrivals.values()][0];
  check("(6) the preempted landing's modules ride the refire set", [...arrival.paths].join() === D("foo") && arrival.managerSessionId === e.P.mgrId);
  await adv;
  check("(6) and nothing re-queued while paused", e.advisoryEntries().length === 0 && e.rec.builds === 1);
  g.finish(); await g.run;
}

// ── (7) B1: a HELD advisory must not reserve a slot for cross-project fair share (reviewer probe P1) ───────
{
  const { GateSemaphore } = await import("../dist/orchestration/gate-semaphore.js");
  const sem = new GateSemaphore(); const cap = 2;
  const mk = (d, prio) => {
    const fin = deferred(); const st = { started: false };
    const p = sem.runExclusive(cap, { taskId: null, branch: null, sessionId: "s", ...d }, async () => { st.started = true; await fin.promise; return "ok"; }, prio).catch(() => "x");
    return { st, release: () => fin.resolve(), p };
  };
  const tick = () => new Promise((r) => setTimeout(r, 20));
  const mb1 = mk({ gateType: "merge", projectId: "B", repoPath: "/rB", opId: "mb1" }, "high"); await tick();
  const mb2 = mk({ gateType: "merge", projectId: "B", repoPath: "/rB", opId: "mb2" }, "high"); await tick(); // repo-blocked behind mb1
  const adv = mk({ gateType: "worker", projectId: "A", opId: "adv", distImporterCheckOnly: true, advisoryRepoPath: "/rA" }, "low"); await tick(); // HELD (real work queued)
  const mb3 = mk({ gateType: "merge", projectId: "B", repoPath: "/rB2", opId: "mb3" }, "high");
  await waitUntil(() => mb3.st.started, { label: "(7) B1: mb3 (other repo) admitted beside the idle slot", timeoutMs: 3000 }).catch(() => {});
  check("(7) B1: project B's real work (mb3, other repo) is admitted AT ONCE with a held foreign advisory present (active 2 of 2, not blocked by fair share)", mb3.st.started === true && sem.snapshot().active === 2);
  check("(7) B1: the advisory itself stayed held", adv.st.started === false);
  mb1.release(); mb2.release(); mb3.release(); await tick(); adv.release(); await tick();
}

// ── (8) M1: no pointless preempt for real work that cannot use the freed slot (reviewer probe P2) ───────
{
  const { GateSemaphore } = await import("../dist/orchestration/gate-semaphore.js");
  const sem = new GateSemaphore(); const cap = 2;
  const mk = (d, prio) => {
    const fin = deferred(); const st = { started: false, aborted: null };
    const p = sem.runExclusive(cap, { taskId: null, branch: null, sessionId: "s", ...d }, async (_s, sig) => {
      st.started = true; sig.addEventListener("abort", () => { st.aborted = sig.reason; }, { once: true }); await fin.promise; return "ok";
    }, prio).catch(() => "x");
    return { st, release: () => fin.resolve(), p };
  };
  const tick = () => new Promise((r) => setTimeout(r, 20));
  const m1 = mk({ gateType: "merge", projectId: "L", repoPath: "/rL", opId: "m1" }, "high"); await tick();
  const adv = mk({ gateType: "worker", projectId: "L", opId: "adv", distImporterCheckOnly: true, advisoryRepoPath: "/rOther" }, "low"); await tick();
  const m2 = mk({ gateType: "merge", projectId: "L", repoPath: "/rL", opId: "m2" }, "high"); // same repo as m1: repo-blocked, cannot use a freed slot
  await waitUntil(() => sem.snapshot().entries.some((x) => x.opId === "m2" && x.phase === "queued"), { label: "(8) m2 is queued (the preempt decision is made synchronously on enqueue)" });
  check("(8) M1: a same-repo (repo-blocked) merge does NOT abort the running advisory", adv.st.aborted === null && adv.st.started === true && m2.st.started === false);
  const m3 = mk({ gateType: "merge", projectId: "L", repoPath: "/rM3", opId: "m3" }, "high"); await tick(); // a DIFFERENT repo: it CAN use the slot
  check("(8) M1 control: a merge that could use the slot DOES preempt it", typeof adv.st.aborted === "string" && /^preempted by queued merge/.test(adv.st.aborted));
  adv.release(); m1.release(); m2.release(); m3.release(); await tick(); await tick();
}

// ── (9) M2: a manager's gate_cancel that lands after a preempt is a MANUAL cancel (no re-queue) ─────────
{
  const e = mkEnv(1, { ignoreAbort: true });
  const adv = e.kickRaw(A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1 && e.rec.releaseBuild, { label: "(9) advisory running (build ignoring aborts)" });
  const advOpId = e.advisoryEntries()[0].opId;
  const g = e.gate("merge", { repoPath: REPO });
  await waitUntil(() => e.advisoryEntries()[0]?.opId === advOpId && e.sem.registry.get(e.advisoryEntries()[0].id).controller.signal.aborted, { label: "(9) the advisory was preempted (still unwinding)" });
  const r = await e.sessions.cancelGateOp(e.P.mgrId, advOpId, { scope: { kind: "project" } });
  check("(9) M2: the manager's gate_cancel of the preempted-but-unwinding advisory is accepted", r.outcome === "cancel_signalled" || r.outcome === "cancelled");
  e.rec.releaseBuild(); // the build finally returns
  await g.started;
  g.finish(); await g.run;
  await ended(e, adv, "(9) M2: the advisory loop ended (the manual cancel was NOT overridden by a re-queue)");
  check("(9) M2: it never re-ran (one build), and the settle event says manual-cancel-after-preempt", e.rec.builds === 1 && e.events().length === 1 && e.events()[0].detail.manualCancelAfterPreempt === true);
  check("(9) M2: the canceller (the manager itself) is not echoed a cancel notice", e.rec.nudges.filter((x) => x.id === e.P.mgrId && /cancelled before it produced/.test(x.text)).length === 0);
}

// ── (10) M3: switching the project to "off" stops the re-queue of a preempted advisory AND the follow-up drain ──
{
  const e = mkEnv(1, { ignoreAbort: true });
  const adv = e.kickRaw(A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1 && e.rec.releaseBuild, { label: "(10) advisory running" });
  const g = e.gate("merge", { repoPath: REPO });
  await waitUntil(() => e.sem.registry.get(e.advisoryEntries()[0].id).controller.signal.aborted, { label: "(10) preempted" });
  const p = e.db.getProject(e.P.projId);
  e.db.setProjectConfig(e.P.projId, { orchestration: { ...p.config.orchestration, distImporterAdvisory: "off" } });
  e.rec.releaseBuild(); await g.started; g.finish(); await g.run;
  await ended(e, adv, "(10) M3: with the project switched OFF the preempted advisory is not re-queued (loop ended)");
  check("(10) M3: no re-run for an \"off\" project after a preempt", e.rec.builds === 1 && e.advisoryEntries().length === 0);
}
{
  const e = mkEnv(1);
  const adv = e.kickRaw(A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1, { label: "(10b) advisory running" });
  void e.sessions.enqueueDistImporterCheck(e.P.projId, "primary", REPO, e.P.mgrId, "b".repeat(40), [D("bar")]); // folds into the follow-up batch
  const p = e.db.getProject(e.P.projId);
  e.db.setProjectConfig(e.P.projId, { orchestration: { ...p.config.orchestration, distImporterAdvisory: "off" } });
  e.cancelAdvisories();
  await ended(e, adv, "(10b) M3: the follow-up drain does not start a run for an \"off\" project (loop ended)");
  check("(10b) M3: the folded landing was dropped, not run", e.rec.builds === 1 && e.advisoryEntries().length === 0);
}

// ── (11)-(13): GateSemaphore-level shapes (re-review probes p3/p4) ───────────────────────────────────────
const { GateSemaphore: GS } = await import("../dist/orchestration/gate-semaphore.js");
const rawMk = (sem, cap, d, prio, holdRepo = false) => {
  const fin = deferred(); const st = { started: false, aborted: null };
  const p = sem.runExclusive(cap, { taskId: null, branch: null, sessionId: "s", ...d }, async (_s, sig, _h, _g, holdRepoGuardOnExit) => {
    st.started = true; sig.addEventListener("abort", () => { st.aborted = sig.reason; fin.resolve(); }, { once: true });
    if (holdRepo) holdRepoGuardOnExit();
    await fin.promise; return "ok";
  }, prio).catch(() => "x");
  return { st, release: () => fin.resolve(), p };
};
const tick20 = () => new Promise((r) => setTimeout(r, 20));
const queuedHas = (sem, opId) => sem.snapshot().entries.some((x) => x.opId === opId && x.phase === "queued");

// (11) re-review blocker: a real waiter blocked ONLY by its own project's running advisory (fair share) must still preempt it
{
  const sem = new GS(); const cap = 2;
  const adv = rawMk(sem, cap, { gateType: "worker", projectId: "P", opId: "adv", distImporterCheckOnly: true }, "low"); await waitUntil(() => adv.st.started, { label: "(11) adv running" });
  const q0 = rawMk(sem, cap, { gateType: "worker", projectId: "Q", opId: "q0", worktreePath: "/w0" }, "low"); await waitUntil(() => q0.st.started, { label: "(11) q0 running" });
  const q1 = rawMk(sem, cap, { gateType: "worker", projectId: "Q", opId: "q1", worktreePath: "/w1" }, "low");
  await waitUntil(() => queuedHas(sem, "q1"), { label: "(11) q1 queued" }); // a foreign waiter that IS admissible: P is now share-limited to ceil(cap/2)=1
  const mP = rawMk(sem, cap, { gateType: "merge", projectId: "P", opId: "mP", repoPath: "/rP" }, "high");
  await waitUntil(() => queuedHas(sem, "mP"), { label: "(11) mP queued" });
  check("(11) a high-tier merge blocked only by its OWN project's advisory (fair share) preempts that advisory", typeof adv.st.aborted === "string" && /^preempted by queued merge/.test(adv.st.aborted));
  await waitUntil(() => mP.st.started, { label: "(11) mP admitted", timeoutMs: 3000 }).catch(() => {});
  check("(11) ...and the merge is admitted ahead of the foreign low-tier self-check backlog", mP.st.started === true && q1.st.started === false);
  for (const x of [adv, q0, q1, mP]) x.release(); await tick20();
}

// (12) over-preempt: waiters that exclude each other count once
{
  const sem = new GS(); const cap = 2;
  const a1 = rawMk(sem, cap, { gateType: "worker", projectId: "L", opId: "a1", distImporterCheckOnly: true }, "low");
  const a2 = rawMk(sem, cap, { gateType: "worker", projectId: "L", opId: "a2", distImporterCheckOnly: true }, "low");
  await waitUntil(() => a1.st.started && a2.st.started, { label: "(12) both advisories running" });
  const m1 = rawMk(sem, cap, { gateType: "merge", projectId: "L", opId: "m1", repoPath: "/rSame" }, "high");
  const m2 = rawMk(sem, cap, { gateType: "merge", projectId: "L", opId: "m2", repoPath: "/rSame" }, "high");
  await waitUntil(() => queuedHas(sem, "m2") || m1.st.started, { label: "(12) both merges arrived" });
  await waitUntil(() => m1.st.started, { label: "(12) one merge admitted", timeoutMs: 3000 }).catch(() => {});
  const abortedCount = [a1, a2].filter((a) => a.st.aborted !== null).length;
  check("(12) two queued merges on the SAME repo abort exactly ONE advisory (not two for one usable slot)", abortedCount === 1 && m1.st.started === true && m2.st.started === false);
  for (const x of [a1, a2, m1, m2]) x.release(); await tick20();
}

// (13) a preempt fired from grantNext's RE-evaluation: the waiter becomes admissible later (a squash repo hold ends), cap stays full
{
  const sem = new GS(); const cap = 2;
  const m1 = rawMk(sem, cap, { gateType: "merge", projectId: "L", opId: "m1", repoPath: "/rR" }, "high", true);
  await waitUntil(() => m1.st.started, { label: "(13) m1 admitted" });
  m1.release(); await m1.p; // gate settled: the cap slot is released but the repo is still HELD for m1's squash
  const adv = rawMk(sem, cap, { gateType: "worker", projectId: "L", opId: "adv", distImporterCheckOnly: true }, "low");
  const x = rawMk(sem, cap, { gateType: "deploy", projectId: "Z", opId: "x" }, "high");
  await waitUntil(() => adv.st.started && x.st.started, { label: "(13) cap full: advisory + holder" });
  const m2 = rawMk(sem, cap, { gateType: "merge", projectId: "L", opId: "m2", repoPath: "/rR" }, "high");
  await waitUntil(() => queuedHas(sem, "m2"), { label: "(13) m2 queued behind the squash hold" });
  check("(13) while the repo is still held, the repo-blocked merge does NOT abort the advisory", adv.st.aborted === null);
  sem.endSquash("/rR", "m1"); // the repo frees; the cap is still full -> only grantNext's re-evaluation can notice
  check("(13) once it becomes admissible, grantNext's re-evaluation preempts the advisory", typeof adv.st.aborted === "string" && /^preempted by queued merge/.test(adv.st.aborted));
  await waitUntil(() => m2.st.started, { label: "(13) m2 admitted", timeoutMs: 3000 }).catch(() => {});
  check("(13) ...and m2 gets the slot", m2.st.started === true);
  for (const y of [adv, x, m2]) y.release(); await tick20();
}

// (15) victim selection: the preempting merge qualified only because ITS OWN project's advisory was discounted — abort THAT one, never a foreign one
{
  const sem = new GS(); const cap = 2;
  const aQ = rawMk(sem, cap, { gateType: "worker", projectId: "Q", opId: "aQ", distImporterCheckOnly: true }, "low"); await waitUntil(() => aQ.st.started, { label: "(15) A_Q running (first in registry order)" });
  const aP = rawMk(sem, cap, { gateType: "worker", projectId: "P", opId: "aP", distImporterCheckOnly: true }, "low"); await waitUntil(() => aP.st.started, { label: "(15) A_P running" });
  const qW = rawMk(sem, cap, { gateType: "worker", projectId: "Q", opId: "qW", worktreePath: "/wq" }, "low"); await waitUntil(() => queuedHas(sem, "qW"), { label: "(15) admissible foreign waiter queued" });
  const mP = rawMk(sem, cap, { gateType: "merge", projectId: "P", opId: "mP", repoPath: "/rP" }, "high"); await waitUntil(() => queuedHas(sem, "mP") || mP.st.started, { label: "(15) mP arrived" });
  check("(15) the merge's OWN project's advisory (A_P) is the one aborted", typeof aP.st.aborted === "string" && /^preempted by queued merge/.test(aP.st.aborted));
  check("(15) the FOREIGN project's advisory (A_Q) is not lost", aQ.st.aborted === null);
  for (const y of [aQ, aP, qW, mP]) y.release(); await tick20();
}

// (14) "off" vs an advisory ALREADY QUEUED in the semaphore: admitted, sees the switch, settles silently cancelled — no cut, no build
{
  const e = mkEnv(1);
  const holder = e.hold("deploy"); await holder.started;
  const adv = e.kickRaw(A, [D("foo")]);
  await waitUntil(() => e.advisoryEntries().some((x) => x.phase === "queued"), { label: "(14) advisory queued behind the holder" });
  const p = e.db.getProject(e.P.projId);
  e.db.setProjectConfig(e.P.projId, { orchestration: { ...p.config.orchestration, distImporterAdvisory: "off" } });
  holder.release(); await holder.run;
  await ended(e, adv, "(14) a queued advisory for a project switched OFF settles instead of running");
  check("(14) it never cut a worktree or built, was recorded as cancelled (switchedOff), and nobody was nudged", e.rec.cuts.length === 0 && e.rec.builds === 0 && e.events().length === 1 && e.events()[0].detail.switchedOff === true && e.rec.nudges.length === 0);
}

// ── (5) idle queue: runs at once, never deferred ────────────────────────────────────────────────────────
{
  const e = mkEnv();
  const adv = e.kick(A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1, { label: "(5) advisory ran on an idle queue" });
  check("(5) idle queue: runs immediately, advisoryDeferred false", e.advisoryEntries()[0].phase === "running" && e.advisoryEntries()[0].advisoryDeferred === false && e.events().length === 0);
  e.cancelAdvisories(); await adv;
}

for (const db of dbs) { try { db.close?.(); } catch { /* best-effort */ } }
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);

import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card d0d9326f — the per-project `orchestration.distImporterAdvisory: "auto" | "off"` switch and the cancel notice that
// must not echo back to the session that issued the `gate_cancel`. Real GateSemaphore / SessionService / Platform router;
// only the advisory's own cut/build/run-set/remove steps are stubbed (the distImporterCheck* seams).
//
//   (1) config: default "auto"; a project override "off" resolves; the HUMAN validator accepts auto/off and rejects anything else;
//       the AGENT shape and the setup router REJECT it; it is NOT on the human-only nested list, so the elevated Platform Lead MAY
//       set it (and clear it).
//   (2) behaviour: with "off" a landing kicks NO advisory (no queue, no worktree cut) and a post-restart re-fire starts none;
//       with "auto" (control) the same landing does cut a worktree.
//   (3) cancel notice: the session that issued gate_cancel gets NO cancelled notice (running AND queued cancels) while the settle
//       event is still recorded; a cancel by ANOTHER session, and a daemon-side cancel, still notify the confirming manager.
//
// Run: 1) build (pnpm build), 2) node test/dist-importer-advisory-switch.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup } from "./_tmp-fixture.mjs";
import { waitUntil, deferred } from "./_wait.mjs";

process.env.LOOM_HOME = path.join(os.tmpdir(), `lm-dias-${Date.now().toString(36)}-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
registerForCleanup(process.env.LOOM_HOME);
delete process.env.LOOM_SUPERVISED;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { resolveConfig, PLATFORM_DEFAULTS } = await import("@loom/shared");
const { PlatformMcpRouter, validateProjectConfigOverride, validateAgentProjectConfigOverride, HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS } = await import("../dist/mcp/platform.js");
const { SetupMcpRouter } = await import("../dist/mcp/setup.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
/** Await a promise this test does not control, but fail on a NAMED line (and exit) instead of hanging if it never settles. */
async function bounded(p, label, timeoutMs = 10_000) {
  const s = { done: false };
  p.then(() => { s.done = true; }, () => { s.done = true; });
  try { await waitUntil(() => s.done, { label, timeoutMs }); }
  catch { console.log(`FAIL  ${label} (did not settle within ${timeoutMs}ms — an advisory is running/queued where none should be)`); process.exit(1); }
  return p;
}
const GIT_ID = "-c user.email=dias@loom -c user.name=dias";
const now = new Date().toISOString();
const sfx = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const okv = (r) => r.ok === true;

// ============ (1) config + trust tier ============
check("(1) PLATFORM_DEFAULTS.orchestration.distImporterAdvisory is \"auto\"", PLATFORM_DEFAULTS.orchestration.distImporterAdvisory === "auto");
check("(1) resolveConfig({}) -> auto; an override \"off\" resolves to off", resolveConfig({}).orchestration.distImporterAdvisory === "auto" && resolveConfig({ orchestration: { distImporterAdvisory: "off" } }).orchestration.distImporterAdvisory === "off");
const human = (v) => validateProjectConfigOverride({ orchestration: { distImporterAdvisory: v } });
check("(1) human validator ACCEPTS auto and off", okv(human("auto")) && okv(human("off")));
check("(1) human validator REJECTS any other value", !okv(human("on")) && !okv(human("")) && !okv(human(true)));
const agent = validateAgentProjectConfigOverride({ orchestration: { distImporterAdvisory: "off" } });
check("(1) AGENT project-config shape REJECTS orchestration.distImporterAdvisory", !okv(agent) && /distImporterAdvisory/.test(agent.error ?? ""));
check("(1) CONTROL: the AGENT shape still accepts a normal nested orchestration key", okv(validateAgentProjectConfigOverride({ orchestration: { maxConcurrentWorkers: 2 } })));
check("(1) NOT on the human-only nested list (the elevated Lead may set it), unlike mergeGate", !HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS.includes("orchestration.distImporterAdvisory") && HUMAN_ONLY_NESTED_PROJECT_CONFIG_KEYS.includes("orchestration.mergeGate"));

{
  const db = new Db(path.join(os.tmpdir(), `lm-dias-cfgdb-${sfx}.db`));
  const svc = new SessionService(db, { stop() {}, isAlive() { return false; }, enqueueStdin() {} }, new OrchestrationControl());
  db.insertProject({ id: "pD", name: "D", repoPath: process.env.LOOM_HOME, vaultPath: process.env.LOOM_HOME, config: {}, createdAt: now, archivedAt: null });
  const callTool = async (server, name, args) => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "dias-test", version: "0" });
    await client.connect(clientT);
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? "";
    try { return JSON.parse(text); } catch { return { raw: text }; }
  };
  const lead = () => new PlatformMcpRouter(db, svc).buildServer();
  const set = await callTool(lead(), "project_configure", { projectId: "pD", config: { orchestration: { distImporterAdvisory: "off" } } });
  check("(1) elevated Platform-Lead project_configure ACCEPTS it and stores it", !set.error && db.getProject("pD").config?.orchestration?.distImporterAdvisory === "off");
  const unset = await callTool(lead(), "project_configure", { projectId: "pD", config: {}, unset: ["orchestration.distImporterAdvisory"] });
  check("(1) ...and may clear it again (not on the non-clearable list)", !unset.error && db.getProject("pD").config?.orchestration?.distImporterAdvisory === undefined);
  const setup = await callTool(new SetupMcpRouter(db, svc).buildServer("SETUP"), "project_configure", { projectId: "pD", config: { orchestration: { distImporterAdvisory: "off" } } });
  check("(1) the setup (agent-shape) project_configure REJECTS it", typeof setup.error === "string" && /distImporterAdvisory/.test(setup.error));
  db.close?.();
}

// ============ (2)+(3) behaviour ============
const REPO = path.join(os.tmpdir(), `lm-dias-repo-${sfx}`);
registerForCleanup(REPO);
fs.mkdirSync(REPO, { recursive: true });
fs.writeFileSync(path.join(REPO, "README.md"), "# dias\n");
execSync("git init -q -b main", { cwd: REPO });
commitAll(REPO, "init", GIT_ID);
const D = (m) => `packages/daemon/dist/${m}.js`;
const A = "a".repeat(40);

const dbs = [];
let n = 0;
function mkEnv(orchestration = {}) {
  n++;
  const P = { projId: `dias-p${n}-${sfx}`, agentId: `dias-a${n}-${sfx}`, mgrId: `dias-m${n}-${sfx}`, otherId: `dias-o${n}-${sfx}` };
  const db = new Db(path.join(os.tmpdir(), `lm-dias-db${n}-${sfx}.db`)); dbs.push(db);
  db.insertProject({ id: P.projId, name: "DIAS", repoPath: REPO, vaultPath: REPO, config: { orchestration: { gateCommand: "pnpm gate", ...orchestration } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: P.agentId, projectId: P.projId, name: "t", startupPrompt: "", position: 0 });
  for (const [id, role] of [[P.mgrId, "manager"], [P.otherId, "platform"]]) {
    db.insertSession({ id, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: os.tmpdir(), processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role });
  }
  const rec = { cuts: [], builds: 0, nudges: [] };
  const sessions = new SessionService(db, {
    stop() {}, isAlive() { return false; }, enqueueStdin() { return { delivered: true }; },
    getPersistablePendingSnapshot: () => ({ texts: [], holds: {}, mintedAt: {} }), isComposerDirty: () => false,
  }, new OrchestrationControl(), {
    gateCancelVerifyMs: 2_000,
    runGate: async () => ({ passed: true, steps: [] }),
    reapWorktreeProcesses: async () => ({ killedPids: [] }),
    distImporterCheckChangedPaths: async () => ["packages/daemon/src/foo.ts"],
    distImporterCheckCreateWorktree: async (_r, _p, taskId, _o, repoKey, sha) => {
      const wt = fs.mkdtempSync(path.join(os.tmpdir(), "lm-dias-wt-"));
      registerForCleanup(wt);
      rec.cuts.push({ taskId, repoKey, sha });
      return { worktreePath: wt, branch: `loom/dias-${rec.cuts.length}` };
    },
    distImporterCheckBuild: async (_wt, signal) => {
      rec.builds++;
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
  const advisoryEntries = () => sem.snapshot().entries.filter((x) => x.distImporterCheckOnly);
  const events = () => db.listEvents(P.mgrId).filter((x) => x.kind === "worker_gate" && x.detail?.distImporterCheckOnly === true);
  const cancelNudges = () => rec.nudges.filter((x) => x.id === P.mgrId && /was cancelled before it produced a result/.test(x.text));
  const hold = () => { const d = deferred(); const s = deferred(); const run = sem.runExclusive(cap, { gateType: "deploy", projectId: P.projId, sessionId: P.mgrId, taskId: null, branch: null, opId: `h-${Math.random().toString(36).slice(2, 8)}` }, async () => { s.resolve(); await d.promise; return "ok"; }, "high").catch(() => "x"); return { release: () => d.resolve(), run, started: s.promise }; };
  return { P, db, sessions, sem, rec, cap, advisoryEntries, events, cancelNudges, hold };
}

// (2) off => nothing starts; auto => a worktree is cut
{
  const e = mkEnv({ distImporterAdvisory: "off" });
  await bounded(e.sessions.kickDistImporterCheck(e.P.projId, "primary", REPO, e.P.mgrId, A), "(2) OFF: the landing kick settled at once");
  check("(2) OFF: a landing starts no advisory — no worktree cut, no queue, no entry", e.rec.cuts.length === 0 && e.advisoryEntries().length === 0 && e.sessions.distImporterCheckQueues.size === 0);
  await bounded(e.sessions.enqueueDistImporterCheck(e.P.projId, "primary", REPO, e.P.mgrId, A, [D("foo")]), "(2) OFF: the re-fire enqueue settled at once");
  check("(2) OFF: a post-restart re-fire / superseded re-run (enqueue) starts none either", e.rec.cuts.length === 0 && e.advisoryEntries().length === 0 && e.sessions.distImporterCheckQueues.size === 0);
  check("(2) OFF: no nudge was pushed (nothing ran, nothing to report)", e.rec.nudges.length === 0);
  // NIT 4: the post-restart re-fire checks "off" BEFORE its own "partial re-check" nudge (it used to nudge, then enqueue's check dropped the run).
  const rf = await bounded(e.sessions.refireDistImporterChecks([{ projectId: e.P.projId, repoKey: "primary", managerSessionId: e.P.mgrId, touchedDistPaths: [D("foo")], droppedPathCount: 3 }]).then((r) => r.done), "(2) OFF: the refire settled");
  check("(2) OFF: a post-restart re-fire pushes NO 'partial' nudge and starts nothing", e.rec.nudges.length === 0 && e.rec.cuts.length === 0);
}
{
  const e = mkEnv({});
  const kick = e.sessions.kickDistImporterCheck(e.P.projId, "primary", REPO, e.P.mgrId, A);
  await waitUntil(() => e.rec.builds === 1, { label: "(2) AUTO control: the advisory ran" });
  check("(2) AUTO (control): the same landing DOES cut a worktree and start the advisory", e.rec.cuts.length === 1 && e.rec.cuts[0].sha === A && e.advisoryEntries().length === 1);
  e.advisoryEntries().forEach((x) => e.sem.cancelRunning(x.id, "test cleanup"));
  await kick;
}

// (3) the canceller is not echoed
{
  // running cancel by the confirming manager itself
  const e = mkEnv({});
  const p = e.sessions.enqueueDistImporterCheck(e.P.projId, "primary", REPO, e.P.mgrId, A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1, { label: "(3a) advisory running" });
  const opId = e.advisoryEntries()[0].opId;
  const r = await e.sessions.cancelGateOp(e.P.mgrId, opId, { scope: { kind: "project" } });
  await p;
  check("(3a) the manager's own gate_cancel of a RUNNING advisory succeeds", r.outcome === "cancelled" || r.outcome === "cancel_signalled");
  await waitUntil(() => e.events().length === 1, { label: "(3a) settle event recorded" });
  check("(3a) the settle event IS still recorded (cancelled, names the canceller)", e.events()[0].detail.cancelled === true && String(e.events()[0].detail.cancelDetail).includes(e.P.mgrId));
  check("(3a) NO cancelled notice is pushed to the session that cancelled it", e.cancelNudges().length === 0);
  check("(3a) the per-op canceller bookkeeping is dropped when the run ends", e.sessions.distImporterCancelledBy.size === 0);
}
{
  // queued cancel by the confirming manager itself (cap saturated by a holder)
  const e = mkEnv({});
  const holders = []; for (let i = 0; i < e.cap; i++) { const h = e.hold(); await h.started; holders.push(h); }
  const p = e.sessions.enqueueDistImporterCheck(e.P.projId, "primary", REPO, e.P.mgrId, A, [D("foo")]);
  await waitUntil(() => e.advisoryEntries().some((x) => x.phase === "queued"), { label: "(3b) advisory queued" });
  const r = await e.sessions.cancelGateOp(e.P.mgrId, e.advisoryEntries()[0].opId, { scope: { kind: "project" } });
  await p;
  check("(3b) the manager's own gate_cancel of a QUEUED advisory succeeds", r.outcome === "cancelled" && r.phase === "queued");
  check("(3b) settle event recorded, and NO cancelled notice to the canceller", e.events().length === 1 && e.events()[0].detail.cancelled === true && e.cancelNudges().length === 0);
  holders.forEach((h) => h.release()); await Promise.all(holders.map((h) => h.run));
}
{
  // cancelled by ANOTHER session: the confirming manager must still hear about it
  const e = mkEnv({});
  const p = e.sessions.enqueueDistImporterCheck(e.P.projId, "primary", REPO, e.P.mgrId, A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1, { label: "(3c) advisory running" });
  await e.sessions.cancelGateOp(e.P.otherId, e.advisoryEntries()[0].opId, { scope: { kind: "project" } });
  await p;
  await waitUntil(() => e.events().length === 1, { label: "(3c) settle event recorded" });
  check("(3c) a cancel by ANOTHER session still notifies the confirming manager (exactly one notice)", e.cancelNudges().length === 1);
}
{
  // N3: a RECYCLED SUCCESSOR of the confirming manager cancels it: still "the manager cancelled it" -> not echoed (lineage, not exact id)
  const e = mkEnv({});
  const succId = `dias-succ-${sfx}`;
  e.db.insertSession({ id: succId, projectId: e.P.projId, agentId: e.P.agentId, engineSessionId: null, title: null, cwd: os.tmpdir(), processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  e.db.setOrchestration(succId, { recycledFrom: e.P.mgrId });
  const p = e.sessions.enqueueDistImporterCheck(e.P.projId, "primary", REPO, e.P.mgrId, A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1, { label: "(3e) advisory running" });
  await e.sessions.cancelGateOp(succId, e.advisoryEntries()[0].opId, { scope: { kind: "project" } });
  await p;
  await waitUntil(() => e.events().length === 1, { label: "(3e) settle event recorded" });
  check("(3e) N3: a recycled successor manager's own gate_cancel is not echoed to the lineage's confirming manager", e.cancelNudges().length === 0);
}
{
  // N1: a gate_cancel that does NOT take (nothing running by that id) records nothing stale
  // The REAL false race: the entry is found (running), but by the time cancelRunning runs it has settled and returns false. The
  // canceller must not be recorded for a cancel that did not take (it would otherwise sit in the map for the rest of the run).
  const e = mkEnv({});
  const p = e.sessions.enqueueDistImporterCheck(e.P.projId, "primary", REPO, e.P.mgrId, A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1, { label: "(3f) advisory running" });
  const realCancelRunning = e.sem.cancelRunning.bind(e.sem);
  e.sem.cancelRunning = () => false; // "it settled moments ago"
  const r = await e.sessions.cancelGateOp(e.P.mgrId, e.advisoryEntries()[0].opId, { scope: { kind: "project" } });
  check("(3f) N1: a gate_cancel whose cancelRunning returns false is reported not_cancelled", r.outcome === "not_cancelled");
  check("(3f) N1: ...and records NO canceller (nothing stale for the run's settle to act on)", e.sessions.distImporterCancelledBy.size === 0);
  e.sem.cancelRunning = realCancelRunning;
  e.advisoryEntries().forEach((x) => realCancelRunning(x.id, "test cleanup"));
  await p;
  const eq = mkEnv({});
  const holders = []; for (let i = 0; i < eq.cap; i++) { const h = eq.hold(); await h.started; holders.push(h); }
  const pq = eq.sessions.enqueueDistImporterCheck(eq.P.projId, "primary", REPO, eq.P.mgrId, A, [D("foo")]);
  await waitUntil(() => eq.advisoryEntries().some((x) => x.phase === "queued"), { label: "(3f) advisory queued" });
  const realQ = eq.sem.cancelQueued.bind(eq.sem);
  eq.sem.cancelQueued = () => false; // "it was admitted moments ago"
  const rq = await eq.sessions.cancelGateOp(eq.P.mgrId, eq.advisoryEntries()[0].opId, { scope: { kind: "project" } });
  check("(3f) N1: the QUEUED false race is not_cancelled and records no canceller either", rq.outcome === "not_cancelled" && eq.sessions.distImporterCancelledBy.size === 0);
  eq.sem.cancelQueued = realQ;
  eq.advisoryEntries().forEach((x) => realQ(x.id, "manual", "test cleanup"));
  await pq;
  holders.forEach((h) => h.release()); await Promise.all(holders.map((h) => h.run));
}
{
  // a daemon-side cancel (no gate_cancel at all): the notice is unchanged
  const e = mkEnv({});
  const p = e.sessions.enqueueDistImporterCheck(e.P.projId, "primary", REPO, e.P.mgrId, A, [D("foo")]);
  await waitUntil(() => e.rec.builds === 1, { label: "(3d) advisory running" });
  e.sem.cancelRunning(e.advisoryEntries()[0].id, "cancelled by the daemon for a test");
  await p;
  await waitUntil(() => e.events().length === 1, { label: "(3d) settle event recorded" });
  check("(3d) CONTROL: a non-gate_cancel cancel still notifies the manager (unchanged behaviour)", e.cancelNudges().length === 1);
}

for (const db of dbs) { try { db.close?.(); } catch { /* best-effort */ } }
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);

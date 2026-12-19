import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Compute hosts wired into the gate machinery (card 0e742b2a) against a REAL ssh2 server fixture (test/_ssh-host-fixture.mjs).
//   (A) OFFLOAD: with an `offload` host enabled, `run_gate` runs ON the host (local gate seam never called), the verdict row
//       carries `where: host:<id>`, and gate_queue shows per-host lanes additively.
//   (B) NO LAUNDERING (the load-bearing one): a green OFFLOADED self-check must NEVER be reused to skip the local merge gate —
//       worker_merge_confirm runs the local gate for real (gateRan:true, no reusedOpId, reason `last-check-remote`).
//   (C) EXTRA LEG: a project's `extra-leg` host runs the gate on the branch tip at merge time; each leg is its own `host_gate`
//       event (never a gate_history row); an ADVISORY failing leg does not block; a REQUIRED non-pass leg refuses the landing.
// Run: 1) pnpm build, 2) node test/hosts-gate-integration.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { commitAll } from "./_git-commit.mjs";
import { awaitTrackedSettle } from "./_settle-tracked-monotonic.mjs";

useOwnLoomHome("loom-hgi-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { createHost, setProjectHost } = await import("../dist/hosts/store.js");
const { generateHostKey } = await import("../dist/hosts/keygen.js");
const { startSshHostFixture } = await import("./_ssh-host-fixture.mjs");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GENEROUS = 600_000;
const until = async (cond, ms = 30_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 50)); } return cond(); };
const GIT_ID = "-c user.email=hgi@loom -c user.name=hgi";
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

const root = mkdtempManaged("loom-hgi-root-");
const gen = generateHostKey("hgi");
const fx = await startSshHostFixture({ root, authorizedPublicKeyLine: gen.publicKeyLine });
const user = os.userInfo().username;

function seed(db, p, gateCommand, extraOrch = {}) {
  db.insertProject({ id: p.projId, name: "HGI", repoPath: p.repo, vaultPath: p.repo, config: { orchestration: { gateCommand, ...extraOrch } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: p.agentId, projectId: p.projId, name: "t", startupPrompt: "", position: 0 });
  db.insertTask({ id: p.taskId, projectId: p.projId, title: "HGI-TASK", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const base = { projectId: p.projId, agentId: p.agentId, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null };
  db.insertSession({ ...base, id: p.mgrId, cwd: p.repo, role: "manager" });
  db.insertSession({ ...base, id: p.workerId, cwd: p.worktreePath, role: "worker", parentSessionId: p.mgrId, taskId: p.taskId, worktreePath: p.worktreePath, branch: p.branch });
}
async function scenario(label, gate, extraOrch = {}) {
  const p = {
    projId: `hgi-${label}-proj-${sfx}`, agentId: `hgi-${label}-agent-${sfx}`, taskId: `hgi-${label}-task-${sfx}`, mgrId: `hgi-${label}-mgr-${sfx}`, workerId: `hgi-${label}-wkr-${sfx}`,
    repo: path.join(root, `repo-${label}`),
  };
  fs.mkdirSync(p.repo, { recursive: true });
  fs.writeFileSync(path.join(p.repo, "README.md"), "# hgi\n");
  execSync(`git init -q && git config user.email hgi@loom && git config user.name hgi`, { cwd: p.repo });
  commitAll(p.repo, "init", GIT_ID);
  const db = new Db(path.join(root, `${label}.db`));
  let localCalls = 0;
  const fakeGate = async () => { localCalls++; return { passed: true, steps: [] }; };
  const sessions = new SessionService(db, { stop() {}, isAlive() { return false; }, enqueueStdin() {} }, new OrchestrationControl(), { runGate: fakeGate, syncAttachBudgetMs: GENEROUS });
  const { worktreePath, branch } = await createWorktree(p.repo, p.projId, p.taskId);
  p.worktreePath = worktreePath; p.branch = branch;
  fs.writeFileSync(path.join(worktreePath, `feature-${label}.txt`), `work ${label}\n`);
  commitAll(worktreePath, `feature-${label}`, GIT_ID);
  seed(db, p, gate, extraOrch);
  const { host } = createHost(db, { name: `box-${label}`, address: "127.0.0.1", port: fx.port, user, hostKeyFingerprint: fx.fingerprint, privateKey: gen.privateKeyPem, lanes: 1, ramFloorMb: 0 });
  return { p, db, sessions, host, calls: () => localCalls };
}

// The TRACKED confirm (the real production entry: it carries the verdict cache and the red self-check read); resolves to the ConfirmMergeResult.
const tracked = async (sessions, p) => { const r = await awaitTrackedSettle(() => sessions.confirmWorkerMergeTracked(p.mgrId, p.workerId), { label: "tracked confirm", pendingOps: sessions.pendingOps }); return { ...r.value, cacheHit: r.cacheHit }; };
// A second candidate on the same project, so a merge_batch reaches its gated-assembly path (a one-candidate batch is a solo fallback).
async function addSecondWorker(p, db, label) {
  const taskId = `hgi-${label}-task2-${sfx}`, workerId = `hgi-${label}-wkr2-${sfx}`;
  const { worktreePath, branch } = await createWorktree(p.repo, p.projId, taskId);
  fs.writeFileSync(path.join(worktreePath, `feature-${label}-2.txt`), `work2 ${label}
`);
  commitAll(worktreePath, `feature-${label}-2`, GIT_ID);
  db.insertTask({ id: taskId, projectId: p.projId, title: "HGI-TASK2", body: "", columnKey: "in_progress", position: 2, createdAt: now, updatedAt: now });
  db.insertSession({ projectId: p.projId, agentId: p.agentId, engineSessionId: null, title: null, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, id: workerId, cwd: worktreePath, role: "worker", parentSessionId: p.mgrId, taskId, worktreePath, branch });
  return workerId;
}

// ── (A)+(B) OFFLOAD, then try to launder it into the merge gate ─────────────────────────────────────────────────────────
{
  const { p, db, sessions, host, calls } = await scenario("off", "exit 0");
  setProjectHost(db, p.projId, host.id, "offload", true);
  const self = await sessions.runWorkerGate(p.workerId);
  check("(A) offloaded self-check settled green", self.settled === true && self.ok === true && self.value.passed === true);
  check("(A) the LOCAL gate seam was never called (it ran on the host)", calls() === 0);
  check("(A) the result is stamped where:host:<id>", self.value.where === `host:${host.id}`);
  const ev = db.listEvents(p.workerId).filter((e) => e.kind === "worker_gate").at(-1);
  check("(A) the worker_gate verdict row carries where + hostOutcome pass", ev?.detail?.where === `host:${host.id}` && ev?.detail?.hostOutcome === "pass");
  check("(A) per-host lanes are idle again after the run (gate_queue.hosts omits idle hosts)", sessions.gateQueueForManager(p.projId).hosts.length === 0);

  const confirm = await sessions.confirmWorkerMerge(p.mgrId, p.workerId);
  check("(B) a remote self-check pass is NOT reused: the local gate ran for real", calls() === 1 && confirm.gateRan === true && confirm.reusedOpId === undefined);
  check("(B) the landing still succeeded through the LOCAL gate", confirm.merged === true);
  const bg = db.listEvents(p.mgrId).filter((e) => e.kind === "build_gate")[0];
  check("(B) build_gate names why: reuseRefusalReasons includes last-check-remote", (bg?.detail?.reuseRefusalReasons ?? []).includes("last-check-remote"));
  db.close();
}

// ── (C) EXTRA LEG: advisory failing leg does not block; required failing leg does ───────────────────────────────────────
{
  const { p, db, sessions, host, calls } = await scenario("adv", "exit 7");
  setProjectHost(db, p.projId, host.id, "extra-leg", true, false);
  const confirm = await sessions.confirmWorkerMerge(p.mgrId, p.workerId);
  check("(C) advisory leg: the remote leg failed (exit 7) yet the landing was decided by the LOCAL gate and merged", confirm.merged === true && calls() === 1);
  const hg = db.listEvents(p.mgrId).filter((e) => e.kind === "host_gate");
  check("(C) advisory leg: exactly one host_gate event, where host:<id>, passed:false, outcome fail", hg.length === 1 && hg[0].detail.where === `host:${host.id}` && hg[0].detail.passed === false && hg[0].detail.outcome === "fail");
  check("(C) advisory leg is reported on the result and is not a pass", confirm.hostLegs?.[0]?.passed === false && confirm.hostLegs?.[0]?.required === false);
  check("(C) the remote leg is NOT in gate_history (a remote verdict never sits beside a local one)", !JSON.stringify(db.listGateEvents({ projectId: p.projId, limit: 50, offset: 0 })).includes("host_gate") && !JSON.stringify(db.listGateEvents({ projectId: p.projId, limit: 50, offset: 0 })).includes("host:"));
  db.close();
}
{
  const { p, db, sessions, host, calls } = await scenario("req", "exit 7");
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const confirm = await sessions.confirmWorkerMerge(p.mgrId, p.workerId);
  check("(C) REQUIRED leg that fails refuses the landing, local gate never spawned", confirm.merged === false && calls() === 0 && /REQUIRED/.test(confirm.reason ?? ""));
  check("(C) nothing landed on main", !fs.existsSync(path.join(p.repo, "feature-req.txt")));
  db.close();
}
{
  const { p, db, sessions, host, calls } = await scenario("lost", "echo leg-lost-up; sleep 25; exit 0");
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const mp = sessions.confirmWorkerMerge(p.mgrId, p.workerId);
  // Anchored on an observable event: the leg's own command has printed through the host.
  await until(() => fx.state.stdout.includes("leg-lost-up"));
  fx.dropLinks();
  const confirm = await mp;
  check("(C) REQUIRED leg + killed link = host-lost = NOT a pass: the landing is refused", confirm.merged === false && calls() === 0);
  check("(C) the refused result names the leg outcome host-lost", confirm.hostLegs?.[0]?.outcome === "host-lost" && confirm.hostLegs?.[0]?.passed === false);
  db.close();
}

// ── (D) gate_cancel during the extra-leg phase cancels the WHOLE merge; a worker cannot cancel its manager's leg ────────────
{
  const { p, db, sessions, host, calls } = await scenario("cxl", "echo leg-cxl-up; sleep 25; exit 0");
  const second = createHost(db, { name: "box-cxl-2", address: "127.0.0.1", port: fx.port, user, hostKeyFingerprint: fx.fingerprint, privateKey: gen.privateKeyPem, lanes: 1, ramFloorMb: 0 }).host;
  setProjectHost(db, p.projId, host.id, "extra-leg", true, false); // ADVISORY: the old path let the merge land after a leg was cancelled
  setProjectHost(db, p.projId, second.id, "extra-leg", true, false);
  const opId = randomUUID();
  const mp = sessions.confirmWorkerMerge(p.mgrId, p.workerId, opId);
  await until(() => sessions.hostLanes.snapshot().reduce((n, h) => n + h.active, 0) === 2 && fx.state.stdout.includes("leg-cxl-up"));
  const legId = `${opId}-${host.id.slice(0, 8)}`;
  const ownMerge = await sessions.cancelGateOp(p.workerId, opId, { scope: { kind: "own", sessionId: p.workerId } });
  check("(D) a worker's own-scope gate_cancel of its manager's merge (extra-leg phase) is refused", ownMerge.outcome === "refused");
  const ownLeg = await sessions.cancelGateOp(p.workerId, legId, { scope: { kind: "own", sessionId: p.workerId } });
  check("(D) a worker's own-scope gate_cancel of one of the manager's LEG ops is refused", ownLeg.outcome === "refused");
  check("(D) both legs are still running after the refused worker cancels", sessions.hostLanes.snapshot().reduce((n, h) => n + h.active, 0) === 2);
  const cancelled = await sessions.cancelGateOp(p.mgrId, opId, { scope: { kind: "project" } });
  check("(D) the manager's gate_cancel(<merge opId>) with TWO legs resolves (no ambiguity) and reports a MERGE cancel", cancelled.outcome === "cancelled" && cancelled.gateType === "merge" && cancelled.opId === opId);
  const confirm = await mp;
  check("(D) the merge is cancelled (never lands) even though both legs were advisory", confirm.merged === false && confirm.cancelled === true && calls() === 0);
  check("(D) nothing landed on main", !fs.existsSync(path.join(p.repo, "feature-cxl.txt")));
  check("(D) every leg was stopped (lanes idle)", await until(() => sessions.hostLanes.snapshot().length === 0));
  db.close();
}

// ── (E) interval-ungated landing: a REQUIRED leg still runs and refuses; ADVISORY legs keep today's behaviour (not run) ─────
{
  const { p, db, sessions, host, calls } = await scenario("ivr", "exit 7", { mergeGate: "off", mergeGateInterval: 5 });
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const confirm = await sessions.confirmWorkerMerge(p.mgrId, p.workerId);
  check("(E) interval-ungated + REQUIRED failing leg: the landing is refused (the leg ran)", confirm.merged === false && /REQUIRED/.test(confirm.reason ?? "") && confirm.hostLegs?.[0]?.outcome === "fail");
  check("(E) nothing landed on main", !fs.existsSync(path.join(p.repo, "feature-ivr.txt")));
  db.close();
}
{
  const { p, db, sessions, host } = await scenario("iva", "exit 7", { mergeGate: "off", mergeGateInterval: 5 });
  setProjectHost(db, p.projId, host.id, "extra-leg", true, false);
  const confirm = await sessions.confirmWorkerMerge(p.mgrId, p.workerId);
  check("(E) interval-ungated + ADVISORY leg: lands, and the advisory leg was not run (today's behaviour)", confirm.merged === true && db.listEvents(p.mgrId).filter((e) => e.kind === "host_gate").length === 0);
  db.close();
}
{
  const { p, db, sessions, host } = await scenario("off2", "exit 7", { mergeGate: "off" });
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const confirm = await sessions.confirmWorkerMerge(p.mgrId, p.workerId);
  check("(E) the human's explicit gate-OFF switch skips a required leg, and the result says so", confirm.merged === true && /switched OFF/.test(confirm.hostLegsSkipped ?? "") && db.listEvents(p.mgrId).filter((e) => e.kind === "host_gate").length === 0);
  db.close();
}

// ── (F) merge_batch refuses a project with a REQUIRED extra-leg ─────────────────────────────────────────────────────────────
{
  const { p, db, sessions, host } = await scenario("bat", "exit 0");
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const w2 = await addSecondWorker(p, db, "bat");
  const r = await sessions.mergeBatchTracked(p.mgrId, [p.workerId, w2]);
  check("(F) merge_batch refuses a project with a REQUIRED compute-host leg, naming the solo path, landing nothing", r.ok === true && r.value.ok === false && /REQUIRED compute-host gate leg/.test(r.value.reason ?? "") && /worker_merge_confirm/.test(r.value.reason ?? "") && r.value.landed.length === 0 && !fs.existsSync(path.join(p.repo, "feature-bat.txt")));
  db.close();
}

// ── (G) a REMOTE self-check result never feeds the LOCAL timeout breaker or the local post-timeout sweep ────────────────────
{
  const { p, db, sessions, host } = await scenario("brk", "exit 0", { gateCommandTimeoutMs: 3000 });
  setProjectHost(db, p.projId, host.id, "offload", true);
  let reaps = 0;
  sessions.reapWorktreeUnlessClaimed = async () => { reaps++; return undefined; };
  const sha = execSync("git rev-parse HEAD", { cwd: p.worktreePath, encoding: "utf8" }).trim();
  sessions.gateTimeoutStreak.set(p.branch, { count: 2, sha });
  const pass = await sessions.runWorkerGate(p.workerId);
  check("(G) a remote PASS does not clear a real local timeout streak", pass.ok && pass.value.passed === true && sessions.gateTimeoutStreakCount(p.branch) === 2);
  const rows = db.listGateEvents({ projectId: p.projId, limit: 50, offset: 0 }).items;
  const wrow = rows.find((r) => r.gateType === "worker");
  check("(G) gate_history surfaces where + hostOutcome for the remote run (not a plain worker pass)", wrow?.where === `host:${host.id}` && wrow?.hostOutcome === "pass");
  sessions.gateTimeoutStreak.delete(p.branch);
  const { db: db2, sessions: s2, host: h2, p: p2 } = await scenario("brk2", "sleep 30", { gateCommandTimeoutMs: 3000 });
  setProjectHost(db2, p2.projId, h2.id, "offload", true);
  let reaps2 = 0;
  s2.reapWorktreeUnlessClaimed = async () => { reaps2++; return undefined; };
  const to = await s2.runWorkerGate(p2.workerId);
  check("(G) the remote run timed out: a distinct `timeout` host outcome (infra, not a `fail` verdict), never a pass", to.ok && to.value.passed === false && to.value.where === `host:${h2.id}` && db2.listGateEvents({ projectId: p2.projId, limit: 50, offset: 0 }).items.find((r) => r.gateType === "worker")?.hostOutcome === "timeout");
  check("(G) a remote TIMEOUT neither counts toward the local timeout breaker nor sweeps local processes", s2.gateTimeoutStreakCount(p2.branch) === 0 && reaps2 === 0 && reaps === 0);
  db2.close();
  db.close();
}

// ── (H) a REQUIRED-leg refusal is cached ONLY when it is a genuine remote fail ────────────────────────────────────────────
{
  const { p, db, sessions, host, calls } = await scenario("hlost", "echo up-hlost; sleep 4; exit 0");
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const mp = tracked(sessions, p);
  await until(() => fx.state.stdout.includes("up-hlost"));
  fx.dropLinks();
  const c1 = await mp;
  check("(H) required leg + host-lost: refused and flagged hostLegTransient (never cached)", c1.merged === false && c1.hostLegTransient === true && c1.hostLegs?.[0]?.outcome === "host-lost" && /never cached/.test(c1.detailText ?? ""));
  const c2 = await tracked(sessions, p);
  check("(H) a re-confirm after the host-lost leg mints a FRESH op and re-runs the leg (second host_gate event, lands)", c2.merged === true && c2.opId !== c1.opId && db.listEvents(p.mgrId).filter((e) => e.kind === "host_gate").length === 2 && calls() === 1);
  db.close();
}
{
  const { p, db, sessions, host, calls } = await scenario("hfail", "exit 7");
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const c1 = await tracked(sessions, p);
  check("(H) required leg + genuine remote fail: refused, NOT flagged transient, text does not claim it is uncached", c1.merged === false && c1.hostLegTransient === undefined && c1.hostLegs?.[0]?.outcome === "fail" && !/never cached/.test(c1.detailText ?? ""));
  const c2 = await tracked(sessions, p);
  check("(H) the genuine remote fail IS replayed from the cache at the same branch and main tip: the leg did not run again", c2.merged === false && c2.cacheHit !== undefined && db.listEvents(p.mgrId).filter((e) => e.kind === "host_gate").length === 1 && calls() === 0);
  // A human unsets `required`: the cached remote fail must NOT be replayed (the required-leg set is part of the cache identity).
  setProjectHost(db, p.projId, host.id, "extra-leg", true, false);
  const c3 = await tracked(sessions, p);
  check("(H) after a human unsets `required`, the cached remote fail is NOT replayed: the confirm runs fresh and lands (advisory leg)", c3.cacheHit === undefined && c3.merged === true && calls() === 1);
  db.close();
}
{
  // A remote TIMEOUT (the half-open-link stall included) is infra, not a verdict: a required leg that times out is transient and never cached.
  const { p, db, sessions, host, calls } = await scenario("htmo", "sleep 30", { gateCommandTimeoutMs: 3000 });
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const c1 = await tracked(sessions, p);
  check("(H) required leg + remote TIMEOUT: refused, outcome timeout, flagged hostLegTransient (never cached)", c1.merged === false && c1.hostLegTransient === true && c1.hostLegs?.[0]?.outcome === "timeout" && /never cached/.test(c1.detailText ?? "") && calls() === 0);
  const c2 = await tracked(sessions, p);
  check("(H) a re-confirm after the timed-out leg mints a FRESH op and re-runs the leg (second host_gate event), never a cache replay", c2.cacheHit === undefined && c2.opId !== c1.opId && db.listEvents(p.mgrId).filter((e) => e.kind === "host_gate").length === 2 && c2.hostLegs?.[0]?.outcome === "timeout");
  db.close();
}
{
  // The enabled-required-legs fingerprint is part of the identity: disabling the host (not just unsetting `required`) also voids a cached remote fail.
  const { p, db, sessions, host, calls } = await scenario("hdis", "exit 7");
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const c1 = await tracked(sessions, p);
  const c2 = await tracked(sessions, p);
  check("(H) control: with the required leg still enabled the remote fail IS replayed from the cache", c1.merged === false && c2.cacheHit !== undefined && calls() === 0);
  setProjectHost(db, p.projId, host.id, "extra-leg", false);
  const c3 = await tracked(sessions, p);
  check("(H) after the required host is disabled, the cached remote fail is NOT replayed", c3.cacheHit === undefined && c3.merged === true && calls() === 1);
  db.close();
}
{
  const { p, db, sessions, host } = await scenario("hbat", "exit 0");
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const w2 = await addSecondWorker(p, db, "hbat");
  const r1 = await sessions.mergeBatchTracked(p.mgrId, [p.workerId, w2]);
  check("(H) merge_batch refusal for a required leg is flagged hostLegTransient", r1.ok === true && r1.value.ok === false && r1.value.hostLegTransient === true && /REQUIRED compute-host gate leg/.test(r1.value.reason ?? ""));
  setProjectHost(db, p.projId, host.id, "extra-leg", true, false);
  const r2 = await sessions.mergeBatchTracked(p.mgrId, [p.workerId, w2]);
  check("(H) after a human unsets `required` the batch refusal is gone (not replayed from the cache)", !/REQUIRED compute-host gate leg/.test(r2.value?.reason ?? "") && r2.value?.hostLegTransient === undefined);
  db.close();
}

// ── (I) a required leg on a project with NO gateCommand fails closed; the setting itself is refused ──────────────────────
{
  const { p, db, sessions, host, calls } = await scenario("nogate", undefined);
  let refused = "";
  try { setProjectHost(db, p.projId, host.id, "extra-leg", true, true); } catch (err) { refused = err.message; }
  check("(I) project_host_configure / the REST route (setProjectHost) refuse required:true when the project has no gateCommand", /no.*gateCommand|gateCommand.*none/i.test(refused));
  check("(I) an advisory (non-required) leg is still allowed without a gateCommand", setProjectHost(db, p.projId, host.id, "extra-leg", true, false).length === 1);
  db.putProjectHostSetting({ projectId: p.projId, hostId: host.id, role: "extra-leg", required: true, updatedAt: new Date().toISOString() }); // a pre-existing setting
  const c = await sessions.confirmWorkerMerge(p.mgrId, p.workerId);
  check("(I) a required leg with no gateCommand REFUSES the landing (nothing landed, no leg run, never cached)", c.merged === false && c.hostLegTransient === true && /no gateCommand/.test(c.reason ?? "") && calls() === 0 && !fs.existsSync(path.join(p.repo, "feature-nogate.txt")) && db.listEvents(p.mgrId).filter((e) => e.kind === "host_gate").length === 0);
  db.close();
}
{
  // EVERY registered repo needs a gateCommand (the leg runs the TARGET repo's), and the refusal names the repos that lack one.
  const { p, db, host } = await scenario("multirepo", "exit 0");
  db.updateProject(p.projId, { repos: [{ key: "r2", path: path.join(root, "r2-x"), gateCommand: "exit 0" }, { key: "r3", path: path.join(root, "r3-x") }] });
  let refused = "";
  try { setProjectHost(db, p.projId, host.id, "extra-leg", true, true); } catch (err) { refused = err.message; }
  check("(I) required:true is refused while a registered repo has no gateCommand, naming exactly that repo", /r3/.test(refused) && !/r2/.test(refused) && !/primary/.test(refused));
  db.updateProject(p.projId, { repos: [{ key: "r2", path: path.join(root, "r2-x"), gateCommand: "exit 0" }, { key: "r3", path: path.join(root, "r3-x"), gateCommand: "exit 0" }] });
  check("(I) once EVERY repo has a gateCommand the required leg is accepted", setProjectHost(db, p.projId, host.id, "extra-leg", true, true).length === 1);
  db.close();
}
{
  // gate OFF + no gateCommand: the solo path reports hostLegsSkipped exactly as the batch path does.
  const { p, db, sessions, host } = await scenario("noffnog", undefined, { mergeGate: "off" });
  db.putProjectHostSetting({ projectId: p.projId, hostId: host.id, role: "extra-leg", required: true, updatedAt: new Date().toISOString() });
  const c = await sessions.confirmWorkerMerge(p.mgrId, p.workerId);
  check("(I) gate-OFF + no gateCommand + a compute-host leg: the solo landing reports hostLegsSkipped and ran no leg", /switched OFF/.test(c.hostLegsSkipped ?? "") && db.listEvents(p.mgrId).filter((e) => e.kind === "host_gate").length === 0);
  db.close();
}

// ── (J) merge_batch is consistent with solo under merge gate OFF: it skips the legs and says so ────────────────────────────
{
  const { p, db, sessions, host } = await scenario("boff", "exit 7", { mergeGate: "off" });
  setProjectHost(db, p.projId, host.id, "extra-leg", true, true);
  const w2 = await addSecondWorker(p, db, "boff");
  const r = await sessions.mergeBatchTracked(p.mgrId, [p.workerId, w2]);
  check("(J) gate-OFF + required leg: the batch does not refuse for the leg, reports hostLegsSkipped, and no leg ran", r.ok === true && !/REQUIRED compute-host gate leg/.test(r.value.reason ?? "") && /switched OFF/.test(r.value.hostLegsSkipped ?? "") && db.listEvents(p.mgrId).filter((e) => e.kind === "host_gate").length === 0);
  db.close();
}

// ── (K) remote results and the LOCAL red self-check rule (card 4a95e9fc) ─────────────────────────────────────────────────
{
  const M = await import("../dist/orchestration/merge-gate-interval.js");
  const row = (o) => ({ detail: { opId: "x", settleHead: "H", passed: true, ...o } });
  const REM = { where: "host:h1" };
  check("(K) unit: a remote GREEN after a local red does NOT clear it", M.redSelfCheckOnTip([row({ opId: "loc", passed: false }), row({ ...REM, opId: "rem", hostOutcome: "pass" })], "H")?.opId === "loc");
  for (const o of ["host-busy", "host-lost", "refused", "unverified", "timeout"]) {
    check(`(K) unit: a remote ${o} is ignored entirely (no red invented)`, M.redSelfCheckOnTip([row({ ...REM, passed: false, hostOutcome: o })], "H") === undefined);
  }
  check("(K) unit: a remote genuine FAIL counts as red", M.redSelfCheckOnTip([row({ ...REM, opId: "rf", passed: false, hostOutcome: "fail" })], "H")?.opId === "rf");
  check("(K) unit: a LOCAL green after a remote fail clears it (a real local verdict)", M.redSelfCheckOnTip([row({ ...REM, passed: false, hostOutcome: "fail" }), row({ opId: "lg" })], "H") === undefined);
  check("(K) unit: a remote infra outcome never hides an older local red", M.redSelfCheckOnTip([row({ opId: "loc", passed: false }), row({ ...REM, passed: false, hostOutcome: "host-busy" })], "H")?.opId === "loc");
}
{
  // The exact sequence: local red, offload enabled, remote green, interval landing still gated.
  const { p, db, sessions, host, calls } = await scenario("kseq", "exit 0", { mergeGate: "off", mergeGateInterval: 5 });
  sessions.gateOpRetainMs = 0; // the self-check cache would otherwise serve the local red to the offloaded re-run on the same head
  const passingGate = sessions.runGate;
  sessions.runGate = async () => ({ passed: false, steps: [], failedStep: "local red" });
  const red = await sessions.runWorkerGate(p.workerId);
  check("(K) sequence: the local self-check is red", red.ok && red.value.passed === false && red.value.where === undefined);
  sessions.runGate = passingGate;
  setProjectHost(db, p.projId, host.id, "offload", true);
  const green = await sessions.runWorkerGate(p.workerId);
  check("(K) sequence: offload enabled, the remote self-check on the same head is green", green.ok && green.value.passed === true && green.value.where === `host:${host.id}`);
  const before = calls();
  const c = await tracked(sessions, p);
  check("(K) sequence: the interval landing is STILL gated (the local red stands; no ungated landing)", calls() === before + 1 && c.gateRan === true && c.skipped !== true);
  db.close();
}
{
  const { p, db, sessions, host, calls } = await scenario("kfail", "exit 7", { mergeGate: "off", mergeGateInterval: 5 });
  setProjectHost(db, p.projId, host.id, "offload", true);
  const rf = await sessions.runWorkerGate(p.workerId);
  check("(K) a remote genuine fail was recorded", rf.ok && rf.value.passed === false && rf.value.where === `host:${host.id}`);
  const c = await tracked(sessions, p);
  check("(K) a remote genuine fail on the tip forces the interval landing's local gate", calls() === 1 && c.gateRan === true && c.skipped !== true);
  db.close();
}
{
  const { p, db, sessions, host, calls } = await scenario("kinfra", "exit 0", { mergeGate: "off", mergeGateInterval: 5 });
  const dead = createHost(db, { name: "box-dead", address: "127.0.0.1", port: 1, user, hostKeyFingerprint: fx.fingerprint, privateKey: gen.privateKeyPem, lanes: 1, ramFloorMb: 0 }).host;
  setProjectHost(db, p.projId, dead.id, "offload", true);
  const r = await sessions.runWorkerGate(p.workerId);
  check("(K) a remote infra outcome (unreachable host) is a non-pass that is not a genuine fail", r.ok && r.value.passed === false && r.value.where === `host:${dead.id}` && r.value.hostOutcome !== "fail");
  const c = await tracked(sessions, p);
  check("(K) ...and does NOT force the local gate: the interval landing stays ungated", calls() === 0 && c.merged === true && c.skipped === true);
  void host;
  db.close();
}

{
  // A production-shaped remote TIMEOUT row (a real run that timed out, written by the real worker-gate path) is infra: it forces nothing on the interval landing.
  const { p, db, sessions, host, calls } = await scenario("ktmo", "sleep 30", { mergeGate: "off", mergeGateInterval: 5, gateCommandTimeoutMs: 3000 });
  setProjectHost(db, p.projId, host.id, "offload", true);
  const r = await sessions.runWorkerGate(p.workerId);
  const tmoRow = db.listGateEvents({ projectId: p.projId, limit: 50, offset: 0 }).items.find((x) => x.gateType === "worker");
  check("(K) a real remote timeout is recorded with hostOutcome timeout (never fail) on the verdict row", r.ok && r.value.passed === false && tmoRow?.where === `host:${host.id}` && tmoRow?.hostOutcome === "timeout" && tmoRow?.passed === false);
  const c = await tracked(sessions, p);
  check("(K) ...and does NOT count as red: the interval landing stays ungated", calls() === 0 && c.merged === true && c.skipped === true);
  db.close();
}

// ── (L) a throw inside ONE leg (the audit event write) never rejects the whole leg set while its sibling still runs ─────────
{
  const { p, db, sessions, host, calls } = await scenario("lthrow", "exit 0");
  const second = createHost(db, { name: "box-lthrow-2", address: "127.0.0.1", port: fx.port, user, hostKeyFingerprint: fx.fingerprint, privateKey: gen.privateKeyPem, lanes: 1, ramFloorMb: 0 }).host;
  setProjectHost(db, p.projId, host.id, "extra-leg", true, false);
  setProjectHost(db, p.projId, second.id, "extra-leg", true, false);
  const realAppend = db.appendEvent.bind(db);
  let thrown = 0;
  db.appendEvent = (e) => { if (e.kind === "host_gate" && thrown === 0) { thrown++; throw new Error("audit write failed"); } return realAppend(e); };
  const c = await sessions.confirmWorkerMerge(p.mgrId, p.workerId);
  check("(L) the confirm still settles (no rejection from the leg set) and both legs are reported, the throwing one as refused", thrown === 1 && Array.isArray(c.hostLegs) && c.hostLegs.length === 2 && c.hostLegs.filter((l) => l.outcome === "refused").length === 1 && c.merged === true && calls() === 1);
  check("(L) the merge-level leg registration is gone once every leg settled", sessions.mergeLegRuns.size === 0);
  db.close();
}

// ── (M) SESSION END: onPtyExit cancels a worker's RUNNING and QUEUED offloaded self-check, frees the lane, never a red; a local one keeps running ──
{
  const { p, db, sessions, host } = await scenario("mend", "echo m-up; sleep 60; exit 1");
  setProjectHost(db, p.projId, host.id, "offload", true);
  const w2 = await addSecondWorker(p, db, "mend");
  const running = sessions.runWorkerGate(p.workerId);
  check("(M) the first offloaded self-check holds the only lane", await until(() => sessions.gateQueueForManager(p.projId).hosts.some((h) => h.active === 1)));
  const queued = sessions.runWorkerGate(w2);
  check("(M) the second offloaded self-check queues behind it", await until(() => sessions.gateQueueForManager(p.projId).hosts.some((h) => h.queued === 1)));
  sessions.onPtyExit(w2); // the QUEUED one's worker ends first
  const q = await queued;
  check("(M) a queued offloaded self-check is cancelled when its worker's session ends (never a pass)", q.ok && q.value?.cancelled === true && q.value?.passed !== true);
  check("(M) the other worker's running self-check is untouched by that exit", sessions.gateQueueForManager(p.projId).hosts.some((h) => h.active === 1));
  sessions.onPtyExit(p.workerId);
  const r = await running;
  check("(M) a RUNNING offloaded self-check is cancelled when its worker's session ends (never a pass)", r.ok && r.value?.cancelled === true && r.value?.passed !== true);
  check("(M) the host lane is freed", await until(() => sessions.gateQueueForManager(p.projId).hosts.length === 0));
  const rows = db.listEvents(p.workerId).filter((e) => e.kind === "worker_gate");
  check("(M) the cancelled run settles as a `cancelled` worker_gate row, with no pass/fail verdict (so it can never count as red)", rows.some((e) => e.detail?.cancelled === true) && !rows.some((e) => e.detail?.hostOutcome === "fail" || e.detail?.passed === true || e.detail?.passed === false));
  db.close();
}
{
  // (N) a park stops the pty, which now cancels the offloaded self-check, so park_me / worker_park REFUSE while one is queued or running.
  const { p, db, host } = await scenario("park", "echo n-up; sleep 60; exit 1");
  setProjectHost(db, p.projId, host.id, "offload", true);
  const w2 = await addSecondWorker(p, db, "park");
  const livePty = { stop() {}, isAlive() { return true; }, isBusy() { return false; }, pendingAgentCount() { return 0; }, enqueueStdin() {} };
  const sessions = new SessionService(db, livePty, new OrchestrationControl(), { runGate: async () => ({ passed: true, steps: [] }), syncAttachBudgetMs: GENEROUS });
  const refusedBoth = (id) => { const a = sessions.parkWorker(p.mgrId, id, { minutes: 10 }); const b = sessions.parkSelf(id, { minutes: 10 }); return a.parked === false && a.reason === "gate-in-flight" && b.parkScheduled === false && b.reason === "gate-in-flight"; };
  const running = sessions.runWorkerGate(p.workerId);
  check("(N) the first offloaded self-check holds the lane", await until(() => sessions.gateQueueForManager(p.projId).hosts.some((h) => h.active === 1)));
  const queued = sessions.runWorkerGate(w2);
  check("(N) the second queues behind it", await until(() => sessions.gateQueueForManager(p.projId).hosts.some((h) => h.queued === 1)));
  check("(N) park_me and worker_park refuse `gate-in-flight` while the self-check RUNS", refusedBoth(p.workerId));
  check("(N) park_me and worker_park refuse `gate-in-flight` while the self-check is merely QUEUED", refusedBoth(w2));
  sessions.onPtyExit(w2); sessions.onPtyExit(p.workerId); // (the exit is what a park would have caused)
  await queued; await running;
  check("(N) once both settle, a park is no longer refused for a gate", await until(() => sessions.parkWorker(p.mgrId, p.workerId, { minutes: 10 }).reason !== "gate-in-flight"));
  db.close();
}
{
  // A LOCAL self-check is deliberately NOT cancelled at session end: its verdict stays reusable by worker_merge_confirm.
  const { p, db, host } = await scenario("lend", "exit 0");
  let release; const held = new Promise((res) => { release = res; }); let started = false;
  const sessions = new SessionService(db, { stop() {}, isAlive() { return false; }, enqueueStdin() {} }, new OrchestrationControl(), { runGate: async () => { started = true; await held; return { passed: true, steps: [] }; }, syncAttachBudgetMs: GENEROUS });
  const run = sessions.runWorkerGate(p.workerId);
  check("(M) the local self-check is running", await until(() => started));
  sessions.onPtyExit(p.workerId);
  let settled = false; run.then(() => { settled = true; });
  await new Promise((res) => setTimeout(res, 300));
  check("(M) a local self-check is still running after its worker's session ended", settled === false);
  release();
  const r = await run;
  check("(M) and it settles green (verdict kept)", r.value?.passed === true);
  db.close();
}

await fx.close();
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

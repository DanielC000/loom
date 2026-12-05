import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Named jobs through the REAL SessionService (fac2ad30 fix round): workerJobList/Run/Result/Cancel with two projects.
// Covers: the worker-only role gate, projectId taken from the worker's OWN row (never an argument), a host enabled only for ANOTHER
// project, the `host` disambiguation filter, the ambiguous-name refusal, the REAL branch-tip resolver (the sha the job runs is the
// worker branch's committed tip), the sha/shaIsCurrentTip fields, and the session-end cancel through the real `onPtyExit` chokepoint.
// The ssh runner is the registry's own test seam (a fake that records the call); nothing connects anywhere.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("loom-jobsvc-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createHost, setProjectHost } = await import("../dist/hosts/store.js");
const { defineJob } = await import("../dist/hosts/jobs.js");
const { generateHostKey } = await import("../dist/hosts/keygen.js");

const root = mkdtempManaged("loom-jobsvc-root-");
const repo = path.join(root, "repo");
fs.mkdirSync(repo, { recursive: true });
const git = (...a) => { const r = spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
git("init", "-q"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "t"); git("config", "core.autocrlf", "false");
fs.writeFileSync(path.join(repo, "a.txt"), "one\n"); git("add", "-A"); git("commit", "-q", "-m", "init");
git("checkout", "-q", "-b", "loom/wA");
fs.writeFileSync(path.join(repo, "a.txt"), "two\n"); git("commit", "-q", "-am", "worker commit");
const tipA = git("rev-parse", "loom/wA");
git("checkout", "-q", "-");
const mainTip = git("rev-parse", "HEAD");

const now = new Date().toISOString();
const db = new Db();
let alive = false; const setAlive = (v) => { alive = v; };
class SeamHost extends createSeamHost(PtyHost) { isAlive() { return alive; } }
const ptyHost = new SeamHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
const svc = new SessionService(db, ptyHost, new OrchestrationControl());

for (const id of ["pA", "pB"]) db.insertProject({ id, name: id, repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agA", projectId: "pA", name: "A", startupPrompt: "x", position: 0, profileId: null });
db.insertAgent({ id: "agB", projectId: "pB", name: "B", startupPrompt: "x", position: 0, profileId: null });
const mk = (id, o) => db.insertSession({
  id, projectId: o.projectId, agentId: o.projectId === "pB" ? "agB" : "agA", engineSessionId: `eng-${id}`, title: null, cwd: repo,
  processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null,
  role: o.role, parentSessionId: o.parentSessionId ?? null, ...(o.branch ? { branch: o.branch } : {}),
});
mk("mgrA", { projectId: "pA", role: "manager" });
mk("wA", { projectId: "pA", role: "worker", parentSessionId: "mgrA", branch: "loom/wA" });
mk("wB", { projectId: "pB", role: "worker", parentSessionId: "mgrA", branch: "loom/wA" });
mk("wNoBranch", { projectId: "pA", role: "worker", parentSessionId: "mgrA" });

const keyPath = path.join(root, "envelope.key");
const fp = `SHA256:${"A".repeat(43)}`;
const mkHost = (name) => createHost(db, { name, address: "127.0.0.1", port: 22, user: "u", hostKeyFingerprint: fp, privateKey: generateHostKey(name).privateKeyPem, lanes: 1, ramFloorMb: 0 }, keyPath).host;
const hA = mkHost("boxa");
const hB = mkHost("boxb");
defineJob(db, hA.id, { name: "unit", command: "echo a", timeoutSec: 60 });
defineJob(db, hA.id, { name: "dup", command: "echo dup-a", timeoutSec: 60 });
defineJob(db, hB.id, { name: "dup", command: "echo dup-b", timeoutSec: 60 });
defineJob(db, hB.id, { name: "only-b", command: "echo b", timeoutSec: 60 });
setProjectHost(db, "pA", hA.id, "jobs", true);
setProjectHost(db, "pA", hB.id, "jobs", true);
setProjectHost(db, "pB", hB.id, "jobs", true); // pB sees ONLY boxb

// the registry's test seam: a fake runner that records the call and settles on demand
const calls = []; const settle = [];
const reg = svc.jobRuns;
reg.deps.runner = (o) => new Promise((resolve) => {
  calls.push({ hostId: o.host.id, sha: o.sha, command: o.command });
  const done = (outcome) => resolve({ outcome, passed: outcome === "pass", where: `host:${o.host.id}`, runId: "r", durationMs: 1 });
  settle.push(done);
  o.signal?.addEventListener("abort", () => done("cancelled"), { once: true });
});
// Wait for an OBSERVABLE condition (bounded), never a fixed delay.
const until = async (cond, ms = 5000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) return false; await new Promise((r) => setImmediate(r)); } return true; };
const errOf =async (p) => { try { await p; return null; } catch (e) { return e instanceof Error ? e.message : String(e); } };

// ---- role gate ---------------------------------------------------------------------------------------------------------------
for (const [label, fn] of [
  ["job_list", () => svc.workerJobList("mgrA")], ["job_run", () => svc.workerJobRun("mgrA", { name: "unit" })],
  ["job_result", () => svc.workerJobResult("mgrA", "x")], ["job_cancel", () => svc.workerJobCancel("mgrA", "x")],
]) check(`(S1) ${label} refuses a non-worker session`, /worker-only surface/.test((await errOf(Promise.resolve().then(fn))) ?? ""));
check("(S1) an unknown session is refused", /unknown session/.test((await errOf(Promise.resolve().then(() => svc.workerJobList("nope")))) ?? ""));

// ---- project comes from the worker's own row ---------------------------------------------------------------------------------
check("(S2) job_list for a pA worker lists pA's enabled hosts' jobs (unit, dup x2, only-b)", svc.workerJobList("wA").jobs.map((j) => `${j.host}/${j.name}`).sort().join() === "boxa/dup,boxa/unit,boxb/dup,boxb/only-b");
check("(S2) job_list for a pB worker lists ONLY boxb's jobs", svc.workerJobList("wB").jobs.map((j) => `${j.host}/${j.name}`).sort().join() === "boxb/dup,boxb/only-b");
const bRefused = await svc.workerJobRun("wB", { name: "unit" });
check("(S2) a pB worker cannot run a job on a host enabled only for pA", "error" in bRefused && /no job named/.test(bRefused.error) && calls.length === 0);
const bHostFilter = await svc.workerJobRun("wB", { name: "unit", host: "boxa" });
check("(S2) naming the other project's host does not help either", "error" in bHostFilter && calls.length === 0);

// ---- ambiguity + the host filter ---------------------------------------------------------------------------------------------
const amb = await svc.workerJobRun("wA", { name: "dup" });
check("(S3) a name on several enabled hosts is refused as ambiguous and names the hosts", "error" in amb && /several hosts/.test(amb.error) && /boxa/.test(amb.error) && /boxb/.test(amb.error) && calls.length === 0);
const filtered = svc.workerJobRun("wA", { name: "dup", host: "boxb" });
await until(() => calls.length === 1);
check("(S3) `host` disambiguates: the run goes to boxb and runs boxb's command", calls.length === 1 && calls[0].hostId === hB.id && /dup-b/.test(calls[0].command));
settle[0]("pass");
const fres = await filtered;
check("(S3) the filtered run settles pass", fres.outcome === "pass" && fres.passed === true);

// ---- the real branch-tip resolver + sha fields -------------------------------------------------------------------------------
const run = svc.workerJobRun("wA", { name: "unit" });
await until(() => calls.length === 2);
check("(S4) the sha the job runs is the REAL committed tip of the worker's own branch (not main's)", calls.length === 2 && calls[1].sha === tipA && tipA !== mainTip);
settle[1]("pass");
const res = await run;
check("(S4) the result carries sha and shaIsCurrentTip:true", res.sha === tipA && res.shaIsCurrentTip === true);
git("checkout", "-q", "loom/wA"); fs.writeFileSync(path.join(repo, "a.txt"), "three\n"); git("commit", "-q", "-am", "newer"); git("checkout", "-q", "-");
const again = await svc.workerJobResult("wA", res.opId);
check("(S4) after the branch moves, job_result keeps the old sha and says shaIsCurrentTip:false", again.sha === tipA && again.shaIsCurrentTip === false);
check("(S4) another worker cannot fetch this run's result", "error" in (await svc.workerJobResult("wB", res.opId)));
const nb = await svc.workerJobRun("wNoBranch", { name: "unit" });
check("(S4) a worker with no branch is refused", "error" in nb && /no branch/.test(nb.error));
const missingBranch = await (async () => { mk("wGhost", { projectId: "pA", role: "worker", parentSessionId: "mgrA", branch: "loom/does-not-exist" }); return svc.workerJobRun("wGhost", { name: "unit" }); })();
check("(S4) a branch that does not resolve to a committed sha is refused, nothing runs", "error" in missingBranch && /could not be resolved/.test(missingBranch.error) && calls.length === 2);

// ---- job_cancel + session-end cancel through the real onPtyExit chokepoint ---------------------------------------------------
const long = svc.workerJobRun("wA", { name: "unit" });
await until(() => calls.length === 3);
check("(S5) setup: a job is running for wA", calls.length === 3);
svc.onPtyExit("wA"); // what every pty death (stop, retire, recycle hard-stop, merge finalize) reaches
// bounded on the observable event (the run settling): without the hook the job would run forever, which must read as a FAIL, not a hang
const ended = await Promise.race([long, new Promise((r) => setTimeout(() => r({ outcome: "still-running", passed: false, opId: null }), 3000))]);
check("(S5) ending the worker session cancels its running job (outcome cancelled, never pass)", ended.outcome === "cancelled" && ended.passed === false);
const fin = db.listEventsForWorker("wA").filter((e) => e.kind === "host_job_run" && e.detail.phase === "finished" && e.detail.opId === ended.opId);
check("(S5) the audit row records outcome cancelled with the reason", fin.length === 1 && fin[0].detail.outcome === "cancelled" && /worker session ended/.test(fin[0].detail.reason ?? ""));
check("(S5) the lane is free again", svc.hostLanes.snapshot().length === 0);
check("(S5) job_cancel on an already-settled run reports cancelled:false", svc.workerJobCancel("wA", ended.opId).cancelled === false);

// ---- park is refused while a job runs (a park stops the pty, which would cancel the job) --------------------------------------
setAlive(true);
const parkJob = svc.workerJobRun("wA", { name: "unit" });
await until(() => calls.length === 4);
check("(S6) setup: a job is running for wA", calls.length === 4 && svc.jobRuns.runningFor("wA") === 1);
const parkSelfRefused = svc.parkSelf("wA", { minutes: 5 });
check("(S6) park_me is refused with job-running while the job runs, and nothing was scheduled", parkSelfRefused.refused === true && parkSelfRefused.reason === "job-running" && /job_result/.test(parkSelfRefused.message) && db.countPendingWakes("wA") === 0);
const parkMgrRefused = svc.parkWorker("mgrA", "wA", { minutes: 5 });
check("(S6) the manager's worker_park is refused with the same job-running reason", parkMgrRefused.parked === false && parkMgrRefused.reason === "job-running" && db.countPendingWakes("wA") === 0 && !db.isWorkerParked("wA"));
check("(S6) the refused parks left the job untouched (still running, not cancelled)", svc.jobRuns.runningFor("wA") === 1 && svc.hostLanes.snapshot().some((h) => h.active === 1));
settle[3]("pass");
const parkJobRes = await parkJob;
check("(S6) the job then settles pass", parkJobRes.outcome === "pass" && svc.jobRuns.runningFor("wA") === 0);
const parkSelfOk = svc.parkSelf("wA", { minutes: 5 });
check("(S6) with no job left, park_me schedules a park (the refusal is job-specific)", parkSelfOk.parkScheduled === true);
check("(S6) worker_stop semantics are unchanged: ending the session still cancels a running job", await (async () => {
  const j = svc.workerJobRun("wA", { name: "unit" });
  await until(() => calls.length === 5);
  svc.onPtyExit("wA");
  const r = await Promise.race([j, new Promise((res) => setTimeout(() => res({ outcome: "still-running" }), 3000))]);
  return r.outcome === "cancelled";
})());
setAlive(false);

// ---- merge-leg lane priority is WIRED at the real call site: a leg is admitted ahead of an already-queued job ---------------------
// One-lane host dedicated to this section (port 9: nothing listens). A job holds the lane, a second job queues, then an extra-leg is
// started; when the holder finishes the LEG must take the lane. Without `priority: "high"` at the leg's runExclusive call the queued job wins.
const hL = createHost(db, { name: "boxleg", address: "127.0.0.1", port: 9, user: "u", hostKeyFingerprint: fp, privateKey: generateHostKey("boxleg").privateKeyPem, lanes: 1, ramFloorMb: 0 }, keyPath).host;
defineJob(db, hL.id, { name: "legjob", command: "echo leg", timeoutSec: 60 });
setProjectHost(db, "pA", hL.id, "jobs", true);
mk("wA2", { projectId: "pA", role: "worker", parentSessionId: "mgrA", branch: "loom/wA" });
const base = calls.length;
const holder = svc.workerJobRun("wA", { name: "legjob" });
await until(() => calls.length === base + 1);
const queuedJob = svc.workerJobRun("wA2", { name: "legjob" });
await until(() => svc.hostLanes.snapshot().some((h) => h.hostId === hL.id && h.queued === 1));
check("(S7) setup: the holder runs and the second job is queued on the one-lane host", calls.length === base + 1);
setProjectHost(db, "pA", hL.id, "extra-leg", true, false);
setProjectHost(db, "pA", hA.id, "extra-leg", false, false);
setProjectHost(db, "pA", hB.id, "extra-leg", false, false);
const legOp = "legop-prio";
const legId = `${legOp}-${hL.id.slice(0, 8)}`;
const legRun = svc.runExtraLegs({ projectId: "pA", repoPath: repo, branch: "loom/wA", sessionId: "wA", taskId: null, command: "echo leg", timeoutMs: 30000, opId: legOp, managerSessionId: "mgrA" });
await until(() => svc.hostLanes.snapshot().some((h) => h.hostId === hL.id && h.queued === 2));
check("(S7) setup: the leg is queued behind the already-queued job (2 waiting)", svc.hostLanes.snapshot().some((h) => h.hostId === hL.id && h.queued === 2));
settle[base]("pass"); // the holder finishes: the lane is granted to exactly one waiter
await holder;
const lane = svc.hostLanes.snapshot().find((h) => h.hostId === hL.id);
const running = (lane?.entries ?? []).filter((e) => e.phase === "running").map((e) => e.opId);
check("(S7) the extra-leg, not the earlier-queued job, was admitted to the freed lane", running.length === 1 && running[0] === legId && calls.length === base + 1);
svc.hostLanes.cancel(legId, "test done"); // the leg's real runOnHost never needs to finish
await legRun;
await until(() => calls.length === base + 2); // the queued job is admitted next
check("(S7) the queued job runs only after the leg released the lane", calls.length === base + 2);
settle[base + 1]("pass");
await queuedJob;

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

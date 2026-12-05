import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Named jobs on a compute host (cluster card 2, fac2ad30). Two layers:
//   (A) pure/hermetic: job definition validation, bindJobArgs against shell-metacharacter / wrong-type / out-of-range input, the
//       exact command text buildJobCommand assembles, the per-host lane cap and cancel (a controllable runner seam).
//   (B) END TO END against the same REAL ssh fixture card 1 uses (test/_ssh-host-fixture.mjs): a defined job really runs on the
//       fixture host, integer args arrive as LOOM_ARG_*, and a hostile name / arg NEVER runs anything (a canary file the hostile
//       text would create does not appear, while a POSITIVE CONTROL proves the same text DOES create it when it is a command).
// What this does NOT cover: real setsid/flock/process-group semantics on win32 (shimmed; card 1's evidence covers them on Linux).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("loom-jobs-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { createHost, setProjectHost, HostInputError } = await import("../dist/hosts/store.js");
const { defineJob, removeJob, bindJobArgs, buildJobCommand, jobCatalog, validateJobInput, JobRunRegistry, MAX_RUNNING_JOBS_PER_SESSION } = await import("../dist/hosts/jobs.js");
const { HostLanes } = await import("../dist/hosts/lanes.js");
const { generateHostKey } = await import("../dist/hosts/keygen.js");
const { startSshHostFixture } = await import("./_ssh-host-fixture.mjs");

const root = mkdtempManaged("loom-jobs-root-");
const db = new Db(path.join(root, "t.db"));
const keyPath = path.join(root, "envelope.key");
const throws = (fn) => { try { fn(); return null; } catch (e) { return e; } };

// ---- (A1) definition validation ---------------------------------------------------------------------------------------------
const okDef = { name: "shard-test", command: 'echo "$LOOM_ARG_SHARDS"', args: [{ name: "shards", min: 1, max: 8, default: 4 }], timeoutSec: 600 };
check("(A1) a well-formed job validates", validateJobInput(okDef).name === "shard-test");
for (const [label, bad] of [
  ["name with a space/semicolon", { ...okDef, name: "x; rm -rf /" }],
  ["upper-case name", { ...okDef, name: "Shard" }],
  ["empty command", { ...okDef, command: "  " }],
  ["NUL in command", { ...okDef, command: "echo\0x" }],
  ["arg name with $() ", { ...okDef, args: [{ name: "a$(id)", min: 1, max: 2, default: null }] }],
  ["arg min > max", { ...okDef, args: [{ name: "a", min: 5, max: 1, default: null }] }],
  ["arg bounds not integers", { ...okDef, args: [{ name: "a", min: 0.5, max: 3, default: null }] }],
  ["arg bounds past the int limit", { ...okDef, args: [{ name: "a", min: 0, max: 2 ** 40, default: null }] }],
  ["arg default out of range", { ...okDef, args: [{ name: "a", min: 1, max: 3, default: 9 }] }],
  ["duplicate arg", { ...okDef, args: [{ name: "a", min: 1, max: 3, default: 1 }, { name: "a", min: 1, max: 3, default: 1 }] }],
  ["timeout too large", { ...okDef, timeoutSec: 10 ** 7 }],
]) check(`(A1) refused: ${label}`, throws(() => validateJobInput(bad)) instanceof HostInputError);

// ---- (A2) bindJobArgs: the only things a worker can send ---------------------------------------------------------------------
const job = { args: [{ name: "shards", min: 1, max: 8, default: 4 }, { name: "seed", min: 0, max: 99, default: null }] };
const good = bindJobArgs(job, { seed: 7 });
check("(A2) in-range ints bind; the default fills an omitted optional arg", good.ok && good.values.shards === 4 && good.values.seed === 7);
const HOSTILE = ["1; touch /tmp/pwn", "$(id)", "`id`", "1 && id", "1\n id", "1|id", "../../etc/passwd", "'; id; '", "٣"];
for (const h of HOSTILE) check(`(A2) a STRING value is refused: ${JSON.stringify(h)}`, bindJobArgs(job, { seed: h }).ok === false);
for (const [label, v] of [["float", 1.5], ["NaN", NaN], ["Infinity", Infinity], ["too big", 2 ** 53], ["negative below min", -1], ["above max", 100], ["null (required arg)", null], ["boolean", true], ["array", [1]], ["object", { a: 1 }]]) {
  check(`(A2) refused value: ${label}`, bindJobArgs(job, { seed: v }).ok === false);
}
for (const k of ["rm -rf /", "shards; id", "__proto__", "constructor", "SEED", "other"]) check(`(A2) an undeclared / hostile arg KEY is refused: ${JSON.stringify(k)}`, bindJobArgs(job, { seed: 1, [k]: 1 }).ok === false);
check("(A2) a missing required arg is refused", bindJobArgs(job, {}).ok === false);
check("(A2) args that are not an object are refused", bindJobArgs(job, "seed=1").ok === false && bindJobArgs(job, [1]).ok === false);
check("(A2) POSITIVE CONTROL: the matcher accepts the boundary values", bindJobArgs(job, { seed: 0 }).ok && bindJobArgs(job, { seed: 99, shards: 8 }).ok);

// ---- (A3) the exact command text ---------------------------------------------------------------------------------------------
const cmd = buildJobCommand({ command: 'echo "$LOOM_ARG_SHARDS"', args: job.args.slice(0, 1) }, { shards: 6 });
check("(A3) the command is `LOOM_ARG_*=<digits>` assignments + the human text, nothing else", cmd === 'LOOM_ARG_SHARDS=6; export LOOM_ARG_SHARDS\necho "$LOOM_ARG_SHARDS"');
check("(A3) a job with no args runs exactly its text", buildJobCommand({ command: "make test", args: [] }, {}) === "make test");
check("(A3) buildJobCommand refuses a non-integer even if called directly (defence in depth)", throws(() => buildJobCommand({ command: "x", args: job.args.slice(0, 1) }, { shards: "1; id" })) instanceof Error);

// ---- (A4) lane cap + cancel through a controllable runner seam -------------------------------------------------------------------
const mkProject = (id) => db.insertProject({ id, name: id, repoPath: root, vaultPath: root, config: {}, createdAt: new Date().toISOString(), archivedAt: null });
mkProject("p1");
const gen = generateHostKey("fixture");
const fx = await startSshHostFixture({ root, authorizedPublicKeyLine: gen.publicKeyLine });
const user = os.userInfo().username;
const { host } = createHost(db, { name: "jobbox", address: "127.0.0.1", port: fx.port, user, hostKeyFingerprint: fx.fingerprint, privateKey: gen.privateKeyPem, lanes: 1, ramFloorMb: 0 }, keyPath);
defineJob(db, host.id, { name: "slow", command: "sleep 30", timeoutSec: 60 });
defineJob(db, host.id, { name: "other", command: "true", timeoutSec: 60 });
check("(A4) a job is not visible to a project that has not enabled the host for `jobs`", jobCatalog(db, "p1").length === 0);
setProjectHost(db, "p1", host.id, "jobs", true);
check("(A4) after enabling, the catalog lists the jobs by name and never the command text", jobCatalog(db, "p1").map((j) => j.name).sort().join() === "other,slow" && !JSON.stringify(jobCatalog(db, "p1")).includes("sleep 30"));

const lanes = new HostLanes();
const calls = [];
const gates = [];
const fakeRunner = (o) => new Promise((resolve) => {
  calls.push(o.command);
  const done = (outcome) => resolve({ outcome, passed: outcome === "pass", where: `host:${o.host.id}`, runId: "r", durationMs: 1 });
  gates.push(done);
  o.signal?.addEventListener("abort", () => done("cancelled"), { once: true });
});
const fakeReg = new JobRunRegistry({ db, hostLanes: lanes, resolveTip: async () => "a".repeat(40), spillPath: (id) => path.join(root, `${id}.log`), runner: fakeRunner });
const base = { projectId: "p1", managerSessionId: "m1", taskId: null, repoPath: root, branch: "loom/x", args: {} };
const s1 = await fakeReg.start({ ...base, sessionId: "w1", jobName: "slow" });
const s2 = await fakeReg.start({ ...base, sessionId: "w2", jobName: "other" });
check("(A4) two jobs on a 1-lane host: the SECOND is queued behind the first (reused HostLanes cap)", "opId" in s1 && "opId" in s2 && lanes.snapshot()[0]?.active === 1 && lanes.snapshot()[0]?.queued === 1 && calls.length === 1);
check("(A4) another worker cannot read or cancel a run it did not start", "error" in (await fakeReg.await(s1.opId, "w2", 10)) && fakeReg.cancel(s1.opId, "w2") === false);
check("(A4) cancel by the owner aborts the running op: outcome cancelled, never pass", fakeReg.cancel(s1.opId, "w1") === true && (await fakeReg.await(s1.opId, "w1", 5000)).outcome === "cancelled");
await new Promise((r) => setTimeout(r, 50));
check("(A4) the queued op got the freed lane", calls.length === 2);
gates[1]("host-lost");
const lostR = await fakeReg.await(s2.opId, "w2", 5000);
check("(A4) host-lost surfaces as a non-pass and says so", lostR.outcome === "host-lost" && lostR.passed === false && /not a success|never a success/i.test(lostR.note ?? ""));
const burst = [];
for (let i = 0; i < MAX_RUNNING_JOBS_PER_SESSION + 1; i++) burst.push(await fakeReg.start({ ...base, sessionId: "w3", jobName: "slow" }));
check(`(A4) at most ${MAX_RUNNING_JOBS_PER_SESSION} running jobs per worker session`, burst.filter((b) => "opId" in b).length === MAX_RUNNING_JOBS_PER_SESSION && "refused" in burst[MAX_RUNNING_JOBS_PER_SESSION]);
for (const g of gates) g("cancelled");

// ---- (A5) fix round: cap race, session-end cancel, lane priority, result sha ----------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Wait for an OBSERVABLE condition (bounded), never a fixed delay: every wait below is anchored to the event it needs.
const until = async (cond, ms = 5000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) return false; await new Promise((r) => setImmediate(r)); } return true; };
const mkReg = (opts = {}) => {
  const l = new HostLanes();
  const cs = []; const gs = [];
  const runner = (o) => new Promise((resolve) => {
    cs.push(o.command);
    const done = (outcome) => resolve({ outcome, passed: outcome === "pass", where: `host:${o.host.id}`, runId: "r", durationMs: 1 });
    gs.push(done);
    o.signal?.addEventListener("abort", () => done("cancelled"), { once: true });
  });
  return { l, cs, gs, reg: new JobRunRegistry({ db, hostLanes: l, resolveTip: opts.resolveTip ?? (async () => "b".repeat(40)), spillPath: (id) => path.join(root, `${id}.log`), runner }) };
};

// (1) the cap is reserved BEFORE the tip resolves: five parallel starts with a slow resolver must not all start.
{
  const { reg, gs } = mkReg({ resolveTip: async () => { await sleep(20); return "c".repeat(40); } });
  const rs = await Promise.all(Array.from({ length: 5 }, () => reg.start({ ...base, sessionId: "wP", jobName: "slow" })));
  check(`(A5) PARALLEL start: exactly ${MAX_RUNNING_JOBS_PER_SESSION} of 5 simultaneous starts proceed (the cap holds across the tip await)`, rs.filter((r) => "opId" in r).length === MAX_RUNNING_JOBS_PER_SESSION);
  const failed = mkReg({ resolveTip: async () => null });
  const r1 = await failed.reg.start({ ...base, sessionId: "wP", jobName: "slow" });
  const r2 = await failed.reg.start({ ...base, sessionId: "wP", jobName: "slow" });
  const r3 = await failed.reg.start({ ...base, sessionId: "wP", jobName: "slow" });
  check("(A5) a start refused for an unresolvable tip releases its reserved slot (three in a row all refuse for the tip, never for the cap)", [r1, r2, r3].every((r) => "refused" in r && /could not be resolved/.test(r.refused)));
  for (const g of gs) g("cancelled");
}

// (2) a worker session that ends cancels its running and queued jobs, frees the lane and leaves audit rows.
{
  const { reg, l, cs } = mkReg();
  const run1 = await reg.start({ ...base, sessionId: "wEnd", jobName: "slow" });
  const run2 = await reg.start({ ...base, sessionId: "wEnd", jobName: "slow" });
  const other = await reg.start({ ...base, sessionId: "wKeep", jobName: "slow" });
  check("(A5) setup: one job running, one queued behind it (1-lane host), and another worker's job queued too", l.snapshot()[0]?.active === 1 && l.snapshot()[0]?.queued === 2 && cs.length === 1);
  const n = reg.cancelSession("wEnd", "the worker session ended");
  const [a1, a2] = [await reg.await(run1.opId, "wEnd", 5000), await reg.await(run2.opId, "wEnd", 5000)];
  check("(A5) cancelSession cancels BOTH the running and the queued job of that session", n === 2 && a1.outcome === "cancelled" && a2.outcome === "cancelled" && a1.passed === false);
  await until(() => l.snapshot()[0]?.entries[0]?.opId === other.opId && cs.length === 2);
  const snap = l.snapshot()[0];
  check("(A5) the lane is freed and handed to the OTHER worker's queued job; the ended worker's jobs are gone", snap?.entries.length === 1 && snap.entries[0].opId === other.opId && cs.length === 2);
  const fin = db.listEventsForWorker("wEnd").filter((e) => e.kind === "host_job_run" && e.detail.phase === "finished");
  check("(A5) audit: a `finished` host_job_run row per job with outcome cancelled and the reason", fin.length === 2 && fin.every((e) => e.detail.outcome === "cancelled" && /worker session ended/.test(e.detail.reason ?? "")));
  check("(A5) a session with nothing running cancels nothing", reg.cancelSession("wEnd", "again") === 0 && reg.cancelSession("nobody", "x") === 0);
  reg.cancelSession("wKeep", "cleanup");
  // a start still resolving its tip when the session ends is refused when it resumes (no orphan run)
  let tipStarted; const tipSeen = new Promise((r) => { tipStarted = r; });
  let releaseTip; const tipGate = new Promise((r) => { releaseTip = r; });
  const slowTip = mkReg({ resolveTip: async () => { tipStarted(); await tipGate; return "d".repeat(40); } });
  const pending = slowTip.reg.start({ ...base, sessionId: "wMid", jobName: "slow" });
  await tipSeen; // the start is now parked INSIDE the tip resolve
  setImmediate(() => releaseTip());
  slowTip.reg.cancelSession("wMid", "the worker session ended");
  const pr = await pending;
  check("(A5) a start that is mid-tip-resolve when its session ends is refused and starts nothing", "refused" in pr && slowTip.cs.length === 0 && slowTip.l.snapshot().length === 0);
}

// (3) lane priority: a queued merge leg goes ahead of queued worker-tier ops; a running op is never preempted; FIFO within a tier.
{
  const l = new HostLanes();
  const order = [];
  const releases = {};
  const op = (id, priority) => l.runExclusive({ hostId: "H", cap: 1, opId: id, projectId: "p1", ...(priority ? { priority } : {}) }, () => new Promise((resolve) => { order.push(id); releases[id] = resolve; }));
  const p0 = op("holder");
  const pj1 = op("job1");
  const pj2 = op("job2");
  const pLeg = op("leg", "high");
  const pLeg2 = op("leg2", "high");
  await until(() => l.snapshot()[0]?.queued === 4); // all four are parked behind the holder
  check("(A5) PRIORITY: a running job is never preempted by a later leg", order.join() === "holder" && l.snapshot()[0].active === 1);
  releases.holder();
  await until(() => order.length === 2);
  check("(A5) PRIORITY: with lanes full and jobs queued before it, the leg gets the next free lane", order.join() === "holder,leg");
  releases.leg(); await until(() => order.length === 3);
  check("(A5) PRIORITY: FIFO within the leg tier (leg2 before any job)", order.join() === "holder,leg,leg2");
  releases.leg2(); await until(() => order.length === 4);
  releases.job1(); await until(() => order.length === 5);
  check("(A5) PRIORITY: FIFO within the job tier after the legs", order.join() === "holder,leg,leg2,job1,job2");
  releases.job2();
  await Promise.all([p0, pj1, pj2, pLeg, pLeg2]);
  const plain = new HostLanes();
  const ord2 = []; const rel2 = {};
  const op2 = (id) => plain.runExclusive({ hostId: "H", cap: 1, opId: id, projectId: "p1" }, () => new Promise((resolve) => { ord2.push(id); rel2[id] = resolve; }));
  const q = [op2("a"), op2("b"), op2("c")];
  await until(() => ord2.length === 1); rel2.a(); await until(() => ord2.length === 2); rel2.b(); await until(() => ord2.length === 3); rel2.c(); await Promise.all(q);
  check("(A5) POSITIVE CONTROL: with no priority set, the queue is plain FIFO", ord2.join() === "a,b,c");
}

// (4) result sha + shaIsCurrentTip
{
  let tip = "e".repeat(40);
  const { reg, gs } = mkReg({ resolveTip: async () => tip });
  const s = await reg.start({ ...base, sessionId: "wSha", jobName: "other" });
  gs[0]("pass");
  const r1 = await reg.await(s.opId, "wSha", 5000);
  check("(A5) result carries the sha the job ran and shaIsCurrentTip:true while the branch has not moved", r1.sha === "e".repeat(40) && r1.shaIsCurrentTip === true);
  tip = "f".repeat(40);
  const r2 = await reg.await(s.opId, "wSha", 5000);
  check("(A5) after the branch moves the same result says shaIsCurrentTip:false (and keeps the sha it ran)", r2.sha === "e".repeat(40) && r2.shaIsCurrentTip === false);
}

// ---- (B) END TO END on the real ssh fixture ------------------------------------------------------------------------------------
const repo = path.join(root, "repo");
fs.mkdirSync(repo, { recursive: true });
const git = (...a) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
git("init", "-q"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "t"); git("config", "core.autocrlf", "false");
fs.writeFileSync(path.join(repo, "hello.txt"), "tracked content\n");
git("add", "-A"); git("commit", "-q", "-m", "init");
const sha = git("rev-parse", "HEAD").stdout.trim();
const canaryDir = path.join(root, "canary").replace(/\\/g, "/");
fs.mkdirSync(canaryDir, { recursive: true });
const toPosix = (p) => (process.platform === "win32" ? p.replace(/^([A-Za-z]):/, (_m, d) => `/${d.toLowerCase()}`) : p);

defineJob(db, host.id, { name: "echo-n", command: 'echo "N=$LOOM_ARG_N"; cat hello.txt', args: [{ name: "n", min: 1, max: 9, default: null }], timeoutSec: 120 });
defineJob(db, host.id, { name: "nonzero", command: "exit 3", timeoutSec: 60 });
// The real runOnHost reads the key through the envelope-key seam (`keyPath`), so the runner wraps it with the test's key path.
const regKeyed = new JobRunRegistry({
  db, hostLanes: new HostLanes(), resolveTip: async () => sha, spillPath: (id) => path.join(root, `spill-${id}.log`),
  runner: async (o) => (await import("../dist/hosts/remote-run.js")).runOnHost({ ...o, keyPath }),
});
const startK = (jobName, args) => regKeyed.start({ projectId: "p1", sessionId: "wE", managerSessionId: "mE", taskId: null, repoPath: repo, branch: "loom/e2e", jobName, args });

const okRun = await startK("echo-n", { n: 5 });
const okRes = await regKeyed.await(okRun.opId, "wE", 120_000);
check("(B) a defined job runs on the real fixture host: pass, where host:<id>", okRes.outcome === "pass" && okRes.passed === true && okRes.where === `host:${host.id}`);
check("(B) the integer arg arrived as LOOM_ARG_N and the tracked tree was present", (okRes.outputTail ?? "").includes("N=5") && (okRes.outputTail ?? "").includes("tracked content"));
const nz = await regKeyed.await((await startK("nonzero", {})).opId, "wE", 120_000);
check("(B) a non-zero exit is `fail`, never a pass", nz.outcome === "fail" && nz.passed === false && nz.failedStatus === 3);

// hostile input: nothing may run on the host
const execsBefore = fx.state.execs.length;
const canary = `${canaryDir}/PWNED`;
const hostileName = `echo-n; touch ${toPosix(canary)}`;
const hostileCases = [
  ["unknown job name with shell text", () => startK(hostileName, { n: 1 })],
  ["string arg value with shell text", () => startK("echo-n", { n: `1; touch ${toPosix(canary)}` })],
  ["undeclared arg key with shell text", () => startK("echo-n", { n: 1, [`x; touch ${toPosix(canary)}`]: 1 })],
  ["out-of-range integer", () => startK("echo-n", { n: 10 })],
];
for (const [label, fn] of hostileCases) {
  const r = await fn();
  check(`(B) hostile "${label}" is refused before anything is sent`, "refused" in r);
}
check("(B) NO ssh exec reached the host for any hostile call", fx.state.execs.length === execsBefore);
check("(B) the canary the hostile text would create does not exist", !fs.existsSync(path.join(canaryDir, "PWNED")));
// POSITIVE CONTROL: the same text, as a job DEFINITION (human-authored command), does run and DOES create the canary, so the absence above is meaningful.
defineJob(db, host.id, { name: "canary-control", command: `touch ${toPosix(canary)}`, timeoutSec: 60 });
const ctl = await regKeyed.await((await startK("canary-control", {})).opId, "wE", 120_000);
check("(B) POSITIVE CONTROL: the same `touch` as a human-defined job runs on the fixture and creates the canary", ctl.outcome === "pass" && fs.existsSync(path.join(canaryDir, "PWNED")));

// audit: attempt then outcome, validated args only, no command text
const evs = db.listEventsForWorker("wE").filter((e) => e.kind === "host_job_run" && e.detail.jobName === "echo-n");
const phases = evs.map((e) => e.detail.phase).join();
check("(B) audit: a `started` then a `finished` host_job_run row for the run", phases === "started,finished");
check("(B) audit rows carry the validated integer args and no command text", evs.every((e) => e.detail.args?.n === 5 && !JSON.stringify(e).includes("cat hello.txt")));
check("(B) audit: a refused hostile call wrote no run row (only echo-n, nonzero and canary-control have rows)",
  [...new Set(db.listEventsForWorker("wE").filter((e) => e.kind === "host_job_run").map((e) => e.detail.jobName))].sort().join() === "canary-control,echo-n,nonzero");

// the job table follows its host and survives redefinition by name
defineJob(db, host.id, { name: "echo-n", command: "echo v2", timeoutSec: 60 });
check("(B) redefining by (host, name) replaces, not duplicates", db.listHostJobs(host.id).filter((j) => j.name === "echo-n").length === 1 && db.getHostJobByName(host.id, "echo-n").command === "echo v2");
removeJob(db, host.id, "other");
check("(B) removeJob deletes by name; an unknown name is a 404-shaped refusal", db.getHostJobByName(host.id, "other") === undefined && throws(() => removeJob(db, host.id, "other"))?.status === 404);

await fx.close();
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

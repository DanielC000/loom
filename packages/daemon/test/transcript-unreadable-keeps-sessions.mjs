// Card 20ddf9da: a transcript folder that gives no answer marks nothing dead, loses nothing, and the fleet comes
// back once, in the same process or at a later boot. Fake pty, injected fs errors, throwaway homes only.
// Run: 1) build daemon, 2) node test/transcript-unreadable-keeps-sessions.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { finishAndExit } from "./_tmp-fixture.mjs";
import { makeWorld, check, exitCode, refusal, randomUUID } from "./_pause-restart-fixture.mjs";

// The fixture already made these temp folders; restated here, where the real-home guard reads them.
process.env.HOME = path.join(process.env.LOOM_HOME, "home");
process.env.USERPROFILE = path.join(process.env.LOOM_HOME, "home");
delete process.env.CLAUDE_CONFIG_DIR;

const { sweepDeadSessions } = await import("../dist/sessions/liveness.js");
const { isDurablyResumable } = await import("../dist/sessions/recycle-settle-reconcile.js");
const { SCRATCH_ROOT_DIR } = await import("../dist/paths.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");

const projects = path.join(os.homedir(), ".claude", "projects");
const old = new Date(Date.now() - 40 * 86400000).toISOString();

/** Make every filesystem call under the claude projects folder fail with `code`. Returns the undo. */
function deny(code) {
  const root = path.resolve(projects).toLowerCase();
  const hit = (p) => { const r = path.resolve(String(p)).toLowerCase(); return r === root || r.startsWith(root + path.sep); };
  const err = () => Object.assign(new Error(code), { code });
  const saved = [];
  const patch = (o, k, f) => { const real = o[k]; saved.push([o, k, real]); o[k] = (p, ...a) => (hit(p) ? f() : real.call(o, p, ...a)); };
  patch(fs, "existsSync", () => false);
  for (const k of ["readdirSync", "statSync", "lstatSync"]) patch(fs, k, () => { throw err(); });
  for (const k of ["readdir", "stat", "lstat"]) patch(fs.promises, k, () => Promise.reject(err()));
  syncBuiltinESMExports();
  return () => { for (const [o, k, f] of saved) o[k] = f; syncBuiltinESMExports(); };
}
const faults = {
  EACCES: () => deny("EACCES"),
  EMFILE: () => deny("EMFILE"),
  "ENOENT-root": () => { fs.renameSync(projects, projects + ".away"); return () => fs.renameSync(projects + ".away", projects); },
  junction: () => {
    const store = path.join(os.homedir(), `store-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(store);
    const dirs = fs.readdirSync(projects);
    for (const d of dirs) { fs.renameSync(path.join(projects, d), path.join(store, d)); fs.symlinkSync(path.join(store, d), path.join(projects, d), "junction"); }
    fs.renameSync(store, store + ".away");
    return () => {
      fs.renameSync(store + ".away", store);
      // unlink removes the link itself; rmdir refuses a symlink on POSIX.
      for (const d of dirs) { fs.unlinkSync(path.join(projects, d)); fs.renameSync(path.join(store, d), path.join(projects, d)); }
    };
  },
};

/** Ten sessions: two managers, five live workers, and one worker each parked, stopped and held by a pause. */
async function fleet() {
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a", "b"]);
  fs.writeFileSync(path.join(world.repo, ".gitignore"), "*.draft\n");
  execSync("git add .gitignore && git -c user.email=a@b -c user.name=a commit -qm ignore", { cwd: world.repo });
  const w = {};
  for (const [name, f] of [["w1", "a"], ["w2", "a"], ["w3", "a"], ["b1", "b"], ["b2", "b"], ["parked", "a"], ["stopped", "a"], ["held", "a"]]) w[name] = await world.worker(f, name);
  const ev = (kind, id) => world.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: id, kind, detail: {} });
  const sql = (q, ...a) => world.db.db.prepare(q).run(...a);
  // parked: taskless, idle for long, a clean worktree with a git-ignored draft. held: idle past the retention.
  ev("worker_parked", w.parked.id); await world.stopProcess(w.parked.id);
  sql("UPDATE sessions SET task_id = NULL, last_activity = ? WHERE id = ?", old, w.parked.id);
  await world.stopProcess(w.stopped.id); world.svc.recordHumanStop(w.stopped.id, "session_stop");
  ev("worker_held_by_pause", w.held.id); await world.stopProcess(w.held.id);
  sql("UPDATE sessions SET last_activity = ? WHERE id = ?", old, w.held.id);
  for (const n of ["parked", "held"]) fs.writeFileSync(path.join(w[n].worktreePath, "notes.draft"), "ignored");
  for (const s of Object.values(w)) { fs.mkdirSync(path.join(SCRATCH_ROOT_DIR, s.id), { recursive: true }); fs.writeFileSync(path.join(SCRATCH_ROOT_DIR, s.id, "draft.md"), "x"); }
  world.db.insertWake({ id: randomUUID(), sessionId: w.w1.id, wakeAt: new Date(Date.now() + 3_600_000).toISOString(), note: "later", createdAt: new Date().toISOString() });
  const live = ["mgr-a", "mgr-b", w.w1.id, w.w2.id, w.w3.id, w.b1.id, w.b2.id];
  return { world, w, live };
}

const row = (world, id) => world.db.getSession(id);
const sessionCount = (world) => world.db.listAllSessionsIncludingArchived().length;
const texts = (world, id) => world.queued(id);

/** One retry pass. A build without it resumes nothing, so the rows after it fail on what they assert. */
const retry = async (world) => (await world.svc.retryDeferredResumesOnce?.()) ?? { resumed: [], waiting: [] };

/** The worktree and scratch cleanups a boot runs, in index.ts's order. */
async function cleanups(world, protectedIds) {
  await world.svc.reconcileOrchestrationOnBoot(new Set(protectedIds));
  world.svc.startWorktreeGcSweeper();
  const until = Date.now() + 30_000;
  while (world.svc.sessionFilesGcRunning && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  await world.svc.sweepOrphanedWorktreesOnce();
  world.svc.stopWorktreeGcSweeper();
}

function checkNothingLost(tag, world, w) {
  for (const n of ["parked", "held"]) {
    check(`${tag} ${n}: worktree and its ignored draft kept`, fs.existsSync(path.join(w[n].worktreePath, "notes.draft")));
    check(`${tag} ${n}: scratch folder kept`, fs.existsSync(path.join(SCRATCH_ROOT_DIR, w[n].id, "draft.md")));
  }
}

function checkAllBack(tag, { world, w, live }, rows) {
  for (const id of live) check(`${tag} ${id.slice(0, 8)} is back`, world.host.isAlive(id), { state: row(world, id).processState });
  check(`${tag} no second copy of any session`, sessionCount(world) === rows, { now: sessionCount(world), rows });
  for (const n of ["w1", "w2", "w3"]) check(`${tag} ${n} is still under mgr-a`, row(world, w[n].id).parentSessionId === "mgr-a");
  for (const n of ["b1", "b2"]) check(`${tag} ${n} is still under mgr-b`, row(world, w[n].id).parentSessionId === "mgr-b");
  for (const n of ["parked", "stopped", "held"]) check(`${tag} ${n} was not started`, !world.host.isAlive(w[n].id));
  check(`${tag} parked is still parked`, world.db.isWorkerParked(w.parked.id));
  check(`${tag} stopped is still stopped`, world.db.isWorkerRetirementActive(w.stopped.id));
  check(`${tag} held is still held`, world.db.isWorkerPauseStartBlocked(w.held.id));
  check(`${tag} w1's wake is kept`, world.db.countPendingWakes(w.w1.id) === 1, world.db.countPendingWakes(w.w1.id));
}

// ── (1) unreadable at boot, readable later in the SAME process, then across TWO boots; both boot paths ──
for (const [fault, bootPath, boots] of [["EACCES", "crash", 1], ["EMFILE", "intent", 1], ["ENOENT-root", "crash", 2], ["junction", "intent", 2]]) {
  const tag = `(${fault}/${bootPath}/${boots} boot)`;
  const f = await fleet();
  const { world, w, live } = f;
  check(`${tag} precondition: a message for the busy w2 is queued`, world.svc.messageWorker("mgr-a", w.w2.id, "QUEUED-FOR-W2").delivered === false);
  const rows = sessionCount(world);
  const undo = faults[fault]();
  await sweepDeadSessions(world.db);
  const result = world.restart({ path: bootPath, ...(bootPath === "intent" ? { pending: { [w.w1.id]: ["PENDING-FOR-W1"] } } : {}) });
  await cleanups(world, live);
  const all = [...live, w.parked.id, w.stopped.id, w.held.id];
  check(`${tag} nothing is marked dead`, all.every((id) => row(world, id).resumability !== "dead"), all.map((id) => row(world, id).resumability));
  check(`${tag} nothing is counted as failed`, result.failed.length === 0 && (result.managersFailed?.length ?? 0) === 0, result);
  checkNothingLost(tag, world, w);
  check(`${tag} a second worker on a waiting worker's card is refused`, /waiting to be resumed/.test(await refusal(() => world.svc.spawnWorker("mgr-a", { agentId: "ad-a", taskId: w.w1.taskId, kickoffPrompt: "again" }))));
  check(`${tag} a resume by hand says it could not be read and changes nothing`, /cannot resume yet/.test(await refusal(() => world.svc.resume(w.w1.id))) && row(world, w.w1.id).resumability !== "dead");
  await retry(world);
  await retry(world);
  check(`${tag} still unreadable: nothing started`, live.every((id) => !world.host.isAlive(id)));
  check(`${tag} the reason is recorded once, not per session and try`, world.db.listEvents("").filter((e) => e.kind === "resume_deferred_unreadable").length === 1);
  if (boots === 2) {
    world.restart({ path: "crash" });
    await cleanups(world, []);
    checkNothingLost(`${tag} second boot`, world, w);
    check(`${tag} second boot, still unreadable: nothing marked, nothing started`, all.every((id) => row(world, id).resumability !== "dead") && live.every((id) => !world.host.isAlive(id)));
  }
  undo();
  const pass = await retry(world);
  check(`${tag} readable again: all seven resumed by one pass`, pass.resumed.length === live.length, pass);
  await retry(world);
  checkAllBack(tag, f, rows);
  check(`${tag} the message queued for w2 reaches it`, texts(world, w.w2.id).includes("QUEUED-FOR-W2"));
  if (bootPath === "intent") check(`${tag} the restart's unfinished input reaches w1 once`, texts(world, w.w1.id).split("PENDING-FOR-W1").length === 2);
}

// ── (2) the races: a manual or manager resume arrives while a session waits ──
{
  const f = await fleet();
  const { world, w, live } = f;
  const rows = sessionCount(world);
  const undo = faults.EACCES();
  world.restart({ path: "crash" });
  undo();
  world.svc.resume("mgr-a", { allowSuperseded: true });
  const manual = await world.svc.resumeWorkerForManager("mgr-a", w.w1.id, { source: "resume_tool" });
  check("(2) worker_resume while waiting resumes it", manual.resumed === true, manual);
  world.svc.resume(w.w2.id, { allowSuperseded: true });
  check("(2) a spawn on the card of a worker just resumed is refused", /live worker/.test(await refusal(() => world.svc.spawnWorker("mgr-a", { agentId: "ad-a", taskId: w.w2.taskId, kickoffPrompt: "again" }))));
  const pass = await retry(world);
  check("(2) the retry leaves the already resumed ones alone", !pass.resumed.includes(w.w1.id) && !pass.resumed.includes(w.w2.id), pass);
  world.svc.resume(w.w3.id, { allowSuperseded: true });
  checkAllBack("(2)", f, rows);
  check("(2) the owner's resume after the retry is a no-op", world.svc.resume(w.w3.id).id === w.w3.id && sessionCount(world) === rows);
}

// ── (3) a stop by hand while waiting takes it off the list; a kill-all does too ──
{
  const { world, w, live } = await fleet();
  const undo = faults.EACCES();
  world.restart({ path: "crash" });
  world.svc.recordHumanStop(w.w1.id, "session_stop");
  await world.svc.killAllWorkers();
  undo();
  await retry(world);
  check("(3) a worker stopped or killed while waiting is not started", !world.host.isAlive(w.w1.id) && !world.host.isAlive(w.w2.id));
  check("(3) the managers are", world.host.isAlive("mgr-a") && world.host.isAlive("mgr-b"));
}

// ── (4) the timer: armed once, retries by itself, gives up after its bound ──
{
  const { world, live } = await fleet();
  const undo = faults.EACCES();
  world.restart({ path: "crash" });
  world.svc.deferredRetryTiming = { intervalMs: 20, maxTicks: 500 };
  world.svc.startDeferredResumeRetries?.();
  undo();
  const until = Date.now() + 10_000;
  while (!live.every((id) => world.host.isAlive(id)) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  check("(4) the timer brings the fleet back without a call", live.every((id) => world.host.isAlive(id)));
  world.svc.stopDeferredResumeRetries?.();
}

// ── (5) positively gone is still dead and still said; an empty folder is not; a park outlives a gone transcript ──
{
  const { world, w, live } = await fleet();
  const file = (s) => path.join(projects, encodeProjectDir(path.resolve(s.worktreePath)), `${row(world, s.id).engineSessionId}.jsonl`);
  fs.unlinkSync(file(w.w1));
  fs.unlinkSync(file(w.parked));
  fs.unlinkSync(file(w.stopped));
  const marked = await sweepDeadSessions(world.db);
  check("(5) exactly the three whose transcript is gone are marked", marked === 3 && row(world, w.w1.id).resumability === "dead" && row(world, w.w2.id).resumability !== "dead", marked);
  const result = world.restart({ path: "crash" });
  check("(5) a gone transcript is still refused as before", /engine transcript missing/.test(await refusal(() => world.svc.resume(w.w1.id))));
  await cleanups(world, live.filter((id) => id !== w.w1.id));
  check("(5) a parked worker with a gone transcript keeps its worktree and scratch folder",
    fs.existsSync(path.join(w.parked.worktreePath, "notes.draft")) && fs.existsSync(path.join(SCRATCH_ROOT_DIR, w.parked.id)));
  check("(5) and nothing was listed to wait for", (await retry(world)).waiting.length === 0, result);
}
{
  const { world, w, live } = await fleet();
  // The root reads and holds nothing: no witness, and no session's own project folder.
  for (const d of fs.readdirSync(projects)) fs.rmSync(path.join(projects, d), { recursive: true, force: true });
  check("(6) a folder holding no transcript at all marks nothing", (await sweepDeadSessions(world.db)) === 0);
  await world.stopProcess(w.b1.id);
  const said = await refusal(() => world.svc.resume(w.b1.id));
  check("(6) and says the folder holds nothing, not that it could not be read", /holds no transcript at all/.test(said) && !/could not be read/.test(said), said);
}
{
  fs.rmSync(projects, { recursive: true, force: true });
  const world = await makeWorld(["a"]);
  const fresh = await world.worker("a", "never-ran", { turns: 0 });
  await world.stopProcess(fresh.id);
  fs.rmSync(projects, { recursive: true, force: true });
  const said = await refusal(() => world.svc.resume(fresh.id));
  check("(7) a first session that never wrote a transcript is told to start anew, not to try again", /nothing to resume/.test(said) && !/try again/.test(said), said);
  check("(7) and is not marked dead", row(world, fresh.id).resumability !== "dead");
}

// ── (8) the recycle reconciles with no answer: the lineage is neither stranded nor consolidated ──
{
  const { world, w } = await fleet();
  const undo = faults.EACCES();
  check("(8) a predecessor nobody can look up reads as resumable", isDurablyResumable(row(world, "mgr-a"), world.db));
  const at = new Date().toISOString();
  world.db.insertSession({ id: "mgr-a2", projectId: "p-a", agentId: "am-a", engineSessionId: null, title: null, cwd: world.repo, processState: "live", resumability: "unknown", busy: false, createdAt: at, lastActivity: at, lastError: null, role: "manager", gen: 1, recycledFrom: "mgr-a" });
  world.db.db.prepare("UPDATE sessions SET recycle_settle_pending_for = 'mgr-a2' WHERE id = 'mgr-a'").run();
  const { runBootRecoveryPrefix } = await import("../dist/sessions/boot-backstop.js");
  world.db.db.prepare("UPDATE sessions SET process_state = 'exited' WHERE id = 'mgr-a'").run();
  const pre = runBootRecoveryPrefix(world.db);
  check("(8) the early pass recovers the predecessor instead of stranding it", pre.early.recovered.length === 1 && pre.early.stranded.length === 0, pre.early);
  const later = world.svc.finishReconcilingRecycleSettles(pre.early);
  check("(8) the later pass stamps no stranded banner", later.strandedPredecessors.length === 0 && !/orphaned-fleet/.test(row(world, "mgr-a").lastError ?? ""), later);
  check("(8) the successor that never became ready is retired", row(world, "mgr-a2").resumability === "dead");
  undo();
  world.host.stop("mgr-a", "hard");
  await retry(world);
  check("(8) and the predecessor comes back, with its workers", world.host.isAlive("mgr-a") && row(world, w.w1.id).parentSessionId === "mgr-a");
}

await finishAndExit(exitCode());

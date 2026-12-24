import "./_guard.mjs";
// Card 4bd01bb0 — a manager's pause follows its recycle lineage: a manager cannot shed the owner's pause by
// recycling itself, and the owner can still lift or set it through any id of that lineage.
// Real Db + SessionService + git; fake pty. CLAUDE-FREE, NETWORK-FREE.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, cleanupPathSync, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("pausedlin-");
requireHermeticEnv();
process.env.LOOM_MCP_READY_TIMEOUT_MS = "25";
process.env.LOOM_GRACEFUL_GAP_MS = "50";
process.env.LOOM_GRACEFUL_RETRY_MS = "150";
process.env.LOOM_GRACEFUL_KILL_MS = "300";
process.env.CODEX_HOME = path.join(process.env.LOOM_HOME, "codex-home");
const sandboxHome = path.join(process.env.LOOM_HOME, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 400)}` : ""}`); if (!cond) failures++; };

const repo = path.join(os.tmpdir(), `loom-pausedlin-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# paused-lineage\n");
execSync(`git init -q && git config user.email pl@loom && git config user.name pl`, { cwd: repo });
commitAll(repo, "init", "-c user.email=pl@loom -c user.name=pl");

const db = new Db();
/** Whether each session read as paused at the moment its process was started. */
const pausedAtSpawn = new Map();
const control = new OrchestrationControl();
class Host extends createSeamHost(PtyHost) {
  getPid() { return 4242; }
  spawn(opts) {
    pausedAtSpawn.set(opts.sessionId, control.isPaused(opts.sessionId));
    return super.spawn(opts);
  }
  enqueueStdin() { return { delivered: true }; }
}
const host = new Host({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onReady(id) { db.setReachedReady(id); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
});
const svc = new SessionService(db, host, control, {});

/** A fresh project with one live manager, so scenarios share no state. */
let p = 0;
const world = () => {
  const P = `pl${++p}`;
  const now = new Date().toISOString();
  db.insertProject({ id: P, name: P, repoPath: repo, vaultPath: repo, config: { permission: { startupModeCycles: 0 } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${P}-mgr`, projectId: P, name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
  db.insertAgent({ id: `${P}-dev`, projectId: P, name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
  return { P, m1: svc.startManager(`${P}-mgr`).id };
};
const recycle = async (id) => (await svc.recycleManager(id, "carry on")).id;
const scopes = () => control.pausedScopes();
const only = (id) => scopes().length === 1 && scopes()[0] === id;
const clearPauses = () => { for (const s of scopes()) control.resume(s); };
const spawnRefusal = async (P, managerId) => {
  try { await svc.spawnWorker(managerId, { agentId: `${P}-dev`, kickoffPrompt: "go" }); return ""; } catch (e) { return e.message; }
};
const workersOf = (id) => db.listWorkers(id).filter((w) => w.processState === "live");

{
  const { P, m1 } = world();
  control.pause(m1);
  const m2 = await recycle(m1);
  check("(L1) the successor is paused from the moment its process starts", pausedAtSpawn.get(m2) === true, pausedAtSpawn.get(m2));
  check("(L1) the successor cannot spawn", /paused/.test(await spawnRefusal(P, m2)) && workersOf(m2).length === 0);
  svc.capQueue.record(m2, `${P}-dev`, null, "queued", {});
  await svc.maybeDrainCapQueue(m2);
  check("(L1) nor does its queue drain", workersOf(m2).length === 0 && svc.capQueue.listByManager(m2).length === 1, workersOf(m2).length);
  check("(L1) the pause is listed under the successor", only(m2), scopes());

  const m3 = await recycle(m2);
  check("(L2) a second recycle stays paused", control.isPaused(m3) && /paused/.test(await spawnRefusal(P, m3)));
  check("(L2) and is listed under the newest manager", only(m3), scopes());

  control.resume(m1); // an id recycled a while ago
  check("(L3) a resume sent to an old id lifts the current manager's pause", !control.isPaused(m3) && scopes().length === 0, scopes());
  control.pause(m1);
  check("(L3) a pause sent to an old id reaches the current manager", control.isPaused(m3) && only(m3), scopes());
  clearPauses();
  check("(L3 control) unpaused, the current manager spawns", (await spawnRefusal(P, m3)) === "");
}

{
  // A halted transfer: both halves can act.
  const { P, m1 } = world();
  control.pause(m1);
  const real = Db.prototype.reparentWakes;
  Db.prototype.reparentWakes = () => { throw new Error("injected permanent failure"); };
  let m2;
  try { m2 = await recycle(m1); } finally { Db.prototype.reparentWakes = real; }
  check("(H) precondition: the recycle halted", db.listEventsForSession(m2).some((e) => e.kind === "recycle_ownership_transfer_failed"));
  check("(H) both halves stay paused", /paused/.test(await spawnRefusal(P, m1)) && /paused/.test(await spawnRefusal(P, m2)));
  check("(H) the listed id is one of the two", scopes().length === 1 && [m1, m2].includes(scopes()[0]), scopes());
  host.deliverHook(m2, { hook_event_name: "SessionStart", session_id: `eng-${m2}` });
  const r = await svc.reattemptManagerOwnershipTransfer(m1, "handoff");
  check("(H) after the reattempt the successor is still paused", r.outcome === "resolved" && /paused/.test(await spawnRefusal(P, m2)), r);
  check("(H) and is the listed id", only(m2), scopes());
  clearPauses();
}

{
  // A hand-back: the owner paused the successor, which then died and gave the fleet back.
  const { P, m1 } = world();
  const real = Db.prototype.reparentWakes;
  Db.prototype.reparentWakes = () => { throw new Error("injected permanent failure"); };
  let m2;
  try { m2 = await recycle(m1); } finally { Db.prototype.reparentWakes = real; }
  control.pause(m2);
  check("(B) precondition: paused through the successor, the predecessor is paused too", control.isPaused(m1));
  db.reparentHaltedRecycleLineage(m2, m1);
  host.stop(m2, "hard");
  check("(B) the predecessor stays paused after the hand-back", control.isPaused(m1) && /paused/.test(await spawnRefusal(P, m1)));
  check("(B) and is the listed id", only(m1), scopes());
  clearPauses();
}

{
  // The Platform Lead's recycle links its successor the same way.
  const { P, m1 } = world();
  const now = new Date().toISOString();
  const lead = (id, extra) => db.insertSession({ id, projectId: P, agentId: `${P}-mgr`, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "platform", ...extra });
  const a = randomUUID(), b = randomUUID();
  lead(a, {});
  control.pause(a);
  lead(b, { recycledFrom: a, gen: 1 });
  db.setProcessState(a, "exited");
  check("(PL) a paused Lead's successor is paused and listed", control.isPaused(b) && only(b), scopes());
  check("(PL control) an unrelated manager is not", !control.isPaused(m1));
  clearPauses();
}

/** Archive and permanently delete a stopped generation. */
const erase = async (id) => {
  host.stop(id, "hard");
  db.setProcessState(id, "exited");
  db.archiveSession(id);
  svc.deleteArchivedSession(id);
  if (db.getSession(id)) throw new Error(`session ${id} was not deleted`);
};

// ---- (D) deleting any generation never lifts, hides or misnames the pause
for (const [tag, pick] of [["D root", (g) => g.m1], ["D middle", (g) => g.m2], ["D paused one", (g) => g.paused]]) {
  const { P, m1 } = world();
  const m2 = await recycle(m1);
  // The paused one is the third generation, or (for its own deletion) one that is then recycled past.
  let newest = await recycle(m2), paused = newest;
  control.pause(paused);
  if (tag === "D paused one") newest = await recycle(newest);
  const g = { m1, m2, paused };
  await erase(pick(g));
  check(`(${tag}) the current manager stays paused`, control.isPaused(newest) && /paused/.test(await spawnRefusal(P, newest)) && workersOf(newest).length === 0);
  check(`(${tag}) and is the one listed`, only(newest), scopes());
  const next = await recycle(newest);
  check(`(${tag}) a further recycle stays paused and listed`, control.isPaused(next) && only(next), scopes());
  control.resume(next);
  check(`(${tag}) a resume through a visible id lifts it`, !control.isPaused(next) && scopes().length === 0, scopes());
}
{
  // The newest generation is deleted: the pause is listed under one the owner can still see.
  const { m1 } = world();
  const m2 = await recycle(m1);
  control.pause(m1);
  db.setProcessState(m2, "exited");
  await erase(m2);
  check("(D newest) the older generation is listed", only(m1), scopes());
  control.resume(m1);
  check("(D newest) and lifts it", scopes().length === 0, scopes());
}

// ---- (N) no database read on a pause check, a global pause or a kill-all
{
  const { m1 } = world();
  let cur = m1;
  for (let i = 0; i < 4; i++) cur = await recycle(cur);
  control.pause(cur);
  control.statusChangeListener = () => { control.pausedScopes(); }; // what the gateway's broadcast reads
  const names = ["getSession", "getSuccessor", "hasSuccessor"];
  let reads = 0;
  const counting = async (fn) => {
    reads = 0;
    for (const n of names) db[n] = (...a) => { reads++; return Db.prototype[n].apply(db, a); };
    try { await fn(); } finally { for (const n of names) delete db[n]; }
    return reads;
  };
  check("(N control) the counter sees a read", (await counting(() => db.getSession(cur))) === 1, reads);
  const onRead = await counting(() => {
    control.isPaused(cur); control.isPaused(m1); control.isPaused("someone-else");
    control.wasPausedAt(cur, Date.now()); control.pausedScopes();
  });
  check("(N) isPaused, wasPausedAt and pausedScopes read nothing", onRead === 0, onRead);
  // Whom to stop comes from the pty host's memory, so the stop must be sent before any session row is read.
  const { P: NP, m1: nMgr } = world();
  await svc.spawnWorker(nMgr, { agentId: `${NP}-dev`, kickoffPrompt: "go" });
  let atStop, statements = 0, statementsAtStop;
  const prepare = db.db.prepare.bind(db.db);
  db.db.prepare = (sql) => { statements++; return prepare(sql); };
  host.stop = (...a) => { atStop ??= reads; statementsAtStop ??= statements; return Host.prototype.stop.apply(host, a); };
  await counting(() => svc.killAllWorkers());
  delete host.stop;
  delete db.db.prepare;
  check("(N) a kill-all reads no session row before its first stop", atStop === 0, atStop);
  check("(N) and prepares no database statement at all before it", statementsAtStop === 0 && statements > 0, { statementsAtStop, statements });
  delete control.statusChangeListener;
  clearPauses();
}

// ---- (E) the expiry history follows the lineage
{
  const { m1 } = world();
  control.pause(m1);
  const m2 = await recycle(m1);
  check("(E) a successor was paused when its predecessor was", control.wasPausedAt(m2, Date.now()));
  const during = Date.now();
  control.resume(m2);
  const m3 = await recycle(m2);
  check("(E) also one born after the lift", control.wasPausedAt(m3, during));
  check("(E control) an unrelated manager was not", !control.wasPausedAt("someone-else", during));
}
{
  // End to end: an entry queued before a recycle expires under the pause its successor inherited.
  const { P, m1 } = world();
  const texts = [];
  const realSend = svc.enqueueDurableMessage;
  svc.enqueueDurableMessage = (to, text, ...rest) => { texts.push({ to, text }); return realSend.call(svc, to, text, ...rest); };
  control.pause(m1);
  svc.capQueue.record(m1, `${P}-dev`, null, "queued", {});
  const m2 = await recycle(m1);
  check("(E notice) precondition: the entry moved to the successor", svc.capQueue.listByManager(m2).length === 1);
  svc.capQueue.now = () => Date.now() + 31 * 60_000;
  control.now = svc.capQueue.now;
  svc.capQueue.listByManager(m2); // a read reaps it
  const told = texts.find((x) => x.to === m2 && x.text.startsWith("[loom:cap-queue-ttl-reaped]"));
  check("(E notice) the successor is told it expired while paused", /expired while orchestration was paused/.test(told?.text ?? ""), told);
  svc.capQueue.now = Date.now;
  control.now = Date.now;
  delete svc.enqueueDurableMessage;
  clearPauses();
}
{
  // A registration that fails must leave the manager paused, with no unregistered successor.
  const { P, m1 } = world();
  control.pause(m1);
  control.recycleLinked = () => { throw new Error("registration blew up"); };
  let threw = false;
  try { await recycle(m1); } catch { threw = true; } finally { delete control.recycleLinked; }
  check("(F) the recycle fails", threw);
  check("(F) no successor row exists and the manager stays paused", !db.getSuccessor(m1) && control.isPaused(m1) && /paused/.test(await spawnRefusal(P, m1)));
  clearPauses();
}
{
  // The same outside a transaction (a plain insert): the registration comes before the row, not after it.
  const { m1 } = world();
  control.pause(m1);
  const row = { ...db.getSession(m1), id: randomUUID(), recycledFrom: m1, gen: 1 };
  control.recycleLinked = () => { throw new Error("registration blew up"); };
  let threw = false;
  try { db.insertSession(row); } catch { threw = true; } finally { delete control.recycleLinked; }
  check("(F plain insert) a failed registration writes no successor row", threw && !db.getSession(row.id), { threw, row: !!db.getSession(row.id) });
  clearPauses();
}

cleanupPathSync(repo);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);

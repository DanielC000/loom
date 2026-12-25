import "./_guard.mjs";
// Card aae153f4 — a kill-all stops the workers the pty host knows before it reads the database, says what it could
// not do, repairs a failed bar on the next press, and the pause route refuses an id that is no session.
// Real Db + SessionService + gateway route; fake claude, codex and shell ptys. CLAUDE-FREE, NETWORK-FREE.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, mkdtempManaged, cleanupPathSync, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("killinc-");
requireHermeticEnv();
process.env.CODEX_HOME = path.join(process.env.LOOM_HOME, "codex-home");
// Engine transcripts (what a resume requires) live under the home dir.
const sandboxHome = path.join(process.env.LOOM_HOME, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { resolveConfig } = await import("@loom/shared");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 600)}` : ""}`); if (!cond) failures++; };

const fakePty = () => {
  let exit = null;
  return {
    pid: 4242, write() {}, resize() {},
    onData() { return { dispose() {} }; },
    onExit(cb) { exit = cb; return { dispose() {} }; },
    kill() { const cb = exit; exit = null; cb?.({ exitCode: 0 }); },
  };
};
class Host extends createSeamHost(PtyHost) {
  createCodexPty() { return fakePty(); }
  createShellPty() { return fakePty(); }
}

const dir = process.env.LOOM_HOME;
const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "p", name: "P", repoPath: dir, vaultPath: dir, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "A", startupPrompt: "A", position: 0, profileId: null });
let quietExit = false;
const host = new Host({
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {},
  onExit(id) { if (!quietExit && db.getSession(id)) db.setProcessState(id, "exited"); },
});
const control = new OrchestrationControl();
const swept = [];
const svc = new SessionService(db, host, control, {
  gateCancelVerifyMs: 500, stopGateCancelPollMs: 10,
  reapWorktreeProcesses: async (wt) => { swept.push(wt); return { killedPids: [] }; },
});
const stub = {};
const app = await buildServer({
  db, pty: host, sessions: svc, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub,
  userAuditMcp: stub, setupMcp: stub, runMcp: stub, control, usageStatus: stub, requestShutdown: () => {},
});

const cfg = resolveConfig({});
const row = (id, role, extra = {}) => db.insertSession({ id, projectId: "p", agentId: "a", engineSessionId: `eng-${id}`, title: null, cwd: dir, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role, parentSessionId: role === "worker" ? "mgr" : null, gen: 0, ...extra });
const spawn = (id, role, harness) => host.spawn({ sessionId: id, cwd: dir, permission: cfg.permission, geometry: cfg.pty, sessionEnv: {}, ...(role ? { role } : {}), ...(harness ? { harness } : {}) });
const start = (id, role, harness, extra) => { row(id, role, extra); spawn(id, role, harness); return id; };
const shell = (id) => { host.spawnShell({ id, cwd: dir, command: "sh", args: [], geometry: cfg.pty, label: id }); return id; };
const call = async (method, url, payload) => {
  const r = await app.inject({ method, url, ...(method === "POST" ? { payload: payload ?? {} } : {}) });
  return { status: r.statusCode, body: JSON.parse(r.body) };
};
const kill = () => call("POST", "/api/orchestration/kill");
const barred = (id) => db.isWorkerRetirementActive(id);
const failing = async (target, name, fn, run) => {
  const real = target[name];
  target[name] = function (...args) { return fn.call(this, () => real.apply(this, args), ...args); };
  try { return await run(); } finally { delete target[name]; }
};
const locked = () => { throw new Error("database is locked"); };
const listFails = (run) => failing(db, "listAllSessions", locked, run);
const barFails = (victim, run) => failing(db, "cancelWakesForSession", (real, id) => (id === victim ? locked() : real()), run);

let n = 0;
const reset = () => {
  for (const s of db.listAllSessions()) if (host.isAlive(s.id)) host.stop(s.id, "hard");
  db.db.prepare("DELETE FROM orchestration_events").run();
  db.db.prepare("DELETE FROM wakes").run();
  db.db.prepare("DELETE FROM sessions").run();
  control.resume("global");
  return ++n;
};

// ---- who is stopped and who is left, claude and codex, with and without a readable session list
for (const unread of [false, true]) {
  const t = `${unread ? "list unread" : "list readable"}`;
  const k = reset();
  const survivors = [
    // Codex is refused for manager, lead and companion, so its survivors are the roles it can have.
    start(`mgr-${k}`, "manager"), start(`runx-${k}`, "run", "codex"), start(`lead-${k}`, "platform"),
    start(`comp-${k}`, "assistant"), start(`plain-${k}`, null), start(`plainx-${k}`, null, "codex"), shell(`shell-${k}`),
  ];
  const workers = [start(`wc-${k}`, "worker"), start(`wx-${k}`, "worker", "codex")];
  check(`(${t}) precondition: all are running`, [...survivors, ...workers].every((id) => host.isAlive(id)));
  const r = unread ? await listFails(kill) : await kill();
  check(`(${t}) both workers, claude and codex, are stopped`, workers.every((id) => !host.isAlive(id)), workers.filter((id) => host.isAlive(id)));
  check(`(${t}) both are barred`, workers.every(barred));
  check(`(${t}) every other process survives`, survivors.every((id) => host.isAlive(id)), survivors.filter((id) => !host.isAlive(id)));
  check(`(${t}) the count is the stops sent`, r.body.stopped === 2, r.body);
  if (unread) {
    check("(list unread) the answer says so and names the step", r.status === 200 && r.body.listUnread === true && r.body.incomplete?.length === 1 && /reading the session list/.test(r.body.incomplete[0]), r.body);
  } else {
    check("(list readable) a complete kill answers with the count alone", r.status === 200 && Object.keys(r.body).join() === "stopped", r.body);
  }
}

// ---- no database call before the first stop, and every host worker is stopped before the first bar
{
  const k = reset();
  for (const id of [`w1-${k}`, `w2-${k}`, `w3-${k}`]) start(id, "worker");
  const log = [];
  const restore = [];
  for (const [target, names] of [[db, Object.getOwnPropertyNames(Db.prototype).filter((m) => m !== "constructor")], [db.db, ["prepare", "exec", "transaction", "pragma"]]]) {
    for (const name of names) {
      const real = target[name];
      if (typeof real !== "function") continue;
      target[name] = function (...args) { log.push(`db:${name}`); return real.apply(this, args); };
      restore.push(() => { delete target[name]; });
    }
  }
  const stop = host.stop;
  host.stop = function (...args) { log.push("stop"); return stop.apply(this, args); };
  try { await svc.killAllWorkers(); } finally { delete host.stop; restore.forEach((r) => r()); }
  const firstStop = log.indexOf("stop");
  const before = log.slice(0, firstStop);
  check("(order control) the spy sees database calls", log.some((l) => l.startsWith("db:")));
  check("(order) no database call comes before the first stop", firstStop >= 0 && before.length === 0, before);
  // A stop's own exit handler writes the row in this fake, so only the bar's calls are looked for.
  const firstBar = log.indexOf("db:cancelWakesForSession");
  check("(order) all three stops are sent before the first bar", firstBar > 0 && log.slice(0, firstBar).filter((l) => l === "stop").length === 3, log.slice(0, firstBar + 1));
}

// ---- a bar that failed is placed by the next press, though the worker is no longer live
for (const unreadSecond of [false, true]) {
  const t = unreadSecond ? "second press, list unread" : "second press";
  const k = reset();
  const bad = start(`bad-${k}`, "worker");
  const good = start(`good-${k}`, "worker");
  const first = await barFails(bad, kill);
  check(`(${t}) the first answer names the worker`, first.body.incomplete?.length === 1 && first.body.incomplete[0].includes(bad) && first.body.listUnread === undefined, first.body);
  check(`(${t}) it is stopped but not barred, the other is both`, !host.isAlive(bad) && !barred(bad) && !host.isAlive(good) && barred(good));
  check(`(${t}) precondition: it is no longer live`, db.getSession(bad).processState === "exited");
  const second = unreadSecond ? await listFails(kill) : await kill();
  check(`(${t}) the second press bars it`, barred(bad), second.body);
  check(`(${t}) and does not name it again`, !(second.body.incomplete ?? []).some((l) => l.includes(bad)) && second.body.stopped === 0, second.body);
}

// ---- the other ways a step can fail
{
  const k = reset();
  const unlisted = start(`ghost-${k}`, "worker");
  row(`rowonly-${k}`, "worker");
  const r = await failing(host, "liveWorkerIds", () => [], kill);
  check("(extra) a live row the host does not list is stopped and barred too, counted if it had a process", barred(`rowonly-${k}`) && barred(unlisted) && !host.isAlive(unlisted) && r.body.stopped === 1, r.body);
}
{
  const k = reset();
  const w = start(`w-${k}`, "worker");
  const r = await failing(host, "liveWorkerIds", () => { throw new Error("host blew up"); }, kill);
  check("(host) a host list that throws is named, and the session list still stops the worker", !host.isAlive(w) && barred(w) && r.body.incomplete?.some((l) => /listing the worker processes/.test(l)), r.body);
}
{
  const k = reset();
  const stuck = start(`stuck-${k}`, "worker");
  start(`fine-${k}`, "worker");
  const r = await failing(host, "stop", (real, id) => (id === stuck ? locked() : real()), kill);
  check("(count) a stop that throws is not counted, is named, and the worker is still barred", r.body.stopped === 1 && r.body.incomplete?.length === 1 && r.body.incomplete[0].includes(stuck) && barred(stuck), r.body);
}

// ---- a worker whose row cannot be read: its self-check gate is cancelled by id, its worktree is not swept
for (const unread of [false, true]) {
  const k = reset();
  const w = start(`w-${k}`, "worker", undefined, { worktreePath: path.join(dir, `wt-${k}`) });
  let aborted = false;
  const run = svc.gateSemaphore.runExclusive(5, { gateType: "worker", projectId: "p", sessionId: w, taskId: null, branch: "loom/x", opId: `op-${k}` },
    (_at, signal) => new Promise((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(); }))).catch(() => {});
  check(`(gate ${unread ? "unread row" : "control"}) precondition: the gate is running`, svc.gateSemaphore.snapshot().entries.some((e) => e.sessionId === w && e.phase === "running"));
  swept.length = 0;
  const r = unread
    ? await listFails(() => failing(db, "getSession", (real, id) => (id === w ? locked() : real()), kill))
    : await kill();
  // The kill aborts before it returns; awaiting a gate that was never cancelled would hang instead of failing.
  if (aborted) await run;
  if (unread) {
    check("(gate unread row) the gate is cancelled", aborted);
    check("(gate unread row) no worktree is swept and the answer says so", swept.length === 0 && r.body.incomplete?.some((l) => l.includes(`sweep of the worktree of ${w}`)), { swept, body: r.body });
  } else {
    check("(gate control) a readable row has its gate cancelled and its worktree swept", aborted && swept.length === 1, { aborted, swept });
  }
}

// ---- the pause route: only an id that is no session is refused
{
  const k = reset();
  const pause = (scope) => call("POST", "/api/orchestration/pause", scope === undefined ? {} : { scope });
  const typo = await pause("no-such-session");
  check("(pause) an unknown id is refused and pauses nothing", typo.status === 404 && control.pausedScopes().length === 0, typo);
  check("(pause) an omitted scope pauses globally", (await pause()).status === 200 && control.isGloballyPaused());
  control.resume("global");
  check("(pause) the scope 'global' is accepted", (await pause("global")).status === 200 && control.isGloballyPaused());
  check("(pause) and again while the global pause stands", (await pause("global")).status === 200);
  check("(pause) an unknown id is refused while the global pause stands", (await pause("no-such-session")).status === 404);
  control.resume("global");
  row(`m-${k}`, "manager", { processState: "exited" });
  check("(pause) a real session id is accepted", (await pause(`m-${k}`)).status === 200);
  db.db.prepare("DELETE FROM sessions WHERE id = ?").run(`m-${k}`);
  check("(pause) an id a pause already covers is accepted without a row", (await pause(`m-${k}`)).status === 200);
  control.resume(`m-${k}`);
  const r = await failing(db, "getSession", locked, () => pause("lookup-fails"));
  check("(pause) a lookup that fails never blocks a pause", r.status === 200 && control.pausedScopes().includes("lookup-fails"), r);
  control.resume("lookup-fails");
}

// ---- the count is the live processes a stop was sent to, never a row
{
  reset();
  const r = await listFails(kill);
  check("(count) an unread list with no worker process answers zero and unread", r.body.stopped === 0 && r.body.listUnread === true, r.body);
}
{
  const k = reset();
  const w = start(`w-${k}`, "worker");
  const r = await listFails(() => failing(host, "stop", locked, kill));
  check("(count) an unread list and a stop that fails answers zero, the worker still running", r.body.stopped === 0 && r.body.listUnread === true && host.isAlive(w) && r.body.incomplete?.some((l) => l.includes(`stop of live worker ${w}`)), r.body);
}
{
  const k = reset();
  row(`dead-${k}`, "worker");
  const r = await kill();
  check("(count) a row marked live with no process behind it is barred but not counted", r.body.stopped === 0 && barred(`dead-${k}`), r.body);
}

const retirements = (id) => db.listEventsForWorker(id).filter((e) => e.kind === "worker_retired").length;
const event = (id, kind) => db.appendEvent({ id: `ev-${++n}`, ts: new Date().toISOString(), managerSessionId: "mgr", workerSessionId: id, taskId: null, kind, detail: {} });

// ---- what an earlier kill owes is placed by the next one, and forgotten once placed
{
  const k = reset();
  const w = start(`w-${k}`, "worker");
  await barFails(w, kill);
  await kill();
  check("(owed) precondition: the second press placed the bar", barred(w) && retirements(w) === 1);
  event(w, "worker_retirement_lifted"); // as an explicit resume does
  await kill();
  check("(owed) a placed bar is forgotten: a later kill does not bar a resumed and finished worker again", !barred(w) && retirements(w) === 1, retirements(w));
}
// A merge_done or a successor row says nothing about whether it runs again: what is owed is always placed.
const hasWake = (id) => db.listWakeSessionIds().includes(id);
for (const [tag, mark] of [
  ["an old merge_done", (w) => event(w, "merge_done")],
  ["a successor row", (w) => row(`succ-${w}`, "worker", { recycledFrom: w, processState: "exited" })],
]) {
  const k = reset();
  const w = start(`w-${k}`, "worker");
  mark(w);
  db.insertWake({ id: `wake-${k}`, sessionId: w, wakeAt: new Date(Date.now() + 3_600_000).toISOString(), note: "later", createdAt: now, route: null });
  const first = await barFails(w, kill);
  check(`(owed, ${tag}) precondition: stopped, the bar failed, the wake is still there`, !host.isAlive(w) && !barred(w) && hasWake(w) && first.body.incomplete?.length > 0 && first.body.incomplete.every((l) => l.includes(w)), first.body);
  const second = await kill();
  check(`(owed, ${tag}) the second press bars it and deletes the wake`, barred(w) && !hasWake(w) && !second.body.incomplete, { barred: barred(w), wake: hasWake(w), body: second.body });
}

// Owed, merged, and nothing that would resume it: only the owed list reaches it.
{
  const k = reset();
  const w = start(`w-${k}`, "worker");
  event(w, "merge_done");
  await barFails(w, kill);
  await kill();
  check("(owed, merged, no wake) the next press still bars it", barred(w));
}

// ---- the shape a boot reconcile leaves: merge_done written, never retired
for (const wake of [true, false]) {
  const k = reset();
  const w = `rec-${k}`;
  row(w, "worker", { processState: "exited" });
  event(w, "merge_done");
  if (wake) db.insertWake({ id: `wake-${k}`, sessionId: w, wakeAt: new Date(Date.now() + 3_600_000).toISOString(), note: "later", createdAt: now, route: null });
  await kill();
  if (wake) check("(reconciled, wake) it is barred and the wake is gone", barred(w) && !hasWake(w), { barred: barred(w), wake: hasWake(w) });
  else check("(reconciled, no wake) it is left alone", retirements(w) === 0, retirements(w));
}

// ---- a merged worker: left alone as the landing left it, barred once the owner has resumed it
{
  reset();
  const repo = mkdtempManaged("loom-killinc-repo-");
  fs.writeFileSync(path.join(repo, "README.md"), "# kill-all\n");
  execSync("git init -q && git config user.email k@loom && git config user.name k", { cwd: repo });
  commitAll(repo, "init", "-c user.email=k@loom -c user.name=k");
  db.insertProject({ id: "pm", name: "PM", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "am", projectId: "pm", name: "Dev", startupPrompt: "DEV", position: 0, profileId: null });
  db.insertTask({ id: "tm", projectId: "pm", title: "feat(daemon): x", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const { worktreePath, branch } = await createWorktree(repo, "pm", "tm");
  fs.writeFileSync(path.join(worktreePath, "feature.txt"), "work\n");
  commitAll(worktreePath, "feature.txt", "-c user.email=k@loom -c user.name=k");
  const inPm = { projectId: "pm", agentId: "am" };
  row("mgrm", "manager", inPm);
  row("merged-w", "worker", { ...inPm, parentSessionId: "mgrm", processState: "exited", taskId: "tm", worktreePath, branch, cwd: worktreePath });
  const landed = await svc.confirmWorkerMergeUntilSettled("mgrm", "merged-w");
  const merged = () => db.listEventsForWorker("merged-w").some((e) => e.kind === "merge_done");
  check("(merged) precondition: the real landing path merged it and retired it", landed.ok === true && landed.value?.merged === true && merged() && barred("merged-w") && retirements("merged-w") === 1, landed);
  svc.expectBootResume(["merged-w"]); // puts it in the set the kill selects from
  await kill();
  check("(merged) an ordinary merged worker gets no second bar", retirements("merged-w") === 1, retirements("merged-w"));

  // The owner resumes it (the REST route's own call), it sets a wake and its process ends.
  fs.mkdirSync(worktreePath, { recursive: true }); // as when the worktree is still on disk
  const transcripts = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(worktreePath)));
  fs.mkdirSync(transcripts, { recursive: true });
  fs.writeFileSync(path.join(transcripts, "eng-merged-w.jsonl"), "");
  await svc.resume("merged-w", { allowSuperseded: true, by: "owner", origin: "rest", caller: { kind: "human" } });
  check("(merged) precondition: the owner's resume lifted the bar and it runs", host.isAlive("merged-w") && !barred("merged-w"));
  db.insertWake({ id: "wake-merged", sessionId: "merged-w", wakeAt: new Date(Date.now() + 3_600_000).toISOString(), note: "later", createdAt: now, route: null });
  host.stop("merged-w", "hard");
  check("(merged) precondition: it ended with its wake pending", !host.isAlive("merged-w") && hasWake("merged-w") && !barred("merged-w"));
  control.resume("global");
  await kill();
  check("(merged) the kill bars it and deletes the wake", barred("merged-w") && !hasWake("merged-w"), { barred: barred("merged-w"), wake: hasWake("merged-w") });
  control.resume("global");
  try { await svc.resumeForWake("merged-w"); } catch { /* the refusal is the point */ }
  check("(merged) nothing brings it back after Resume", !host.isAlive("merged-w"));
  cleanupPathSync(repo);
}

// ---- a fault in the gate handling is named and costs nothing else
{
  const k = reset();
  const w = start(`w-${k}`, "worker");
  const r = await failing(svc, "cancelWorkerGateThenSweep", () => Promise.reject(new Error("cancel blew up")), kill);
  check("(gate fault) a cancel that rejects does not fail the kill and is named", r.status === 200 && barred(w) && r.body.incomplete?.some((l) => l.includes(`gate cancel of ${w}`)), r);
}
{
  const k = reset();
  row(`x-${k}`, "worker", { processState: "exited" });
  const r = await failing(db, "listWakeSessionIds", () => [`x-${k}`], () => failing(svc.gateSemaphore, "snapshot", locked, kill));
  check("(gate fault) a gate lookup that throws does not fail the kill and is named", r.status === 200 && barred(`x-${k}`) && r.body.incomplete?.some((l) => l.includes(`gate lookup of x-${k}`)), r);
}
{
  const k = reset();
  const w = start(`w-${k}`, "worker");
  const r = await listFails(() => failing(db, "getSession", (real, id) => (id === w ? locked() : real()), kill));
  check("(gate fault) a row that cannot be read is named", r.body.incomplete?.some((l) => l.includes(`reading the row of worker ${w}`)), r.body);
}

// ---- nothing sits between the stops and the bars
{
  const k = reset();
  const three = [start(`w1-${k}`, "worker"), start(`w2-${k}`, "worker"), start(`w3-${k}`, "worker")];
  const log = [];
  let barredInGap;
  quietExit = true; // the fake's exit is synchronous; a real one fires on a later turn
  const prepare = db.db.prepare.bind(db.db);
  db.db.prepare = (sql) => { log.push("db"); return prepare(sql); };
  const stop = host.stop;
  host.stop = function (...args) {
    if (barredInGap === undefined) { barredInGap = null; queueMicrotask(() => { barredInGap = three.every(barred); }); }
    log.push("stop"); return stop.apply(this, args);
  };
  const bar = svc.retireWorkerSession;
  svc.retireWorkerSession = function (...args) { log.push("bar"); return bar.apply(this, args); };
  try { await svc.killAllWorkers(); } finally { delete host.stop; delete svc.retireWorkerSession; delete db.db.prepare; quietExit = false; }
  const gap = log.slice(log.lastIndexOf("stop") + 1, log.indexOf("bar"));
  check("(gap) no database call between the last stop and the first bar", log.indexOf("bar") > log.lastIndexOf("stop") && gap.length === 0, gap);
  check("(gap) nothing that waits its turn runs before every worker is barred", barredInGap === true, barredInGap);
}

// ---- a pause with no scope given as null is the global brake, as before
{
  reset();
  const r = await call("POST", "/api/orchestration/pause", { scope: null });
  check("(pause) scope null pauses globally", r.status === 200 && control.isGloballyPaused(), r);
  control.resume("global");
  const empty = await call("POST", "/api/orchestration/pause", { scope: "" });
  check("(pause) an empty string is refused and pauses nothing", empty.status === 404 && control.pausedScopes().length === 0, empty);
}

reset();
await app.close();
db.close();
finishAndExit(failures);

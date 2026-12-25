// Review fixes on the stored pause (card b4256302): held workers stay down after a lift, overlapping pauses merge, a
// failed read is never overwritten, and the surfaces that name a hold. Fake pty, no daemon.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";
import Fastify from "fastify";
import ts from "typescript";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  makeWorld, check, exitCode, refusal, arrives, OrchestrationControl, randomUUID, waitUntil,
} from "./_pause-restart-fixture.mjs";
import { finishAndExit } from "./_tmp-fixture.mjs";

const { CrashRecoveryWatcher, isCrashRecoveryEligible, listCrashRecoveryEligibleSessionIds } = await import("../dist/orchestration/crash-recovery-watcher.js");
const { WakeService } = await import("../dist/orchestration/wake.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { SCRATCH_ROOT_DIR, LOGS_DIR } = await import("../dist/paths.js");
const { registerWebhookIngress } = await import("../dist/webhooks/ingress.js");
const { createWebhookEndpoint } = await import("../dist/webhooks/store.js");

const nowIso = () => new Date().toISOString();
const KEY = "orchestration-pause-v1";
const sql = (w, text) => w.db.db.exec(text);
const event = (w, worker, kind, detail = {}) => w.db.appendEvent({
  id: randomUUID(), ts: nowIso(), managerSessionId: worker.parentSessionId, workerSessionId: worker.id, taskId: worker.taskId ?? null, kind, detail,
});
/** A global pause, one crash boot that holds the fleet, then the lift. */
const heldThenLifted = (w) => { w.control.pause("global"); w.restart({ path: "crash" }); w.control.resume("global"); };
const memStore = (initial) => {
  const s = {
    value: initial, writes: 0, failReads: 0,
    read: () => { if (s.failReads > 0) { s.failReads--; throw new Error("database is locked"); } return s.value; },
    write: (v) => { s.writes++; s.value = v; },
    keepUnreadable: () => {},
  };
  return s;
};
const watcher = (w) => new CrashRecoveryWatcher({ db: w.db, control: w.control, pty: w.host, intervalMs: 1000, resume: (id) => { w.svc.resume(id); return true; } });

// ── crash watchdog: a held worker stays down after the lift ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "held");
  const died = await w.worker("a", "not held");
  await w.stopProcess(died.id);
  event(w, died, "session_died");
  event(w, live, "session_died");
  event(w, live, "session_resume_attempt");
  heldThenLifted(w);
  watcher(w).tick(new Date());
  check("watchdog: it works, an exited worker that is not held is resumed", w.host.isAlive(died.id));
  check("watchdog: a held worker is not resumed after the lift", !w.host.isAlive(live.id) && w.db.isWorkerPauseHeld(live.id));
  check("watchdog: a held worker is not called eligible", !isCrashRecoveryEligible(w.db, w.control, w.db.getSession(live.id)));
  w.svc.resume(live.id);
  check("watchdog: eligible again once resumed explicitly", isCrashRecoveryEligible(w.db, w.control, w.db.getSession(live.id)));
  w.db.close();
}

// ── a due wake: stored while held, fires once after an explicit resume ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "held");
  const wakeId = randomUUID();
  w.db.insertWake({ id: wakeId, sessionId: live.id, wakeAt: new Date(Date.now() - 1000).toISOString(), note: "WAKE-NOTE", createdAt: nowIso() });
  heldThenLifted(w);
  const wakes = new WakeService({ db: w.db, pty: w.host, resume: (id) => w.svc.resumeForWake(id), enqueueDurable: (id, text, ctx) => w.svc.enqueueSystemNudge(id, text, ctx), isUsageLimited: () => false });
  await wakes.tick();
  await wakes.tick();
  check("wake: a held worker is not woken after the lift", !w.host.isAlive(live.id));
  check("wake: it stays stored, and nothing is logged as dropped", !!w.db.getWake(wakeId) && w.db.listEvents(live.id).every((e) => e.kind !== "wake_dropped"), w.db.listEvents(live.id));
  await w.svc.resumeWorkerForManager("mgr-a", live.id, { source: "resume_tool" });
  await wakes.tick();
  await wakes.tick();
  const got = w.queued(live.id);
  check("wake: after an explicit resume it fires once", got.split("WAKE-NOTE").length === 2 && !w.db.getWake(wakeId), got);
  w.db.close();
}

// ── webhook, event trigger and poll wake targets ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "held");
  heldThenLifted(w);
  const why = await refusal(() => w.svc.resolveWakeDeliveryTarget(live.id));
  check("wake target: a held worker is refused after the lift", /held since a pause/.test(why) && !w.host.isAlive(live.id), why);
  w.db.close();
}

// ── adoption moves a held worker, and says so ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "held");
  heldThenLifted(w);
  await w.stopProcess("mgr-a");
  w.db.insertAgent({ id: "am-a2", projectId: "p-a", name: "Mgr2", startupPrompt: "MGR", position: 2, profileId: null });
  w.db.insertSession({ ...w.db.getSession("mgr-a"), id: "mgr-n", agentId: "am-a2", processState: "live", engineSessionId: null });
  let result;
  const why = await refusal(() => { result = w.svc.adoptOrphanedWorkers("mgr-a", "mgr-n"); });
  check("adopt: a held worker of a dead manager is adopted", why === "" && result?.workerIds.join() === live.id && w.db.getSession(live.id).parentSessionId === "mgr-n", why);
  const audit = w.db.listEvents("mgr-n").find((e) => e.kind === "orphaned_workers_adopted");
  check("adopt: the audit event names it as held", audit?.detail?.heldWorkerIds?.join() === live.id, audit?.detail);
  await arrives("adopt: the notice", () => w.queued("mgr-n").includes("[loom:adopted-workers]"));
  check("adopt: the notice names it as held, not as live", w.queued("mgr-n").includes(`Held since a pause, with no process: ${live.id}`) && !/live worker/.test(w.queued("mgr-n")), w.queued("mgr-n"));
  w.db.close();
}

// ── the hold ends with a recycle or a done card ──
{
  const w = await makeWorld();
  const recycled = await w.worker("a", "recycled");
  const done = await w.worker("a", "done card");
  heldThenLifted(w);
  check("hold: both are listed as held", w.db.listPauseHeldWorkers().length === 2);
  w.db.insertSession({ ...w.db.getSession(recycled.id), id: "successor", recycledFrom: recycled.id, engineSessionId: null });
  check("hold: a recycled worker is no longer held", !w.db.isWorkerPauseHeld(recycled.id) && w.db.listPauseHeldWorkers().every((s) => s.id !== recycled.id));
  const move = (columnKey) => sql(w, `UPDATE tasks SET column_key = '${columnKey}' WHERE id = '${done.taskId}'`);
  move("done");
  check("hold: a worker whose card is done is no longer held", !w.db.isWorkerPauseHeld(done.id) && w.db.listPauseHeldWorkers().length === 0);
  move("in_progress");
  check("hold: reopening the card restores it", w.db.isWorkerPauseHeld(done.id));
  w.db.close();
}

// ── a done card takes a held worker off the list, and no automatic path starts it ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "held, then done");
  const wakeId = randomUUID();
  w.db.insertWake({ id: wakeId, sessionId: live.id, wakeAt: new Date(Date.now() - 1000).toISOString(), note: "DONE-CARD-WAKE", createdAt: nowIso() });
  event(w, live, "session_died");
  heldThenLifted(w);
  sql(w, `UPDATE tasks SET column_key = 'done' WHERE id = '${live.taskId}'`);
  check("done card: no longer listed or shown as held", w.db.listPauseHeldWorkers().length === 0 && w.svc.pauseHoldReason(live.id) === undefined);

  watcher(w).tick(new Date());
  check("done card: the watchdog leaves it down", !w.host.isAlive(live.id) && !isCrashRecoveryEligible(w.db, w.control, w.db.getSession(live.id)));
  const wakes = new WakeService({ db: w.db, pty: w.host, resume: (id) => w.svc.resumeForWake(id), enqueueDurable: (id, text, ctx) => w.svc.enqueueSystemNudge(id, text, ctx), isUsageLimited: () => false });
  await wakes.tick();
  check("done card: the due wake leaves it down and stays stored", !w.host.isAlive(live.id) && !!w.db.getWake(wakeId));
  const endpoint = createWebhookEndpoint(w.db, { name: "to the held worker", sourceType: "generic", secret: "s", mode: "wake", targetSessionId: live.id, agentId: null });
  const app = Fastify();
  const refused = [];
  registerWebhookIngress(app, {
    db: w.db, pty: w.host, sessions: w.svc,
    resolveWakeTarget: (id) => { try { return w.svc.resolveWakeDeliveryTarget(id); } catch (e) { refused.push(e.message); throw e; } },
  });
  const body = '{"i":1}';
  const ts = Math.floor(Date.now() / 1000);
  const signature = "sha256=" + createHmac("sha256", "s").update(`v1.d1.${ts}.${body}`).digest("hex");
  const delivered = await app.inject({ method: "POST", url: `/hooks/${endpoint.path}`, payload: body, headers: { "content-type": "application/json", "x-loom-signature": signature, "x-loom-timestamp": String(ts), "x-loom-delivery-id": "d1" } });
  await arrives("done card: the webhook delivery's refusal", () => refused.length > 0);
  check("done card: a webhook delivery leaves it down", delivered.statusCode === 200 && /held since a pause/.test(refused.join()) && !w.host.isAlive(live.id), [delivered.statusCode, refused]);
  await app.close();

  w.svc.resume(live.id, { by: "owner" }); // as the REST route: a finished card stops only what nobody asked for by hand
  await wakes.tick();
  await wakes.tick();
  check("done card: an explicit resume works, and its wake then fires once", w.host.isAlive(live.id) && w.queued(live.id).split("DONE-CARD-WAKE").length === 2 && !w.db.getWake(wakeId), w.queued(live.id));
  check("done card: the resume ended the block", !w.db.isWorkerPauseStartBlocked(live.id));
  w.db.close();
}

// ── a taskless held worker: both cleanup passes leave it alone ──
{
  const w = await makeWorld();
  const spawned = await w.worker("a", "taskless"); // with a transcript, so the transcript-gone arm leaves it
  sql(w, `UPDATE sessions SET task_id = NULL WHERE id = '${spawned.id}'`);
  w.control.pause("global");
  w.restart({ path: "intent" });
  w.control.resume("global");
  const held = w.db.getSession(spawned.id);
  check("cleanup: the taskless worker is held", !held.taskId && w.db.isWorkerPauseHeld(held.id), held);
  const old = new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString();
  sql(w, `UPDATE sessions SET last_activity = '${old}', created_at = '${old}' WHERE id = '${held.id}'`);
  const scratch = path.join(SCRATCH_ROOT_DIR, held.id);
  fs.mkdirSync(scratch, { recursive: true });
  fs.writeFileSync(path.join(scratch, "spill.json"), "{}");
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const log = path.join(LOGS_DIR, `${held.id}.log`);
  fs.writeFileSync(log, "x");
  fs.utimesSync(log, new Date(old), new Date(old));
  fs.utimesSync(path.join(scratch, "spill.json"), new Date(old), new Date(old));
  fs.utimesSync(scratch, new Date(old), new Date(old));
  w.svc.worktreeGcArmed = true;
  await w.svc.sweepSessionFilesOnce();
  check("cleanup: the session-files sweep keeps its log and scratch", fs.existsSync(log) && fs.existsSync(scratch), { log: fs.existsSync(log), scratch: fs.existsSync(scratch) });
  await w.svc.sweepOrphanedWorktreesOnce();
  check("cleanup: the worktree sweep keeps its worktree", fs.existsSync(held.worktreePath), held.worktreePath);
  w.db.close();
}

// ── overlapping pauses merge ──
{
  const c = new OrchestrationControl();
  let t = 1000;
  c.now = () => ++t;
  let linksFail = true;
  c.resolveLineage = () => { if (linksFail) throw new Error("locked"); return ["C", "D"]; };
  c.pause("C");
  linksFail = false;
  c.pause("D");
  check("merge: one pause, listed by the newer generation", c.pausedScopes().join() === "D", c.pausedScopes());
  c.resume("D");
  check("merge: lifting the newer id lifts the older too", c.pausedScopes().length === 0 && !c.isPaused("C") && !c.isPaused("D"), c.pausedScopes());

  linksFail = true;
  c.pause("C");
  const since = c.standingPauses()[0].since;
  c.pause("D");
  linksFail = false;
  c.pause("D");
  check("merge: two partial pauses become one, dated from the first", c.pausedScopes().join() === "D" && c.standingPauses()[0].since === since, c.standingPauses());
  c.resume("C");
  check("merge: lifting either covered id lifts the whole lineage", c.pausedScopes().length === 0 && !c.isPaused("D"), c.pausedScopes());

  const stored = JSON.stringify({ v: 1, pauses: ["C", "D"].map((id) => ({ scope: "lineage", since: "2026-01-02T03:04:05.000Z", ids: [id], chain: [id] })) });
  const loaded = new OrchestrationControl();
  loaded.resolveLineage = () => ["C", "D"];
  loaded.load(memStore(stored));
  check("merge: stored pauses that now overlap load as one", loaded.pausedScopes().join() === "D", loaded.pausedScopes());
  loaded.resume("D");
  check("merge: and lift as one, leaving nothing listed", loaded.pausedScopes().length === 0 && !loaded.isPaused("C"), loaded.pausedScopes());
}

// ── a failed read at boot is never overwritten unread ──
const STORED = JSON.stringify({ v: 1, pauses: [{ scope: "global", since: "2026-01-02T03:04:05.000Z" }, { scope: "lineage", since: "2026-01-02T03:04:05.000Z", ids: ["m1"], chain: ["m1"] }] });
const afterFailedRead = (failReads) => {
  const s = memStore(STORED);
  s.failReads = failReads;
  const c = new OrchestrationControl();
  c.load(s);
  return { s, c };
};
{
  const { s, c } = afterFailedRead(1);
  const warnings = c.resume("global");
  check("reread: the manager pause in the store stands, and the caller is told", c.isPaused("m1") && /m1/.test(warnings.join()), warnings);
  check("reread: the global pause is lifted and the manager pause stays stored", !c.isGloballyPaused() && !s.value.includes('"global"') && s.value.includes("m1"), s.value);
}
{
  const { s, c } = afterFailedRead(1);
  c.pause("m2");
  check("reread: a new pause keeps the stored ones", s.value.includes("m1") && s.value.includes("m2"), s.value);
}
{
  const { s, c } = afterFailedRead(Infinity);
  const warnings = c.resume("global");
  check("still unreadable: lifted in memory", !c.isGloballyPaused() && c.isUnsaved(), warnings);
  check("still unreadable: the stored value is not touched", s.writes === 0 && s.value === STORED, s.value);
  check("still unreadable: the warning says it may come back", /may come back/.test(warnings.join()), warnings);
  s.failReads = 0;
  c.pause("m2");
  check("read later: the lifted global pause is not brought back", !c.isGloballyPaused() && c.isPaused("m1"), c.standingPauses());
}

// ── a write that was rolled back is not counted as saved ──
{
  const w = await makeWorld();
  const why = await refusal(() => w.db.runInTransaction(() => { w.control.pause("mgr-a"); throw new Error("rolled back"); }));
  check("rollback: the pause stands and is reported unsaved", /rolled back/.test(why) && w.control.isPaused("mgr-a") && w.db.getMeta(KEY) === undefined && w.control.isUnsaved());
  w.control.pause("mgr-a");
  check("rollback: pausing again writes it", !!w.db.getMeta(KEY) && !w.control.isUnsaved());
  await refusal(() => w.db.runInTransaction(() => {
    w.db.insertSession({ ...w.db.getSession("mgr-a"), id: "gone", recycledFrom: "mgr-a", processState: "exited", engineSessionId: null });
    throw new Error("rolled back");
  }));
  check("rollback: a successor lost to an outer transaction leaves it unsaved", w.control.isUnsaved());
  w.db.runInTransaction(() => { w.control.pause("global"); });
  check("commit: a write in a transaction that commits is saved", !w.control.isUnsaved());
  w.db.close();
}

// ── a delete whose write fails is reported unsaved ──
{
  const w = await makeWorld();
  w.control.pause("mgr-a");
  sql(w, `CREATE TRIGGER fail_clear BEFORE DELETE ON app_meta WHEN OLD.key = '${KEY}' BEGIN SELECT RAISE(ABORT, 'clear'); END`);
  w.db.deleteSession("mgr-a");
  check("delete: dropped in memory, and reported unsaved", w.control.pausedScopes().length === 0 && w.control.isUnsaved());
  w.db.close();
}

// ── the resume text for a worker that never completed a turn ──
{
  const w = await makeWorld();
  const fresh = await w.worker("a", "no turn");
  const turned = await w.worker("a", "one turn");
  w.db.putFirstPrompt(fresh.id, "never-taken", new Date().toISOString()); // a transcript, but a first prompt never typed
  heldThenLifted(w);
  for (const s of [fresh, turned]) {
    await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool" });
    await arrives("resume text", () => /your manager resumed you|\[loom:first-prompt-lost\]/.test(w.queued(s.id)));
  }
  check("resume text: a first prompt with no trace says the instructions did not arrive, not that context is intact",
    w.queued(fresh.id).includes("did not reach you") && !w.queued(fresh.id).includes("context is intact"), w.queued(fresh.id));
  check("resume text: a worker with a turn keeps the old text", w.queued(turned.id).includes("your context is intact"), w.queued(turned.id));
  w.db.close();
}

// ── a note names the pause even when the listed id is no longer linked ──
{
  const w = await makeWorld();
  w.control.pause("mgr-a");
  w.db.insertSession({ ...w.db.getSession("mgr-a"), id: "mgr-a2", recycledFrom: "mgr-a", processState: "exited", engineSessionId: null });
  w.db.setOrchestration("mgr-a2", { recycledFrom: null });
  check("description: not empty for a session the pause covers but no longer lists", /your fleet/.test(w.svc.describeStandingPauses("mgr-a2")), w.svc.describeStandingPauses("mgr-a2"));
  w.db.close();
}

// ── dropped cap-queued spawns: re-call after the lift, not now ──
{
  const w = await makeWorld();
  w.control.pause("global");
  w.restart({ path: "intent", capQueued: { "mgr-a": [{ opId: "op-1", kickoffLabel: "build it" }] } });
  await arrives("cap queue: the restart note", () => w.queued("mgr-a").includes("cap-queued"));
  check("cap queue: under a pause the note says to re-call after the lift", w.queued("mgr-a").includes("re-call worker_spawn after the pause is lifted"), w.queued("mgr-a"));
  w.db.close();
}

// ── REST and MCP surfaces name what stands ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "held");
  const other = await w.worker("a", "not held");
  await w.stopProcess(other.id);
  w.control.pause("global");
  w.restart({ path: "crash" });

  const stub = {};
  const app = await buildServer({
    db: w.db, pty: w.host, sessions: w.svc, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub,
    setupMcp: stub, runMcp: stub, control: w.control, usageStatus: stub, requestShutdown: () => {},
  });
  const call = async (method, url, payload) => (await app.inject({ method, url, payload })).json();
  let status = await call("GET", "/api/orchestration/status");
  check("status route: held workers, pauses and unsaved", status.heldWorkers?.join() === live.id && status.pauses?.[0]?.scope === "global" && status.unsaved === false, status);
  sql(w, `CREATE TRIGGER fail_i BEFORE INSERT ON app_meta WHEN NEW.key = '${KEY}' BEGIN SELECT RAISE(ABORT, 'save'); END`);
  sql(w, `CREATE TRIGGER fail_u BEFORE UPDATE ON app_meta WHEN NEW.key = '${KEY}' BEGIN SELECT RAISE(ABORT, 'save'); END`);
  const paused = await call("POST", "/api/orchestration/pause", { scope: "mgr-a" });
  check("pause route: a failed write is a warning", /restart would lift it/.test(paused.warning ?? ""), paused);
  const lifted = await call("POST", "/api/orchestration/resume", { scope: "mgr-a" });
  check("resume route: a failed write is a warning", /come back at the next restart/.test(lifted.warning ?? ""), lifted);
  status = await call("GET", "/api/orchestration/status");
  check("status route: unsaved is true after a failed write", status.unsaved === true, status);
  await app.close();

  const server = new OrchestrationMcpRouter(w.db, w.svc).buildServer("mgr-a", "manager");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "pause-hold-rules", version: "0" });
  await client.connect(clientT);
  const tool = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const rows = await tool("worker_list");
  const row = (id) => rows.find((r) => r.workerSessionId === id);
  check("worker_list: a held worker says so and why", row(live.id)?.heldByPause === true && /pause/.test(row(live.id)?.heldReason ?? ""), row(live.id));
  check("worker_list: a worker that is not held has neither key", !!row(other.id) && !("heldByPause" in row(other.id)) && !("heldReason" in row(other.id)), row(other.id));
  const one = await tool("worker_status", { workerSessionId: live.id });
  check("worker_status: the same two fields", one.heldByPause === true && /pause/.test(one.heldReason ?? ""), one);
  await client.close();
  w.db.close();
}

// ── the boot cleanup's protected list, under a pause ──
{
  const w = await makeWorld();
  const died = await w.worker("a", "died before the restart");
  await w.stopProcess(died.id);
  event(w, died, "session_died");
  w.control.pause("global");
  check("protection: ignoring the pause still lists a crashed worker", listCrashRecoveryEligibleSessionIds(w.db, w.control, { ignorePause: true }).includes(died.id)
    && !listCrashRecoveryEligibleSessionIds(w.db, w.control).includes(died.id));
  w.db.close();
}

// ── index.ts: the boot log, the lift notice and the protected list (syntax tree, not a daemon) ──
{
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts");
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const calls = [];
  const visit = (node) => { if (ts.isCallExpression(node)) calls.push(node); ts.forEachChild(node, visit); };
  visit(source);
  const named = (text) => calls.filter((c) => c.expression.getText(source) === text);
  const within = (node, test) => { for (let n = node.parent; n; n = n.parent) if (test(n)) return true; return false; };
  const service = (() => { let at; const find = (n) => { if (ts.isNewExpression(n) && n.expression.getText(source) === "SessionService") at = n; ts.forEachChild(n, find); }; find(source); return at; })();
  const bootLog = named("console.log").find((c) => c.arguments[0]?.getText(source).includes("ORCHESTRATION PAUSED"));
  check("index: each standing pause is logged at boot, after the service has loaded it",
    !!bootLog && !!service && bootLog.pos > service.end && within(bootLog, (n) => ts.isForOfStatement(n) && n.expression.getText(source) === "control.standingPauses()"));
  const notify = named("sessions.notifyPauseLifted");
  check("index: a lift from before the restart is told at boot, without gating it", notify.length === 1 && within(notify[0], ts.isTryStatement));
  const protect = named("listCrashRecoveryEligibleSessionIds");
  check("index: the boot protected list ignores the pause", protect.length === 1 && /ignorePause:\s*true/.test(protect[0].arguments[2]?.getText(source) ?? ""));
  const words = bootLog?.arguments[0]?.getText(source) ?? "";
  check("index: the boot log says a manager pause needs the secret, and never where it is",
    words.includes("which needs the daemon's own secret") && !/secret\.key|gateway-loopback|x-loom/i.test(words), words);
}

// ── a failed read counts as unsaved until a write has succeeded ──
{
  const { s, c } = afterFailedRead(Infinity);
  check("unsaved: a failed read at boot says so", c.isUnsaved());
  const warnings = c.pause("global");
  check("unsaved: Pause on the standing global pause warns that it is not saved", /could not be saved/.test(warnings.join()) && /may lift it/.test(warnings.join()), warnings);
  check("unsaved: nothing is written over the unread value", s.writes === 0 && s.value === STORED);
}
{
  const { s, c } = afterFailedRead(1);
  c.pause("global");
  check("unsaved: Pause writes once the value can be read", s.writes === 1 && !c.isUnsaved() && c.pausedScopes().includes("m1"), [s.writes, s.value]);
  check("unsaved: the global pause no longer says it could not be read, in memory or in the store",
    c.standingPauses().every((p) => !p.unreadable) && !s.value.includes("unreadable"), [c.standingPauses(), s.value]);
}
{
  const { s, c } = afterFailedRead(1);
  c.planRowsDeleted(["nobody"], () => false)();
  check("unsaved: a late read by a delete that changes nothing stays unsaved", c.isUnsaved() && s.writes === 0, s.writes);
  c.pause("global");
  check("unsaved: and the next Pause writes", s.writes === 1 && !c.isUnsaved(), s.writes);
}
for (const [name, value] of [["no global in the store", JSON.stringify({ v: 1, pauses: [{ scope: "lineage", since: null, ids: ["m1"], chain: ["m1"] }] })], ["nothing stored", undefined]]) {
  const s = memStore(value);
  s.failReads = 1;
  const c = new OrchestrationControl();
  c.load(s);
  c.pause("m2");
  const global = (x) => x.standingPauses().find((p) => p.scope === "global");
  check(`reread, ${name}: the pause made for the failed read keeps its mark`, global(c)?.unreadable === true && global(c)?.since === null, c.standingPauses());
  const after = new OrchestrationControl();
  after.load(memStore(s.value));
  check(`reread, ${name}: and keeps it across a restart`, global(after)?.unreadable === true, [s.value, after.standingPauses()]);
  after.now = () => Date.parse("2026-07-07T00:00:00.000Z");
  after.pause("global");
  check(`reread, ${name}: an explicit global Pause makes it ordinary, dated then`,
    !global(after)?.unreadable && global(after)?.since === "2026-07-07T00:00:00.000Z", after.standingPauses());
}
{
  const s = memStore(undefined);
  s.failReads = 1;
  const c = new OrchestrationControl();
  c.load(s);
  c.resume("global");
  check("reread: a lift ends the pause made for the failed read", !c.isGloballyPaused() && s.value === undefined, [c.standingPauses(), s.value]);
}
{
  // The owner's Pause made while the store still cannot be read is not re-marked by a stored mark read later.
  const s = memStore(JSON.stringify({ v: 1, pauses: [{ scope: "global", since: null, unreadable: true }] }));
  s.failReads = 2;
  const c = new OrchestrationControl();
  c.now = () => Date.parse("2026-07-07T00:00:00.000Z");
  c.load(s);
  c.pause("global");
  c.pause("global");
  check("reread: a stored mark does not undo the owner's explicit Pause", !c.standingPauses()[0]?.unreadable && c.standingPauses()[0]?.since === "2026-07-07T00:00:00.000Z" && !s.value.includes("unreadable"), [c.standingPauses(), s.value]);
}
{
  const s = memStore("not json");
  s.failReads = 1;
  const c = new OrchestrationControl();
  c.load(s);
  c.pause("global");
  check("reread, a damaged value: the global pause still says it could not be read", c.standingPauses()[0]?.unreadable === true, c.standingPauses());
}

// ── notes are worded from what stands when they are returned ──
{
  const { c } = afterFailedRead(1);
  const warnings = c.resume("m1");
  check("note: none for a pause the same call lifts", !c.pausedScopes().includes("m1") && !/still stands/.test(warnings.join()), warnings);
}
{
  const { c } = afterFailedRead(1);
  c.pause("global", { deferSave: true });
  c.flush();
  const warnings = c.resume("m1");
  check("note: none after a kill-all for the pause then lifted", !/still stands/.test(warnings.join()), warnings);
}
{
  const { c } = afterFailedRead(1);
  c.pause("global", { deferSave: true });
  c.flush();
  const warnings = c.pause("m2");
  check("note: after a kill-all the next call is told of a pause that stands", /the pause on m1 still stands/.test(warnings.join()) && !/m2/.test(warnings.join()), warnings);
  check("note: and is told once", !/still stands/.test(c.pause("m2").join()));
}
{
  const { c } = afterFailedRead(Infinity);
  const warnings = c.resume("global");
  check("still unreadable: lifting global names the manager pauses that may be stored", /Manager pauses may be stored that are not in force now/.test(warnings.join()), warnings);
}

{
  const { c } = afterFailedRead(Infinity);
  c.resume("global");
  const warnings = c.resume("m9");
  check("still unreadable: a lift that finds nothing says so", /Nothing was lifted for m9/.test(warnings.join()) && !/is lifted now/.test(warnings.join()), warnings);
}
{
  const { c } = afterFailedRead(1);
  c.planRowsDeleted(["nobody"], () => false)(); // the late read happens here, and tells nobody
  const silent = c.pause("global", { deferSave: true });
  const told = c.pause("m2");
  check("note: a deferred-save pause returns none, and the next call still gets it", silent.length === 0 && /still stands/.test(told.join()), [silent, told]);
}

// ── a merge keeps the oldest date ──
{
  const doc = JSON.stringify({ v: 1, pauses: [["C", "2026-05-05T00:00:00.000Z"], ["D", "2026-01-01T00:00:00.000Z"]].map(([id, since]) => ({ scope: "lineage", since, ids: [id], chain: [id] })) });
  const s = memStore(doc);
  const c = new OrchestrationControl();
  c.resolveLineage = () => ["C", "D"];
  c.load(s);
  check("merge: the date is the oldest, whichever entry carried it", c.standingPauses()[0]?.since === "2026-01-01T00:00:00.000Z" && s.value.includes("2026-01-01") && !s.value.includes("2026-05-05"), s.value);
}
{
  const { c } = afterFailedRead(Infinity);
  c.pause("m1");
  const { s, c: later } = afterFailedRead(1);
  later.now = () => Date.parse("2026-06-06T00:00:00.000Z");
  later.pause("m1");
  check("merge: a stored pause older than the one made since boot dates it", later.standingPauses("m1").find((p) => p.scope === "m1")?.since === "2026-01-02T03:04:05.000Z", [later.standingPauses(), s.value]);
}

// ── a respawn on the same card replaces the held worker ──
{
  const w = await makeWorld();
  const old = await w.worker("a", "replaced");
  w.db.setReachedReady(old.id); // as on a real daemon, so that a launch that fails can show it never was
  const other = await w.worker("a", "another card");
  const wakeId = randomUUID();
  w.db.insertWake({ id: wakeId, sessionId: old.id, wakeAt: new Date(Date.now() - 1000).toISOString(), note: "OLD-WAKE", createdAt: nowIso() });
  event(w, old, "session_died");
  heldThenLifted(w);

  const spawnAgain = () => w.svc.spawnWorker("mgr-a", { agentId: "ad-a", taskId: old.taskId, kickoffPrompt: "again" });
  const realSpawn = w.host.spawn;
  w.host.spawn = () => { throw new Error("no pty"); };
  await refusal(spawnAgain);
  w.host.spawn = realSpawn;
  check("respawn: a spawn that fails leaves the old worker held, with its wake", w.db.isWorkerPauseHeld(old.id) && !!w.db.getWake(wakeId));

  await spawnAgain();
  check("respawn: the old worker is on no held list", !w.db.isWorkerPauseHeld(old.id) && w.db.listPauseHeldWorkers().map((x) => x.id).join() === other.id);
  check("respawn: it has no reason text and no lift notice", w.svc.pauseHoldReason(old.id) === undefined && !w.db.needsPauseLiftNotice(old.id));
  const replaced = w.db.listEvents("mgr-a").find((e) => e.kind === "worker_pause_hold_replaced" && e.workerSessionId === old.id);
  check("respawn: its wake is cancelled, with an event", !w.db.getWake(wakeId) && replaced?.detail?.cancelledWakes === 1, replaced);
  check("respawn: the other card's worker keeps its hold", w.db.isWorkerPauseHeld(other.id));
  watcher(w).tick(new Date());
  check("respawn: nothing automatic may start the old worker", w.db.isWorkerPauseStartBlocked(old.id) && !w.host.isAlive(old.id) && !isCrashRecoveryEligible(w.db, w.control, w.db.getSession(old.id)));
  const replacements = () => w.db.listEvents("mgr-a").filter((e) => e.kind === "worker_pause_hold_replaced" && e.workerSessionId === old.id).length;
  const successor = w.db.listWorkers("mgr-a").find((x) => x.taskId === old.taskId && x.id !== old.id && x.processState === "live");
  await w.stopProcess(successor.id);
  await spawnAgain();
  check("respawn: a worker already replaced is not replaced again", replacements() === 1, replacements());
  const third = w.db.listWorkers("mgr-a").find((x) => x.taskId === old.taskId && x.processState === "live");
  await w.stopProcess(third.id);
  w.svc.resume(old.id);
  w.control.pause("global");
  w.restart({ path: "intent" });
  check("respawn: held again at a later boot, it is listed again", w.db.isWorkerPauseHeld(old.id), w.db.listPauseHeldWorkers().map((x) => x.id));
  w.db.close();
}

// ── a held worker that can never be resumed loses its wake, as without a hold ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "worktree gone");
  const wakeId = randomUUID();
  w.db.insertWake({ id: wakeId, sessionId: live.id, wakeAt: new Date(Date.now() - 1000).toISOString(), note: "GONE-WAKE", createdAt: nowIso() });
  heldThenLifted(w);
  const away = `${live.worktreePath}.away`;
  fs.renameSync(live.worktreePath, away);
  const wakes = new WakeService({ db: w.db, pty: w.host, resume: (id) => w.svc.resumeForWake(id), enqueueDurable: (id, text, ctx) => w.svc.enqueueSystemNudge(id, text, ctx), isUsageLimited: () => false });
  const ticks = async (n) => { for (let i = 0; i < n; i++) await wakes.tick(); };
  await ticks(4);
  check("unresumable: four checks keep the wake", !!w.db.getWake(wakeId) && !w.host.isAlive(live.id));
  fs.renameSync(away, live.worktreePath); // one good check: the worktree is there again, the transcript with it
  await ticks(1);
  fs.renameSync(live.worktreePath, away);
  await ticks(4);
  check("unresumable: a good check starts the count again", !!w.db.getWake(wakeId), w.db.listEvents(live.id));
  await ticks(1);
  const dropped = w.db.listEvents(live.id).find((e) => e.kind === "wake_dropped");
  check("unresumable: the due wake is dropped with its event", !w.db.getWake(wakeId) && /no longer resumable/.test(dropped?.detail?.reason ?? "") && !w.host.isAlive(live.id), dropped);
  w.db.close();
}

// ── the hold across a start that fails, and a throw right after one that succeeds ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "held");
  const wakeId = randomUUID();
  w.db.insertWake({ id: wakeId, sessionId: live.id, wakeAt: new Date(Date.now() - 1000).toISOString(), note: "KEPT-WAKE", createdAt: nowIso() });
  heldThenLifted(w);
  const realSpawn = w.host.spawn;
  w.host.spawn = () => { throw new Error("no pty"); };
  const why = await refusal(() => w.svc.resume(live.id));
  w.host.spawn = realSpawn;
  const wakes = new WakeService({ db: w.db, pty: w.host, resume: (id) => w.svc.resumeForWake(id), enqueueDurable: (id, text, ctx) => w.svc.enqueueSystemNudge(id, text, ctx), isUsageLimited: () => false });
  await wakes.tick();
  check("failed start: the hold and the wake stay", /no pty/.test(why) && w.db.isWorkerPauseHeld(live.id) && !!w.db.getWake(wakeId), why);
  w.svc.redriveUndeliveredMessagesForRecipient = () => { throw new Error("after the start"); };
  const after = await refusal(() => w.svc.resume(live.id));
  check("throw after the start: the running worker is not recorded as held", /after the start/.test(after) && w.host.isAlive(live.id) && !w.db.isWorkerPauseStartBlocked(live.id), after);
  w.db.close();
}

// ── resumed while its card is done, then the card reopened: not held ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "held");
  heldThenLifted(w);
  const move = (columnKey) => sql(w, `UPDATE tasks SET column_key = '${columnKey}' WHERE id = '${live.taskId}'`);
  move("done");
  w.svc.resume(live.id, { by: "owner" });
  await w.stopProcess(live.id);
  move("in_progress");
  check("reopened card: the resume had ended the hold", !w.db.isWorkerPauseHeld(live.id) && !w.db.isWorkerPauseStartBlocked(live.id));
  w.db.close();
}

// ── a message to a held worker whose card is done ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "held, then done");
  const plain = await w.worker("a", "stopped, never held");
  await w.stopProcess(plain.id);
  w.control.pause("global");
  w.restart({ path: "crash" });
  w.control.resume("global");
  sql(w, `UPDATE tasks SET column_key = 'done' WHERE id = '${live.taskId}'`);
  const held = w.svc.messageWorker("mgr-a", live.id, "hello");
  check("message: a held worker with a done card is named as held, to be resumed first", !held.delivered && /held since a pause.*worker_resume it first/.test(held.advisory ?? ""), held);
  const gone = w.svc.messageWorker("mgr-a", plain.id, "hello");
  check("message: a stopped worker that was never held gets no such text", !gone.delivered && !/pause/.test(gone.advisory ?? ""), gone);
  await w.svc.resumeWorkerForManager("mgr-a", live.id, { source: "resume_tool" }).catch(() => {});
  w.db.close();
}

// ── a resume ends the hold although a retirement or a successor still masks it ──
for (const [name, mask, resumeIt] of [
  ["worker_stop", (w, id) => w.svc.stopWorker("mgr-a", id, "hard"), (w, id) => w.svc.resumeWorkerForManager("mgr-a", id, { source: "resume_tool" })],
  ["kill-all", (w) => w.svc.killAllWorkers([]), (w, id) => w.svc.resumeWorkerForManager("mgr-a", id, { source: "resume_tool" })],
  ["a successor", (w, id) => w.db.insertSession({ ...w.db.getSession(id), id: "succ", recycledFrom: id, engineSessionId: null }),
    (w, id) => { w.svc.resume(id, { allowSuperseded: true }); w.db.deleteSession("succ"); }],
]) {
  const w = await makeWorld();
  const live = await w.worker("a", "held");
  w.control.pause("global");
  w.restart({ path: "crash" });
  await mask(w, live.id);
  w.control.resume("global");
  await resumeIt(w, live.id);
  check(`held, ${name}, resume: the worker runs and is not blocked`, w.host.isAlive(live.id) && !w.db.isWorkerPauseStartBlocked(live.id));
  check(`held, ${name}, resume: it is on no held list`, !w.db.isWorkerPauseHeld(live.id) && w.db.listPauseHeldWorkers().length === 0 && w.svc.pauseHoldReason(live.id) === undefined);
  await w.stopProcess(live.id);
  event(w, live, "session_died");
  watcher(w).tick(new Date());
  check(`held, ${name}, resume: a later crash is recovered automatically`, w.host.isAlive(live.id));
  await w.stopProcess(live.id);
  w.db.insertWake({ id: randomUUID(), sessionId: live.id, wakeAt: new Date(Date.now() - 1000).toISOString(), note: "LATER-WAKE", createdAt: nowIso() });
  const wakes = new WakeService({ db: w.db, pty: w.host, resume: (id) => w.svc.resumeForWake(id), enqueueDurable: (id, text, ctx) => w.svc.enqueueSystemNudge(id, text, ctx), isUsageLimited: () => false });
  await wakes.tick();
  check(`held, ${name}, resume: a due wake fires`, w.host.isAlive(live.id) && w.queued(live.id).includes("LATER-WAKE"));
  w.db.close();
}

// ── the texts say who ends a hold ──
{
  const w = await makeWorld();
  await w.worker("a", "held");
  w.control.pause("global");
  w.restart({ path: "intent" });
  await arrives("pause-standing note", () => w.queued("mgr-a").includes("[loom:pause-standing]"));
  check("note: held until someone resumes each one, not until the lift",
    w.queued("mgr-a").includes("HELD until someone resumes each one") && !w.queued("mgr-a").includes("HELD until the pause is lifted"), w.queued("mgr-a"));
  w.db.close();
}

await finishAndExit(exitCode());

// An inbound webhook under the owner's pause (card 6e1cfac5): a signed delivery is answered 503 and spends nothing,
// so the same one sent after the pause starts exactly once; a request that is not correctly signed is answered as
// without a pause. Real buildServer, SessionService and OrchestrationControl; fake pty; no daemon, no network.
//
// Run: 1) pnpm --filter @loom/daemon build, 2) node test/webhook-pause.mjs
import "./_guard.mjs"; // prod-guard: arms the Db backstop
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { makeWorld, check, exitCode, finishAndExit, waitUntil, arrives, refusal } from "./_pause-restart-fixture.mjs";

const { buildServer } = await import("../dist/gateway/server.js");
const { createWebhookEndpoint, setWebhookEndpointEnabled, listWebhookEndpoints } = await import("../dist/webhooks/store.js");
const { registerWebhookIngress } = await import("../dist/webhooks/ingress.js");
const { default: Fastify } = await import("fastify");
const { codexRolloutArchiveRoot } = await import("../dist/pty/codex-rollout-archive.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");

const SECRET = "webhook-pause-secret";
const PAUSED_BODY = '{"error":"delivery is paused, retry later"}';
const stub = {};

const serve = (w) => buildServer({
  db: w.db, pty: w.host, sessions: w.svc, control: w.control,
  mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, usageStatus: stub,
});
const endpointFor = (w, target) => createWebhookEndpoint(w.db, {
  name: "pause-hook", sourceType: "github", secret: SECRET,
  ...(target.agentId ? { mode: "spawn", agentId: target.agentId, targetSessionId: null } : { mode: "wake", targetSessionId: target.sessionId, agentId: null }),
});
const signed = (body, secret = SECRET) => ({
  "content-type": "application/json", "x-github-delivery": randomUUID(),
  "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
});
const send = async (app, path, body, headers = signed(body)) => {
  const r = await app.inject({ method: "POST", url: `/hooks/${path}`, payload: body, headers });
  const { date, ...rest } = r.headers;
  return { status: r.statusCode, body: r.payload, headers: rest };
};
const paused503 = (r) => r.status === 503 && r.headers["retry-after"] === "60" && r.body === PAUSED_BODY;
const accepted = (r) => r.status === 200 && r.body === '{"ok":true}';
const duplicate = (r) => r.status === 200 && r.body === '{"ok":true,"duplicate":true}';
const claimed = (w, ep, body) => w.db.hasWebhookDelivery(ep.id, `github:${createHash("sha256").update(body).digest("hex")}`);
const row = (w, ep) => listWebhookEndpoints(w.db).find((e) => e.id === ep.id);
const sessionCount = (w) => w.db.listAllSessions().length;
const textsTo = (w, id) => w.host.sent.filter(([to, text]) => to === id && text.includes("pause-hook")).length;
let body = 0;
const nextBody = () => JSON.stringify({ n: ++body });

const finish = async (w, app) => {
  await app.close();
  for (const s of w.db.listAllSessions()) if (w.host.isAlive(s.id)) w.host.stop(s.id, "hard");
  await waitUntil(() => w.db.listAllSessions().every((s) => !w.host.isAlive(s.id)), { label: "all stopped", timeoutMs: 20000 });
  w.db.close();
};

/** Builds the target; returns the endpoint target and how often it has been started or handed the payload. */
const targets = {
  "spawn": async (w) => { const before = sessionCount(w); return { agentId: "ad-a", starts: () => sessionCount(w) - before }; },
  "wake stopped manager": async (w) => { w.db.setProcessState("mgr-a", "exited"); return { sessionId: "mgr-a", starts: () => textsTo(w, "mgr-a") }; },
  "wake live manager": async (w) => { w.db.setProcessState("mgr-a", "exited"); w.svc.resume("mgr-a"); return { sessionId: "mgr-a", starts: () => textsTo(w, "mgr-a") }; },
  "wake stopped worker": async (w) => { const wk = await w.worker("a", "t"); await w.stopProcess(wk.id); return { sessionId: wk.id, starts: () => textsTo(w, wk.id) }; },
};

for (const pauseKind of ["global pause", "kill-all"]) {
  for (const [name, make] of Object.entries(targets)) {
    const tag = `${pauseKind}, ${name}`;
    const w = await makeWorld();
    const target = await make(w);
    const ep = endpointFor(w, target);
    const app = await serve(w);
    if (pauseKind === "kill-all") await w.svc.killAllWorkers(); else w.control.pause("global");
    const sessionsBefore = sessionCount(w);
    const aliveBefore = w.db.listAllSessions().filter((s) => w.host.isAlive(s.id)).length;
    const payload = nextBody();
    const first = await send(app, ep.path, payload);
    const second = await send(app, ep.path, payload);
    check(`${tag}: 503, Retry-After 60, nothing but "paused" said`, paused503(first), first);
    check(`${tag}: the same delivery again is 503 again, not a cooldown 429`, paused503(second), second);
    check(`${tag}: no dedupe row, not fired, nothing started or delivered`, !claimed(w, ep, payload) && row(w, ep).lastFiredAt === null
      && sessionCount(w) === sessionsBefore && target.starts() === 0 && w.db.listAllSessions().filter((s) => w.host.isAlive(s.id)).length === aliveBefore);
    check(`${tag}: both requests counted on the endpoint`, row(w, ep).pauseRefusedCount === 2 && !!row(w, ep).pauseRefusedAt, row(w, ep));
    w.control.resume("global");
    const after = await send(app, ep.path, payload);
    check(`${tag}: sent again after the lift it is accepted`, accepted(after), after);
    await waitUntil(() => target.starts() >= 1 && row(w, ep).lastFiredAt !== null, { label: `${tag} fired`, timeoutMs: 20000 });
    check(`${tag}: and a third send is a duplicate`, duplicate(await send(app, ep.path, payload)));
    check(`${tag}: started exactly once`, target.starts() === 1, target.starts());
    await finish(w, app);
  }
}

// ── the rate cap is not spent by refused requests ──
{
  const w = await makeWorld();
  const ep = endpointFor(w, { agentId: "ad-a" });
  const app = await serve(w);
  w.control.pause("global");
  const bodies = Array.from({ length: 12 }, nextBody);
  const refused = [];
  for (const b of bodies) refused.push(await send(app, ep.path, b));
  w.control.resume("global");
  const after = [];
  for (const b of bodies.slice(0, 10)) after.push(await send(app, ep.path, b));
  check("rate cap: 12 refused requests leave the full 10 per minute", refused.every(paused503) && after.every(accepted), after.map((r) => r.body));
  await finish(w, app);
}

// ── not correctly signed: the answer is the same paused and not, and the pause is not even read ──
{
  const w = await makeWorld();
  const ep = endpointFor(w, { agentId: "ad-a" });
  const off = endpointFor(w, { agentId: "ad-a" });
  setWebhookEndpointEnabled(w.db, off.id, false);
  const generic = createWebhookEndpoint(w.db, { name: "g", sourceType: "generic", secret: SECRET, mode: "spawn", agentId: "ad-a", targetSessionId: null });
  let asked = 0;
  const real = w.svc.webhookDeliveryHold.bind(w.svc);
  w.svc.webhookDeliveryHold = (e) => { asked++; return real(e); };
  const app = await serve(w);
  const payload = nextBody();
  const stale = String(Math.floor(Date.now() / 1000));
  const cases = {
    unknown: () => send(app, "no-such-endpoint", payload),
    disabled: () => send(app, off.path, payload),
    "bad signature": () => send(app, ep.path, payload, signed(payload, "wrong")),
    "no signature": () => send(app, ep.path, payload, { "content-type": "application/json" }),
    "bad delivery id": () => send(app, generic.path, payload, { "content-type": "application/json", "x-loom-signature": "sha256=00", "x-loom-timestamp": stale, "x-loom-delivery-id": "a.b" }),
  };
  const open = {};
  for (const [k, f] of Object.entries(cases)) open[k] = await f();
  w.control.pause("global");
  for (const [k, f] of Object.entries(cases)) {
    const held = await f();
    check(`unauthenticated, ${k}: same status, body and headers paused as not`, held.status !== 503 && JSON.stringify(held) === JSON.stringify(open[k]), [open[k], held]);
  }
  check("unauthenticated: the pause was never read", asked === 0 && row(w, ep).pauseRefusedCount === 0, asked);
  check("control: a signed request under the same pause reads it and is refused", paused503(await send(app, ep.path, payload)) && asked === 1);
  await finish(w, app);
}

// ── a delivery accepted before the pause stays a duplicate during it ──
{
  const w = await makeWorld();
  const ep = endpointFor(w, { agentId: "ad-a" });
  const app = await serve(w);
  const payload = nextBody();
  check("accepted before the pause: 200", accepted(await send(app, ep.path, payload)));
  w.control.pause("global");
  check("accepted before the pause: a resend under it is a duplicate, not refused", duplicate(await send(app, ep.path, payload)) && row(w, ep).pauseRefusedCount === 0);
  await finish(w, app);
}

// ── a per-manager pause holds only a stopped worker target ──
{
  const w = await makeWorld();
  const stopped = await w.worker("a", "stopped");
  await w.stopProcess(stopped.id);
  const live = await w.worker("a", "live");
  w.db.setProcessState("mgr-a", "exited");
  const app = await serve(w);
  w.control.pause("mgr-a");
  const toStopped = endpointFor(w, { sessionId: stopped.id });
  check("per-manager pause: a stopped worker target is 503", paused503(await send(app, toStopped.path, nextBody())) && !w.host.isAlive(stopped.id));
  check("per-manager pause: a live worker target is delivered", accepted(await send(app, endpointFor(w, { sessionId: live.id }).path, nextBody())));
  check("per-manager pause: a stopped manager target is delivered as before", accepted(await send(app, endpointFor(w, { sessionId: "mgr-a" }).path, nextBody())));
  await waitUntil(() => textsTo(w, live.id) === 1 && textsTo(w, "mgr-a") === 1, { label: "delivered", timeoutMs: 20000 });
  await finish(w, app);
}

// ── held after the lift: 503 while the hold stands. A retired or deleted target keeps today's 200. ──
{
  const w = await makeWorld();
  const held = await w.worker("a", "held");
  const retired = await w.worker("a", "retired");
  w.control.pause("global");
  w.restart({ path: "intent" });
  w.control.resume("global");
  const retire = (id) => w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: id, kind: "worker_retired", detail: { reason: "test" } });
  retire(retired.id);
  const app = await serve(w);
  const ep = endpointFor(w, { sessionId: held.id });
  const payload = nextBody();
  const refused = await send(app, ep.path, payload);
  check("held after the lift: 503, the worker stays down, counted", paused503(refused) && !w.host.isAlive(held.id) && row(w, ep).pauseRefusedCount === 1, refused);
  const gone = endpointFor(w, { sessionId: held.id });
  w.db.db.prepare("UPDATE webhook_endpoints SET target_session_id = NULL WHERE id = ?").run(gone.id);
  const retiredHook = endpointFor(w, { sessionId: retired.id });
  check("retired target after the lift: today's 200", accepted(await send(app, retiredHook.path, nextBody())) && row(w, retiredHook).pauseRefusedCount === 0);
  check("deleted target after the lift: today's 200", accepted(await send(app, gone.path, nextBody())));
  w.control.pause("global");
  check("retired target under the global pause: today's 200, no retry asked", accepted(await send(app, retiredHook.path, nextBody())));
  check("deleted target under the global pause: today's 200, no retry asked", accepted(await send(app, gone.path, nextBody())));
  w.control.resume("global");
  w.svc.resume(held.id);
  check("held: after an explicit resume the same delivery is accepted", accepted(await send(app, ep.path, payload)));
  await waitUntil(() => textsTo(w, held.id) === 1, { label: "held worker delivered", timeoutMs: 20000 });
  await finish(w, app);
}

const mark = (w, id, kind) => w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: id, kind, detail: { reason: "test" } });
const sql = (w, statement, ...args) => w.db.db.prepare(statement).run(...args);
/** One delivery to a wake endpoint of each worker: only the ids in `refused` may be told to retry. */
const probe = async (w, app, phase, ids, refused) => {
  for (const [name, id] of Object.entries(ids)) {
    const r = await send(app, endpointFor(w, { sessionId: id }).path, nextBody());
    const wanted = refused.includes(name) ? paused503 : accepted;
    check(`${phase}, ${name}: ${refused.includes(name) ? "503" : "today's 200"}`, wanted(r), r);
  }
};

// ── a held worker that cannot come back keeps today's answer; the ordinary held one beside it is 503 ──
{
  const w = await makeWorld();
  const ids = {};
  for (const name of ["ordinary", "replaced", "card done", "dead stamp, transcript there", "no engine id"]) ids[name] = (await w.worker("a", name)).id;
  for (const name of ["no transcript", "dead stamp, no transcript"]) ids[name] = (await w.worker("a", name, { turns: 0 })).id;
  w.control.pause("global");
  w.restart({ path: "intent" });
  check("cannot come back: all seven are held after the boot", Object.values(ids).every((id) => w.db.isWorkerPauseStartBlocked(id)));
  for (const id of Object.values(ids)) w.db.setResumability(id, "resumable");
  mark(w, ids.replaced, "worker_pause_hold_replaced");
  sql(w, "UPDATE tasks SET column_key = 'done' WHERE id = ?", w.db.getSession(ids["card done"]).taskId);
  for (const name of ["dead stamp, transcript there", "dead stamp, no transcript"]) w.db.setResumability(ids[name], "dead");
  sql(w, "UPDATE sessions SET engine_session_id = NULL WHERE id = ?", ids["no engine id"]);
  const app = await serve(w);
  const comesBack = ["ordinary", "dead stamp, transcript there"];
  await probe(w, app, "held, under the global pause", ids, comesBack);
  w.control.resume("global");
  await probe(w, app, "held, after the lift", ids, comesBack);
  w.control.pause("mgr-a");
  await probe(w, app, "held, under its manager's pause", ids, comesBack);
  await finish(w, app);
}

// ── the same test for a stopped worker no boot has held; and a look that fails counts as "can come back" ──
{
  delete process.env.CLAUDE_CONFIG_DIR;
  const w = await makeWorld();
  const ids = {};
  for (const name of ["ordinary", "dead stamp, transcript there"]) ids[name] = (await w.worker("a", name)).id;
  for (const name of ["no transcript", "dead stamp, no transcript"]) ids[name] = (await w.worker("a", name, { turns: 0 })).id;
  for (const id of Object.values(ids)) await w.stopProcess(id);
  for (const name of ["dead stamp, transcript there", "dead stamp, no transcript"]) w.db.setResumability(ids[name], "dead");
  const app = await serve(w);
  const comesBack = ["ordinary", "dead stamp, transcript there"];
  w.control.pause("mgr-a");
  await probe(w, app, "stopped, under its manager's pause", ids, comesBack);
  w.control.resume("mgr-a");
  w.control.pause("global");
  await probe(w, app, "stopped, under the global pause", ids, comesBack);
  const projects = path.join(os.homedir(), ".claude", "projects");
  check("failed look: the transcript root is this test's own", projects.startsWith(process.env.LOOM_HOME), projects);
  if (projects.startsWith(process.env.LOOM_HOME)) {
    fs.renameSync(projects, `${projects}.aside`);
    fs.writeFileSync(projects, "not a directory");
    await probe(w, app, "failed look", { "no transcript": ids["no transcript"] }, ["no transcript"]);
    fs.rmSync(projects);
    await probe(w, app, "main transcript root missing", { "no transcript": ids["no transcript"] }, ["no transcript"]);
    fs.renameSync(`${projects}.aside`, projects);
  }
  await finish(w, app);
}

// ── a stale "dead" stamp, left by a resume while the transcript root or the worktree was away ──
for (const gone of ["transcript root", "worktree"]) {
  const w = await makeWorld();
  const wk = await w.worker("a", "held");
  w.control.pause("global");
  w.restart({ path: "intent" });
  w.control.resume("global");
  const dir = gone === "worktree" ? w.db.getSession(wk.id).worktreePath : path.join(os.homedir(), ".claude", "projects");
  const own = path.resolve(dir).startsWith(path.resolve(os.tmpdir()));
  check(`stale stamp, ${gone}: the directory moved away is this test's own`, own, dir);
  if (!own) continue;
  const app = await serve(w);
  const ep = endpointFor(w, { sessionId: wk.id });
  const payload = nextBody();
  fs.renameSync(dir, `${dir}.aside`);
  const why = await refusal(async () => w.svc.resume(wk.id));
  // A transcript root that is away proves nothing, so nothing is stamped; a worktree that is away still is.
  check(`stale stamp, ${gone}: a resume while it was away ${gone === "worktree" ? "stamped the worker dead" : "changed nothing"}`,
    (w.db.getSession(wk.id).resumability === "dead") === (gone === "worktree") && why !== "", why);
  // While the worktree is away this is the accepted limit: it is not read, so the sender is asked to retry.
  check(`stale stamp, ${gone}: 503 while it is still away`, paused503(await send(app, ep.path, payload)));
  fs.renameSync(`${dir}.aside`, dir);
  check(`stale stamp, ${gone}: it is back, and the held worker's delivery is 503`, paused503(await send(app, ep.path, payload)) && !w.host.isAlive(wk.id));
  await w.svc.resumeWorkerForManager("mgr-a", wk.id, { source: "resume_tool" });
  check(`stale stamp, ${gone}: worker_resume brings it back`, w.host.isAlive(wk.id));
  check(`stale stamp, ${gone}: the same delivery is then accepted`, accepted(await send(app, ep.path, payload)));
  await arrives(`stale stamp, ${gone}: delivered`, () => textsTo(w, wk.id) === 1);
  await finish(w, app);
}

/** Counts the disk lookups for this worker's transcript while `f` runs. */
const transcriptLooks = (engineId, f) => {
  const { existsSync, readdirSync } = fs;
  const root = path.join(os.homedir(), ".claude", "projects");
  let looks = 0;
  fs.existsSync = (p) => { if (String(p).includes(engineId)) looks++; return existsSync(p); };
  fs.readdirSync = (p, ...rest) => { if (String(p) === root) looks++; return readdirSync(p, ...rest); };
  try { return { result: f(), looks }; } finally { fs.existsSync = existsSync; fs.readdirSync = readdirSync; }
};

// ── no hold, no look: an ordinary delivery never scans the disk for a transcript ──
{
  const w = await makeWorld();
  const wk = await w.worker("a", "no transcript", { turns: 0 });
  await w.stopProcess(wk.id);
  const ep = endpointFor(w, { sessionId: wk.id });
  const ask = () => transcriptLooks(w.db.getSession(wk.id).engineSessionId, () => w.svc.webhookDeliveryHold(w.db.getWebhookEndpoint(ep.id)));
  const open = ask();
  check("no pause: no hold, and no transcript look", open.result === undefined && open.looks === 0, open);
  w.control.pause("global");
  const held = ask();
  check("control: under a pause the look is made, and counted", held.looks > 0, held);
  w.db.close();
}

// ── a worker on the codex harness: its own roots, and only the archive may be missing ──
{
  const w = await makeWorld();
  const ids = {};
  for (const name of ["rollout there", "no rollout"]) {
    ids[name] = (await w.worker("a", name, { turns: 0 })).id;
    await w.stopProcess(ids[name]);
    sql(w, "UPDATE sessions SET harness = 'codex' WHERE id = ?", ids[name]);
  }
  const sessions = path.join(process.env.CODEX_HOME, "sessions");
  const day = path.join(sessions, "2026", "01", "02");
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-01-02T03-04-05-${w.db.getSession(ids["rollout there"]).engineSessionId}.jsonl`), "");
  const archive = codexRolloutArchiveRoot();
  check("codex: both roots are this test's own, the archive not there yet", sessions.startsWith(process.env.LOOM_HOME) && archive.startsWith(process.env.LOOM_HOME) && !fs.existsSync(archive), [sessions, archive]);
  const app = await serve(w);
  w.control.pause("global");
  await probe(w, app, "codex, archive missing", ids, ["rollout there"]);
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, "not a directory");
  await probe(w, app, "codex, archive unreadable", { "no rollout": ids["no rollout"] }, ["no rollout"]);
  fs.rmSync(archive);
  fs.renameSync(sessions, `${sessions}.aside`);
  await probe(w, app, "codex, sessions root missing", { "no rollout": ids["no rollout"] }, ["no rollout"]);
  fs.renameSync(`${sessions}.aside`, sessions);
  await finish(w, app);
}

// ── an engine id that is there but not a valid one vouches for nothing, transcript or not ──
{
  const w = await makeWorld();
  const wk = await w.worker("a", "bad id", { turns: 0 });
  await w.stopProcess(wk.id);
  sql(w, "UPDATE sessions SET engine_session_id = 'bad id' WHERE id = ?", wk.id);
  const dir = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(wk.worktreePath)));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "bad id.jsonl"), "");
  const app = await serve(w);
  w.control.pause("global");
  await probe(w, app, "invalid engine id with a planted transcript", { "bad id": wk.id }, []);
  await finish(w, app);
}

// ── a live target is refused under a pause whatever its marks say; a stopped one with them is not ──
for (const kind of ["recycle_successor_retired", "worker_retired"]) {
  for (const pauseKind of ["global pause", "kill-all"]) {
    const w = await makeWorld();
    const live = await w.worker("a", "live");
    const stopped = await w.worker("a", "stopped");
    await w.stopProcess(stopped.id);
    const ids = { live: live.id, stopped: stopped.id };
    const app = await serve(w);
    if (pauseKind === "kill-all") {
      await w.svc.killAllWorkers();
      await waitUntil(() => !w.host.isAlive(live.id), { label: "killed", timeoutMs: 20000 });
      w.svc.resume(live.id, { allowSuperseded: true, liftWorkerRetirement: true }); // the owner brings it back
    }
    for (const id of Object.values(ids)) mark(w, id, kind);
    if (pauseKind === "global pause") {
      await probe(w, app, `no pause, ${kind}`, ids, []);
      w.control.pause("global");
    }
    check(`${pauseKind}, ${kind}: the live one has a pty, the stopped one none`, w.host.isAlive(live.id) && !w.host.isAlive(stopped.id));
    await probe(w, app, `${pauseKind}, ${kind}`, ids, ["live"]);
    await finish(w, app);
  }
}

/** Runs `f` and returns the webhook's own "is refusing" log lines it wrote. */
const logLines = async (f) => {
  const lines = [];
  const real = console.warn;
  console.warn = (...args) => { if (String(args[0]).includes("is refusing deliveries")) lines.push(args[0]); else real(...args); };
  try { await f(); } finally { console.warn = real; }
  return lines;
};
/** Resolves once the clock has moved past now, so a pause made next is dated after everything before it. */
const clockMoves = async () => { const t = Date.now(); await waitUntil(() => Date.now() > t, { label: "clock moved" }); };

// ── the count and the log line restart with the next pause: the daemon's, and a manager's own ──
for (const scope of ["global", "mgr-a"]) {
  const w = await makeWorld();
  let target = { agentId: "ad-a" };
  if (scope === "mgr-a") {
    const wk = await w.worker("a", "stopped");
    await w.stopProcess(wk.id);
    target = { sessionId: wk.id };
  }
  const ep = endpointFor(w, target);
  const app = await serve(w);
  for (const round of [1, 2]) {
    await clockMoves();
    w.control.pause(scope);
    const lines = await logLines(async () => { for (let i = 0; i < 3; i++) await send(app, ep.path, nextBody()); });
    check(`count, ${scope} pause ${round}: 3`, row(w, ep).pauseRefusedCount === 3, row(w, ep));
    check(`log, ${scope} pause ${round}: exactly one line`, lines.length === 1, lines);
    w.control.resume(scope);
    check(`count, ${scope} pause ${round}: kept after the lift`, row(w, ep).pauseRefusedCount === 3);
  }
  await finish(w, app);
}

// ── a second global pause restarts the count although an older manager pause is listed first ──
{
  const w = await makeWorld();
  const ep = endpointFor(w, { agentId: "ad-a" });
  const app = await serve(w);
  w.control.pause("mgr-a");
  for (const round of [1, 2]) {
    await clockMoves();
    w.control.pause("global");
    await send(app, ep.path, nextBody());
    await send(app, ep.path, nextBody());
    check(`count, global pause ${round} beside a manager's: 2`, row(w, ep).pauseRefusedCount === 2, row(w, ep));
    w.control.resume("global");
  }
  await finish(w, app);
}

// ── a refusal in the same millisecond as the pause belongs to it ──
{
  const w = await makeWorld();
  const ep = endpointFor(w, { agentId: "ad-a" });
  const at = new Date().toISOString();
  w.db.recordWebhookPauseRefusal(ep.id, at, at);
  check("count: a last refusal dated exactly at the pause's start does not restart it", w.db.recordWebhookPauseRefusal(ep.id, at, at) === 2);
  w.db.close();
}

// ── a worker replaced by a recycle never comes back ──
{
  const w = await makeWorld();
  const ids = {};
  for (const name of ["ordinary", "superseded"]) {
    ids[name] = (await w.worker("a", name)).id;
    await w.stopProcess(ids[name]);
  }
  const old = w.db.getSession(ids.superseded);
  w.db.insertSession({ ...old, id: randomUUID(), engineSessionId: null, recycledFrom: old.id, processState: "exited" });
  const app = await serve(w);
  w.control.pause("global");
  await probe(w, app, "recycled, under the global pause", ids, ["ordinary"]);
  await finish(w, app);
}

// ── accepted limit: a worker live at a kill-all is retired by it, so its delivery is answered 200 and does nothing ──
{
  const w = await makeWorld();
  const live = await w.worker("a", "live at the kill");
  const ep = endpointFor(w, { sessionId: live.id });
  const app = await serve(w);
  await w.svc.killAllWorkers();
  await waitUntil(() => !w.host.isAlive(live.id), { label: "killed", timeoutMs: 20000 });
  const payload = nextBody();
  check("kill-all, a worker live at the kill: retired by it", w.db.isWorkerRetirementActive(live.id));
  check("kill-all, a worker live at the kill: today's 200", accepted(await send(app, ep.path, payload)));
  await arrives("kill-all, a worker live at the kill: the refused start gives up its claim", () => !claimed(w, ep, payload));
  check("kill-all, a worker live at the kill: nothing started or delivered", !w.host.isAlive(live.id) && textsTo(w, live.id) === 0 && row(w, ep).pauseRefusedCount === 0);
  await finish(w, app);
}

// ── a counter that cannot be written does not change the answer ──
{
  const w = await makeWorld();
  const ep = endpointFor(w, { agentId: "ad-a" });
  w.db.recordWebhookPauseRefusal = () => { throw new Error("disk full"); };
  const app = await serve(w);
  w.control.pause("global");
  const r = await send(app, ep.path, nextBody());
  check("counter throws: still the 503", paused503(r), r);
  await finish(w, app);
}

// ── the pause arrives after the 200, inside a manager spawn's last reads ──
const lateWorld = async (duringRead) => {
  const w = await makeWorld();
  w.db.insertProfile({ id: "mgr-prof", name: "Mgr Rig", role: "manager", description: "t", allowDelta: [], skills: null, model: null, icon: null, browserTesting: false, documentConversion: false, restrictedTools: false });
  w.db.insertAgent({ id: "sp-a", projectId: "p-a", name: "Spawned", startupPrompt: "MGR", position: 2, profileId: "mgr-prof" });
  const ep = endpointFor(w, { agentId: "sp-a" });
  let armed = true;
  w.svc.preReadDeployStalenessForAgent = async () => undefined;
  // The read ends in a later millisecond than the request arrived in, as a real one does.
  w.svc.preReadCurrentPlanBlockForAgent = async () => { await clockMoves(); if (armed) { armed = false; duringRead(w, ep); } return null; };
  const app = Fastify();
  // The production wiring, with no replay cooldown: the resend below comes at once.
  registerWebhookIngress(app, { db: w.db, pty: w.host, sessions: w.svc, deliveryHold: (e) => w.svc.webhookDeliveryHold(e), replayCooldownMs: 1 });
  const spawned = () => w.db.listAllSessions().filter((s) => s.agentId === "sp-a").length;
  return { w, ep, app, spawned };
};
{
  const { w, ep, app, spawned } = await lateWorld((world) => world.control.pause("global"));
  const payload = nextBody();
  const first = await send(app, ep.path, payload);
  await arrives("late pause: the refusal is counted", () => row(w, ep).pauseRefusedCount === 1);
  check("late pause: the sender already had its 200", accepted(first), first);
  check("late pause: nothing starts, the claim is undone, not fired", spawned() === 0 && !claimed(w, ep, payload) && row(w, ep).lastFiredAt === null);
  for (let i = 0; i < 3; i++) await send(app, ep.path, nextBody());
  check("late pause: the next three refusals of the same pause count on from it", row(w, ep).pauseRefusedCount === 4, row(w, ep));
  w.control.resume("global");
  await waitUntil(() => Date.now() > Date.parse(row(w, ep).pauseRefusedAt) + 5, { label: "cooldown over" });
  check("late pause: sent again after the lift it is accepted", accepted(await send(app, ep.path, payload)));
  await waitUntil(() => row(w, ep).lastFiredAt !== null, { label: "late resend fired", timeoutMs: 20000 });
  check("late pause: started exactly once", spawned() === 1 && duplicate(await send(app, ep.path, payload)), spawned());
  await finish(w, app);
}
{
  // While this start still reads, its claim is replaced by a later one of the same delivery: the undo leaves that one.
  const payload = nextBody();
  const id = `github:${createHash("sha256").update(payload).digest("hex")}`;
  const later = new Date(Date.now() + 60_000).toISOString();
  const { w, ep, app, spawned } = await lateWorld((world, endpoint) => {
    world.db.deleteWebhookDelivery(endpoint.id, id);
    world.db.recordWebhookDelivery(endpoint.id, id, later, "2000-01-01T00:00:00.000Z");
    world.control.pause("global");
  });
  await send(app, ep.path, payload);
  await arrives("late pause, replaced claim: the refusal is counted", () => row(w, ep).pauseRefusedCount === 1);
  check("late pause: a later claim of the same delivery is not undone", claimed(w, ep, payload) && spawned() === 0);
  await finish(w, app);
}

{
  // A release that cannot be written is logged and the refusal is still counted.
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e.message);
  process.on("unhandledRejection", onUnhandled);
  const { w, ep, app, spawned } = await lateWorld((world) => {
    world.db.releaseWebhookDelivery = () => { throw new Error("disk full"); };
    world.control.pause("global");
  });
  await send(app, ep.path, nextBody());
  await arrives("release throws: the refusal is still counted", () => row(w, ep).pauseRefusedCount === 1);
  check("release throws: nothing starts, nothing left unhandled", spawned() === 0 && unhandled.length === 0, unhandled);
  process.off("unhandledRejection", onUnhandled);
  await finish(w, app);
}

// ── a database from before the two columns opens and reads 0 ──
{
  const w = await makeWorld();
  const ep = endpointFor(w, { agentId: "ad-a" });
  w.db.db.exec("ALTER TABLE webhook_endpoints DROP COLUMN pause_refused_count");
  w.db.db.exec("ALTER TABLE webhook_endpoints DROP COLUMN pause_refused_at");
  w.db.close();
  const db = w.openDb();
  const read = listWebhookEndpoints(db).find((e) => e.id === ep.id);
  check("legacy database: opens and reads 0", read.pauseRefusedCount === 0 && read.pauseRefusedAt === null, read);
  let counted;
  try { counted = db.recordWebhookPauseRefusal(ep.id, new Date().toISOString(), null); } catch (e) { counted = e.message; }
  check("legacy database: counts from there", counted === 1, counted);
  db.close();
}

finishAndExit(exitCode());

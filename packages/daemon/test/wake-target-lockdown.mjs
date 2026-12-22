import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 4b43a21c fix round 3 — a wake-mode webhook endpoint / event trigger must not drive a role-less session a
// human started interactively (humanInteractive=1: it keeps ListAgents/SendMessage and accepts inbound).
// Refused at ALL THREE validators (webhook create; trigger create/update; poll-job create/update) AND at fire time (a config saved before the rule),
// where the refusal files a durable `wake_target_refused` event and resumes/enqueues NOTHING. A role'd target
// and a role-less NON-interactive (locked down) target still work. Hermetic: real Db + real buildServer +
// real EventTriggerService/ingress with recording stubs; no claude, no daemon.
// Run: 1) build, 2) node test/wake-target-lockdown.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac, randomUUID } from "node:crypto";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-wtl-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_PORT = "45513";
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

import { requireHermeticEnv } from "./_guard.mjs";
import { cleanupPathSync } from "./_tmp-fixture.mjs";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { createWebhookEndpoint } = await import("../dist/webhooks/store.js");
const { EventTriggerService } = await import("../dist/orchestration/event-triggers.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { PollService, MIN_POLL_INTERVAL_MS } = await import("../dist/orchestration/poll.js");
const { wakeTargetRefusal } = await import("../dist/sessions/wake-target-guard.js");

const settle = () => new Promise((r) => setImmediate(r));
const hmac = (secret, data) => createHmac("sha256", secret).update(data).digest("hex");
function signGeneric(secret, body, deliveryId) {
  const tsSec = Math.floor(Date.now() / 1000);
  const sig = "sha256=" + hmac(secret, Buffer.concat([Buffer.from(`v1.${deliveryId}.${tsSec}.`), Buffer.from(body)]));
  return { payload: body, headers: { "content-type": "application/json", "x-loom-signature": sig, "x-loom-timestamp": String(tsSec), "x-loom-delivery-id": deliveryId } };
}

let db;
try {
  const now = new Date().toISOString();
  db = new Db(path.join(tmpHome, "wtl.db"));
  db.insertProject({ id: "p", name: "p", repoPath: "p", vaultPath: "p", config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "a", projectId: "p", name: "a", startupPrompt: "", position: 0 });
  const mkSess = (id, role, humanInteractive) => db.insertSession({
    id, projectId: "p", agentId: "a", engineSessionId: `eng-${id}`, title: null, cwd: "p",
    processState: "exited", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role, humanInteractive,
  });
  mkSess("human-plain", null, true);      // REFUSED target
  mkSess("agent-plain", null, false);     // locked-down plain (webhook/poll-minted): allowed
  mkSess("legacy-plain", null, null);     // legacy NULL row: locked down: allowed
  mkSess("mgr", "manager", false);        // role'd: allowed
  mkSess("mgr-hi", "manager", true);      // role'd even if flagged: allowed

  // (0) the shared predicate
  check("(0) predicate: role-less + humanInteractive:true -> refusal text", typeof wakeTargetRefusal({ role: null, humanInteractive: true }, "webhook") === "string");
  check("(0) predicate: role-less + false/null/undefined -> null", ["x"].every(() => wakeTargetRefusal({ role: null, humanInteractive: false }, "trigger") === null && wakeTargetRefusal({ role: null, humanInteractive: null }, "trigger") === null && wakeTargetRefusal({ role: null }, "trigger") === null));
  check("(0) predicate: role'd -> null even when humanInteractive:true", wakeTargetRefusal({ role: "manager", humanInteractive: true }, "trigger") === null);
  check("(0) predicate: missing row -> null (existence is the validators' own 404)", wakeTargetRefusal(null, "trigger") === null);

  // ---- fixtures for the fire paths ----
  const enq = []; const resumed = []; const alive = new Set();
  const pty = { isAlive: (id) => alive.has(id), enqueueStdin: (id, t, s, _d, _r, k) => { enq.push({ id, t, k }); return { delivered: true }; } };
  const sessionsStub = {
    startNewWithPrefetch: () => ({ id: "spawned" }),
    resume: (id) => { resumed.push(id); return { id }; },
    enqueueDurableNudge: (id, _role, text, _t, opts) => { enq.push({ id, t: text, k: opts?.kind }); opts.onOutcome({ dispatched: true, result: { delivered: true, msgId: "m" } }); },
  };
  const stub = {};
  const app = await buildServer({ db, pty, sessions: sessionsStub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub });

  // ===== (A) webhook validator =====
  const mkHook = (target) => app.inject({ method: "POST", url: "/api/webhook-endpoints", payload: { name: "h", sourceType: "generic", secret: "s3cret-xyz", mode: "wake", targetSessionId: target } });
  const rHuman = await mkHook("human-plain");
  check("(A) webhook create targeting a human-started plain session -> 400", rHuman.statusCode === 400);
  check("(A) ...with the clear message", /can't drive a session you started yourself/.test(rHuman.body) && /target an agent session instead/.test(rHuman.body));
  const created = [];
  for (const t of ["mgr", "mgr-hi", "agent-plain", "legacy-plain"]) {
    const r = await mkHook(t);
    created.push([t, r.statusCode]);
  }
  check("(A) role'd / locked-down targets still create (201): " + JSON.stringify(created), created.every(([, c]) => c === 201));

  // ===== (B) trigger validator =====
  const mkTrig = (target, extra = {}) => app.inject({ method: "POST", url: "/api/event-triggers", payload: { eventKind: "worker_report", mode: "wake", targetSessionId: target, ...extra } });
  const tHuman = await mkTrig("human-plain");
  check("(B) trigger create targeting a human-started plain session -> 400 with the message", tHuman.statusCode === 400 && /can't drive a session you started yourself/.test(tHuman.body));
  check("(B) ...and wrote no trigger", db.listEventTriggers().length === 0);
  const tOk = await mkTrig("mgr");
  check("(B) role'd target still creates (201)", tOk.statusCode === 201);
  const tPlainLocked = await mkTrig("agent-plain");
  check("(B) role-less non-interactive target still creates (201)", tPlainLocked.statusCode === 201);
  const trigId = tOk.json().id;
  const upd = await app.inject({ method: "POST", url: `/api/event-triggers/${trigId}`, payload: { targetSessionId: "human-plain" } });
  check("(B) trigger UPDATE re-pointing at a human-started plain session -> 400", upd.statusCode === 400);
  check("(B) ...and the stored target is unchanged", db.getEventTrigger(trigId).targetSessionId === "mgr");

  // ===== (C) trigger FIRE path (legacy config inserted directly, bypassing the validator) =====
  const control = new OrchestrationControl();
  const durable = [];
  const svc = new EventTriggerService({
    db, pty, control, resume: async (id) => { resumed.push(id); alive.add(id); }, spawn: async () => ({ id: "x" }),
    isUsageLimited: () => false,
    enqueueDurableNudge: (id, role, text, taskId, o) => { durable.push({ id, text }); },
  });
  const seed = (id, target) => db.insertEventTrigger({ id, eventKind: "worker_report", projectId: null, mode: "wake", targetSessionId: target, agentId: null, enabled: true, lastSeq: db.getMaxEventSeq(), lastFiredAt: null, createdAt: new Date().toISOString() });
  const emit = () => db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr", workerSessionId: null, taskId: null, kind: "worker_report", detail: {} });
  for (const t of db.listEventTriggers()) db.deleteEventTrigger(t.id); // only the seeded legacy ones fire
  seed("legacy-bad", "human-plain");
  emit();
  resumed.length = 0; durable.length = 0; enq.length = 0;
  await svc.tick(new Date());
  check("(C) fire: refused trigger resumed NOTHING", !resumed.includes("human-plain"));
  check("(C) fire: refused trigger enqueued NOTHING", durable.length === 0 && enq.length === 0);
  const refusedEv = db.listEvents("human-plain").filter((e) => e.kind === "wake_target_refused");
  check("(C) fire: a durable wake_target_refused event names the trigger + reason", refusedEv.length === 1 && refusedEv[0].detail.eventTriggerId === "legacy-bad" && refusedEv[0].detail.source === "event-trigger" && /started yourself/.test(refusedEv[0].detail.reason));
  check("(C) fire: no event_trigger_fired record for the non-delivery", db.listEvents("human-plain").every((e) => e.kind !== "event_trigger_fired"));
  // control: role'd and locked-down plain targets still fire
  db.deleteEventTrigger("legacy-bad");
  seed("ok-mgr", "mgr"); seed("ok-plain", "agent-plain");
  emit();
  await svc.tick(new Date());
  check("(C) control: role'd + locked-down plain targets still delivered", durable.some((d) => d.id === "mgr") && durable.some((d) => d.id === "agent-plain"));

  // ===== (D) webhook FIRE path (legacy endpoint inserted directly, bypassing the validator) =====
  const legacyHook = createWebhookEndpoint(db, { name: "Legacy", sourceType: "generic", secret: "legacy-secret-1", mode: "wake", targetSessionId: "human-plain", agentId: null });
  resumed.length = 0; enq.length = 0;
  const s1 = signGeneric("legacy-secret-1", '{"a":1}', "d-1");
  const r1 = await app.inject({ method: "POST", url: `/hooks/${legacyHook.path}`, payload: s1.payload, headers: s1.headers });
  await settle();
  check("(D) fire: the endpoint request itself is accepted (authentic, deduped) -> 200", r1.statusCode === 200);
  check("(D) fire: refused webhook resumed NOTHING and enqueued NOTHING", !resumed.includes("human-plain") && enq.filter((e) => e.id === "human-plain").length === 0);
  const whEv = db.listEvents("human-plain").filter((e) => e.kind === "wake_target_refused" && e.detail.source === "webhook");
  check("(D) fire: a durable wake_target_refused event names the endpoint + reason", whEv.length === 1 && whEv[0].detail.endpointId === legacyHook.id && /started yourself/.test(whEv[0].detail.reason));
  check("(D) fire: lastFiredAt NOT stamped for a refused delivery", !db.getWebhookEndpointByPath(legacyHook.path).lastFiredAt);
  const okHook = createWebhookEndpoint(db, { name: "Ok", sourceType: "generic", secret: "ok-secret-123", mode: "wake", targetSessionId: "mgr", agentId: null });
  const s2 = signGeneric("ok-secret-123", '{"a":2}', "d-2");
  const r2 = await app.inject({ method: "POST", url: `/hooks/${okHook.path}`, payload: s2.payload, headers: s2.headers });
  await settle();
  check("(D) control: a role'd wake target still delivers", r2.statusCode === 200 && enq.some((e) => e.id === "mgr"));
  // ===== (E) poll jobs: validator + fire path =====
  mkSess("mgr2", "manager", false);
  const conn = db.createConnection({ name: "gh", host: "api.github.com", authScheme: "bearer", secretBlob: "irrelevant-ciphertext" });
  const pollBody = (target, extra = {}) => ({ connectionId: conn.id, path: "/n", intervalMs: MIN_POLL_INTERVAL_MS, mode: "wake", sessionId: target, ...extra });
  const pHuman = await app.inject({ method: "POST", url: "/api/poll-jobs", payload: pollBody("human-plain") });
  check("(E) poll-job create targeting a human-started plain session -> 400 with the message", pHuman.statusCode === 400 && /can't drive a session you started yourself/.test(pHuman.body));
  check("(E) ...and wrote no poll job", db.listPollJobs().length === 0);
  const pOk = await app.inject({ method: "POST", url: "/api/poll-jobs", payload: pollBody("mgr") });
  const pLocked = await app.inject({ method: "POST", url: "/api/poll-jobs", payload: pollBody("agent-plain") });
  check("(E) role'd and locked-down plain targets still create (201)", pOk.statusCode === 201 && pLocked.statusCode === 201);
  const pUpd = await app.inject({ method: "POST", url: `/api/poll-jobs/${pOk.json().id}`, payload: { sessionId: "human-plain" } });
  check("(E) poll-job UPDATE re-pointing at a human-started plain session -> 400, target unchanged", pUpd.statusCode === 400 && db.getPollJob(pOk.json().id).sessionId === "mgr");
  for (const j of db.listPollJobs()) db.deletePollJob(j.id);

  const seedJob = (id, sessionId, over = {}) => db.insertPollJob({
    id, connectionId: conn.id, path: "/n", method: "GET", intervalMs: MIN_POLL_INTERVAL_MS,
    nextPollAt: new Date(Date.now() - 60_000).toISOString(), lastPolledAt: now, itemsPath: "items", idPath: "id",
    cursorJson: JSON.stringify(["n0"]), mode: "wake", sessionId, agentId: null,
    enabled: true, consecutiveFailures: 0, lastError: null, createdAt: now, ...over,
  });
  // disable-only PATCH on a legacy refused job still lands; re-enabling it is refused
  seedJob("legacy-poll-patch", "human-plain");
  const dis = await app.inject({ method: "POST", url: "/api/poll-jobs/legacy-poll-patch", payload: { enabled: false } });
  check("(E) a PATCH that only disables a legacy refused job still lands (200, now disabled)", dis.statusCode === 200 && db.getPollJob("legacy-poll-patch").enabled === false);
  const ren = await app.inject({ method: "POST", url: "/api/poll-jobs/legacy-poll-patch", payload: { enabled: true } });
  check("(E) ...but re-enabling it is refused (400)", ren.statusCode === 400);
  db.deletePollJob("legacy-poll-patch");

  let fetches = 0;
  const request = async () => { fetches++; return { ok: true, status: 200, headers: {}, body: JSON.stringify({ items: [{ id: "n0" }, { id: "n1" }] }) }; };
  const pollSvc = new PollService({
    db, pty, control: new OrchestrationControl(), resume: async (id) => { resumed.push(id); alive.add(id); }, spawn: async () => ({ id: "x" }), request,
    enqueueDurable: (id, t, c) => { enq.push({ id, t, k: c.kind }); },
    enqueueDurableNudge: (id, _r, t) => { durable.push({ id, text: t }); },
    isUsageLimited: () => false,
  });
  seedJob("legacy-poll", "human-plain");
  resumed.length = 0; durable.length = 0; enq.length = 0; fetches = 0;
  await pollSvc.tick(new Date());
  check("(E) fire: refused poll job did NO fetch, resumed nothing, enqueued nothing", fetches === 0 && !resumed.includes("human-plain") && durable.length === 0 && enq.length === 0);
  const pEv = db.listEvents("human-plain").filter((e) => e.kind === "wake_target_refused" && e.detail.source === "poll");
  check("(E) fire: durable wake_target_refused names the poll job + reason", pEv.length === 1 && pEv[0].detail.pollJobId === "legacy-poll" && /started yourself/.test(pEv[0].detail.reason));
  check("(E) fire: the job is disabled (no per-tick re-fetch / re-file)", db.getPollJob("legacy-poll").enabled === false);
  check("(E) fire: no poll_fired for the non-delivery", db.listEvents("human-plain").every((e) => e.kind !== "poll_fired"));
  // mid-fetch reparent onto a human-started session: fire()'s own re-read check
  seedJob("race-poll", "mgr2");
  const racePoll = new PollService({
    db, pty, control: new OrchestrationControl(), resume: async (id) => { resumed.push(id); }, spawn: async () => ({ id: "x" }),
    request: async () => { db.reparentPollJobTargets("mgr2", "human-plain"); return { ok: true, status: 200, headers: {}, body: JSON.stringify({ items: [{ id: "n0" }, { id: "n1" }] }) }; },
    enqueueDurable: (id, t, c) => { enq.push({ id, t, k: c.kind }); },
    enqueueDurableNudge: (id, _r, t) => { durable.push({ id, text: t }); },
    isUsageLimited: () => false,
  });
  durable.length = 0; enq.length = 0;
  await racePoll.tick(new Date());
  check("(E) fire: a mid-fetch reparent onto a human-started session is refused inside fire() (nothing enqueued, job disabled, event filed)", durable.length === 0 && enq.length === 0 && db.getPollJob("race-poll").enabled === false && db.listEvents("human-plain").filter((e) => e.kind === "wake_target_refused" && e.detail.pollJobId === "race-poll").length === 1);
  // control
  seedJob("ok-poll", "mgr");
  durable.length = 0;
  await pollSvc.tick(new Date());
  check("(E) control: a role'd poll target still delivers", durable.some((d) => d.id === "mgr"));
} catch (e) {
  console.error(e); failures++;
} finally {
  try { db?.close?.(); } catch { /* ignore */ }
  try { cleanupPathSync(tmpHome); } catch { /* ignore */ }
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

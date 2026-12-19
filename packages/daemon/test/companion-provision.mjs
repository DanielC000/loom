import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
const NO_SEALED_ROWS = { hasSealedSecretRows: () => false }; // card 6ad95cfe: encryptSecret's required sealed-row probe (these fixtures do not exercise the mint guard)
// Loom Companion — the one-shot human-only PROVISION endpoint (card cbc9fa68): POST /api/companion/provision.
// Fully hermetic: a REAL Db on a temp LOOM_HOME + the REAL envelope key file, the REAL SessionService driven
// against a FAKE pty (PtyHost.createPty() seam — NO real claude), the REAL CompanionController with an INJECTED
// faithful gateway builder (registers the Telegram adapter ONLY when a token exists, mirroring the real
// factory) + an INJECTED heartbeat builder, and the REAL buildServer (app.inject). NO network, NO real claude,
// NO daemon. Proves the card DoD:
//   1. DEFAULT provision (NO token) → spawns a session + a config row (provisioned) + the in-app binding, arms
//      the in-app gateway but NO Telegram adapter, and returns the masked companion (tokenConfigured:false).
//   2. Provision WITH botToken+allowedChatId → ALSO writes the Telegram dm binding + arms the Telegram adapter;
//      the token is stored ENCRYPTED and the response masks to the last-4.
//   3. ROLLBACK: a post-spawn write failure tears the spawned session DOWN (no orphan session/config/binding).
//   4. Provenance: the provision sets provisioned:true; deleting the companion RETIRES a provisioned session
//      but NOT a manually-bound (provisioned:false) pre-existing session.
//   5. MULTI-COMPANION (the old single-companion pre-spawn 409 is GONE): provisioning a 2nd companion while
//      one is already enabled now SUCCEEDS — a distinct session spawns and arms its OWN gateway concurrently.
//   8. Card 5dff8d08: the default-agent resolution (no explicit agentId) resolves the reserved "Platform"
//      setup home via the stable marker (resolveSetupHome), not a raw name lookup — a human rename of the
//      home (PATCH /api/projects/:id) must not break the default-Companion-rig provision path.
//   7. Card a8480338 fix round (Code Review MINOR 2): a companion PROVISIONED over this REST route sets
//      bindingsSeeded:true at write time (never through factory.ts's bootstrap-seed path) — proven both as
//      a direct row read, AND end to end: revoke the Telegram binding, rebuild the gateway through the REAL
//      createCompanionGateway (not the test's injected gateway builder), and it must NOT re-seed.
//   6i. Card a06650d2 fix round: the agent-surface connections/capabilities/vaultWrite field check must
//      NEVER reach this human-only REST route's auto-clone (cloneAgentCore → createAgentCore) — a 2nd
//      provision still SUCCEEDS even after the bundled Companion profile is granted capabilities+
//      connections (a supported live-upgrade flow).
// Run: 1) build (turbo builds shared first), 2) node test/companion-provision.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// --- Hermetic LOOM_HOME + sandboxed HOME. Set BEFORE importing dist (paths.ts reads LOOM_HOME at import). ---
const tmpHome = path.join(os.tmpdir(), `loom-companion-provision-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
for (const k of Object.keys(process.env)) if (k.startsWith("LOOM_COMPANION_")) delete process.env[k];

import { requireHermeticEnv } from "./_guard.mjs";
import { cleanupPathSync } from "./_tmp-fixture.mjs";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { CompanionController } = await import("../dist/companion/controller.js");
const { ChatGateway } = await import("../dist/companion/chat-gateway.js");
const { createCompanionGateway } = await import("../dist/companion/factory.js");
const { resolveAllEnabledConfigs } = await import("../dist/companion/store.js");
const { InAppChannel, IN_APP_CHANNEL } = await import("../dist/companion/in-app.js");
const { decryptSecret, encryptSecret } = await import("../dist/keys/envelope.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { SETUP_PROJECT_NAME, COMPANION_AGENT_NAME, seedSetupHome } = await import("../dist/setup/seed.js");

const TELEGRAM = "telegram";
const TOKEN = "8111111111:AAprovision-token-secret";

// A real temp git repo backs the reserved home project (a spawn reads settings from cwd — mirror assistant-role).
const repo = path.join(os.tmpdir(), `loom-provision-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# provision test\n");
execSync(`git init -q && git -c user.email=a@loom -c user.name=a add . && git -c user.email=a@loom -c user.name=a commit -q -m init`, { cwd: repo });

// A fake ChannelAdapter that records lifecycle + sends (no network).
function makeFakeAdapter(name) {
  const a = { name, maxMessageLength: name === TELEGRAM ? 4096 : undefined, started: 0, stopped: 0, sent: [],
    start() { a.started++; }, async stop() { a.stopped++; }, async send(chatId, text) { a.sent.push({ chatId, text }); } };
  return a;
}

// A FAITHFUL gateway builder: a REAL ChatGateway over the DURABLE bindings, an in-app adapter ALWAYS, and a
// Telegram adapter ONLY when cfg.botToken exists — exactly the token guard the real createCompanionGateway
// applies. Records every build so the test can assert which adapters were armed.
function makeGatewayBuilder(submitSpy) {
  const built = [];
  const builder = (cfg, submitTurn, db) => {
    const inApp = makeFakeAdapter(IN_APP_CHANNEL);
    const telegram = cfg.botToken ? makeFakeAdapter(TELEGRAM) : null;
    const bindings = db.listCompanionBindings();
    const gw = new ChatGateway(submitTurn ?? submitSpy, bindings.map((b) => ({ sessionId: b.sessionId, channel: b.channel, chatId: b.chatId, scope: b.scope })));
    gw.registerAdapter(inApp);
    if (telegram) gw.registerAdapter(telegram);
    built.push({ cfg, gw, inApp, telegram });
    return gw;
  };
  return { built, builder };
}

function makeHeartbeatBuilder() {
  const built = [];
  const builder = (cfg) => { const h = { cfg, started: 0, stopped: 0, start() { h.started++; }, stop() { h.stopped++; } }; built.push(h); return h; };
  return { built, builder };
}

// The fake-pty PtyHost that captures every SpawnOpts via the createPty() seam (mirrors assistant-role.mjs).
class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.capture = []; }
  createPty(opts) {
    this.capture.push(opts);
    return super.createPty(opts);
  }
}

// Build a full rig on its OWN Db file: reserved "Platform" home + a Companion (assistant) rig, the REAL
// SessionService over a fake pty, the REAL controller (faithful builders), and the REAL buildServer. startNew /
// stopSession are wrapped to record spawns + retires. Returns everything the assertions need.
async function makeRig(name) {
  const db = new Db(path.join(tmpHome, name));
  const now = new Date().toISOString();
  // Reserved "Platform" home + the bundled "Companion" assistant rig, so the no-agentId default resolves.
  const home = { id: randomUUID(), name: SETUP_PROJECT_NAME, repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: true };
  db.insertProject(home);
  const profId = randomUUID();
  db.insertProfile({ id: profId, name: "Companion", role: "assistant", description: "the standing companion rig", allowDelta: [], skills: null, model: null, icon: "💬" });
  const companionAgentId = randomUUID();
  db.insertAgent({ id: companionAgentId, projectId: home.id, name: COMPANION_AGENT_NAME, startupPrompt: "COMPANION_PERSONA", position: 0, profileId: profId });
  db.setMeta("setup.companionAgentId", companionAgentId); // card de790214: the provision lookup resolves by the id marker, as boot stamps it

  const events = {
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onBusy(id, busy) { db.setBusy(id, busy); },
    onContextStats() {}, onRateLimited() {},
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  };
  const host = new SeamHost(events);
  const svc = new SessionService(db, host, new OrchestrationControl());

  const spawned = [];
  const realStart = svc.startNew.bind(svc);
  svc.startNew = (agentId, opts) => { const s = realStart(agentId, opts); spawned.push(s.id); return s; };
  const stopped = [];
  const realStop = svc.stopSession.bind(svc);
  svc.stopSession = (id, mode) => { stopped.push({ id, mode }); return realStop(id, mode); };

  const submitSpy = () => ({ delivered: true });
  const gw = makeGatewayBuilder(submitSpy);
  const hb = makeHeartbeatBuilder();
  const hooks = { companionSessionIds: new Set() };
  const controller = new CompanionController({
    db, submitTurn: submitSpy,
    pty: { isAlive: () => true, enqueueStdin: () => ({ delivered: true }), getPending: () => [] },
    hooks, env: {}, inApp: new InAppChannel(),
    buildGateway: gw.builder, buildHeartbeat: hb.builder,
  });
  await controller.startInitial(null); // OFF at boot

  const stub = {};
  const app = await buildServer({ db, pty: host, sessions: svc, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub, companion: controller, requestShutdown: () => {} });
  return { db, svc, host, controller, gw, hb, hooks, app, spawned, stopped, companionAgentId };
}

const rigs = [];
try {
  // ============ Part 1 — DEFAULT provision (NO token) ⇒ in-app-only companion ============
  {
    const rig = await makeRig("p1.db"); rigs.push(rig);
    const res = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    const body = JSON.parse(res.payload);
    check("default: → 201", res.statusCode === 201);
    check("default: spawned exactly one session on the default Companion rig", rig.spawned.length === 1 && rig.host.capture.length === 1);
    const sid = rig.spawned[0];
    check("default: the spawned session is an assistant (default rig), persisted live", rig.db.getSession(sid)?.role === "assistant" && rig.db.getSession(sid)?.processState === "live");
    check("default: response session id is the NEW spawned session", body.sessionId === sid);

    const row = rig.db.getCompanionConfig(sid);
    check("default: a config row is bound to the new session, marked provisioned", !!row && row.provisioned === true && row.enabled === true);
    check("default: NO token stored (empty blob) — in-app-only", row.botTokenBlob === "");
    check("default: config channel is in-app (no telegram transport)", row.channel === IN_APP_CHANNEL);

    const binds = rig.db.listCompanionBindings();
    const inAppBind = binds.find((b) => b.channel === IN_APP_CHANNEL);
    check("default: the in-app binding is auto-provisioned { sessionId, in-app, chatId==sessionId, dm }",
      !!inAppBind && inAppBind.sessionId === sid && inAppBind.chatId === sid && inAppBind.scope === "dm");
    check("default: NO Telegram binding written (in-app-only)", !binds.some((b) => b.channel === TELEGRAM));

    check("default: the in-app gateway is armed (running), gate points at the session", rig.controller.snapshot().running === true && rig.hooks.companionSessionIds.has(sid));
    check("default: exactly one gateway built, in-app adapter started, NO Telegram adapter", rig.gw.built.length === 1 && rig.gw.built[0].telegram === null && rig.gw.built[0].inApp.started === 1);

    check("default: masked response — configured, tokenConfigured:false, empty last-4, provisioned", body.configured === true && body.tokenConfigured === false && body.tokenLast4 === "" && body.provisioned === true);
    check("default: masked response never carries a plaintext/blob token", !JSON.stringify(body).includes("botToken") && !JSON.stringify(body).includes("v1:"));
  }

  // ============ Part 2 — provision WITH botToken + allowedChatId ⇒ Telegram ALSO wired ============
  {
    const rig = await makeRig("p2.db"); rigs.push(rig);
    const res = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: TOKEN, allowedChatId: "970970001", cadence: 360 } });
    const body = JSON.parse(res.payload);
    check("telegram: → 201", res.statusCode === 201);
    const sid = rig.spawned[0];

    const row = rig.db.getCompanionConfig(sid);
    check("telegram: token stored ENCRYPTED at rest (v1 envelope)", !!row && row.botTokenBlob.startsWith("v1:"));
    check("telegram: the stored blob decrypts internally back to the exact token", decryptSecret(row.botTokenBlob) === TOKEN);
    check("telegram: config row provisioned + enabled + telegram channel", row.provisioned === true && row.enabled === true && row.channel === TELEGRAM);

    // MULTI-CHANNEL (companion_bindings keyed on (session_id, channel)): a Telegram companion is reachable
    // over Telegram AND the in-app cockpit at once, so provision-with-token writes BOTH bindings — the
    // in-app one is NOT clobbered by the Telegram write.
    const binds = rig.db.listCompanionBindings().filter((b) => b.sessionId === sid);
    check("telegram: the session has BOTH bindings (in-app + telegram)", binds.length === 2);
    const tgBind = binds.find((b) => b.channel === TELEGRAM);
    const inAppBind = binds.find((b) => b.channel === IN_APP_CHANNEL);
    check("telegram: the Telegram dm binding is written { telegram, 970970001, dm }", !!tgBind && tgBind.chatId === "970970001" && tgBind.scope === "dm");
    check("telegram: the in-app binding coexists (not clobbered) { in-app, chatId==sessionId, dm }", !!inAppBind && inAppBind.chatId === sid && inAppBind.scope === "dm");

    check("telegram: the Telegram adapter is ARMED (started)", rig.gw.built.length === 1 && rig.gw.built[0].telegram && rig.gw.built[0].telegram.started === 1);
    check("telegram: heartbeat armed (cadence>0)", rig.hb.built.length === 1 && rig.hb.built[0].started === 1);
    check("telegram: masked response — tokenConfigured:true, last-4 of the token, provisioned", body.tokenConfigured === true && body.tokenLast4 === TOKEN.slice(-4) && body.provisioned === true);
    check("telegram: masked response never carries the plaintext token", !JSON.stringify(body).includes(TOKEN));
  }

  // ============ Part 3 — ROLLBACK on a post-spawn write failure (no orphan) ============
  {
    const rig = await makeRig("p3.db"); rigs.push(rig);
    // Inject a failure AFTER the config write (the in-app binding write throws), so the spawn + config are
    // already in flight and the rollback must clean BOTH plus the session.
    rig.db.upsertCompanionBinding = () => { throw new Error("injected binding-write failure"); };
    const res = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("rollback: → 500 (provision failed)", res.statusCode === 500);
    check("rollback: a session WAS spawned (there is something to roll back)", rig.spawned.length === 1);
    const sid = rig.spawned[0];
    check("rollback: the spawned session was hard-stopped (retired)", rig.stopped.some((s) => s.id === sid && s.mode === "hard"));
    check("rollback: NO orphan session row survives", rig.db.getSession(sid) === undefined);
    check("rollback: NO orphan config row survives", rig.db.getCompanionConfig(sid) === undefined);
    check("rollback: NO orphan binding survives for the session", !rig.db.listCompanionBindings().some((b) => b.sessionId === sid));
    check("rollback: the live companion is OFF (reconciled to the rolled-back DB)", rig.controller.snapshot().running === false && rig.hooks.companionSessionIds.size === 0);
  }

  // ============ Part 4 — provenance-scoped teardown on delete ============
  {
    const rig = await makeRig("p4.db"); rigs.push(rig);
    // (4a) a PROVISIONED companion → delete RETIRES its session.
    const prov = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    const provSid = JSON.parse(prov.payload).sessionId;
    check("provenance(4a): provisioned companion created + session live", rig.db.getSession(provSid)?.processState === "live" && rig.db.getCompanionConfig(provSid)?.provisioned === true);
    rig.stopped.length = 0;
    const del = await rig.app.inject({ method: "DELETE", url: `/api/companion/config/${provSid}` });
    const delBody = JSON.parse(del.payload);
    check("provenance(4a): delete → 200, retiredSession:true", del.statusCode === 200 && delBody.retiredSession === true);
    check("provenance(4a): the provisioned session was RETIRED (graceful stop)", rig.stopped.some((s) => s.id === provSid && s.mode === "graceful"));
    check("provenance(4a): the config row is gone (cascade delete)", rig.db.getCompanionConfig(provSid) === undefined);

    // (4b) a MANUALLY-bound pre-existing session (provisioned:false) → delete does NOT retire it.
    const manualSid = rig.svc.startNew(rig.companionAgentId).id; // a real, human-owned session
    rig.db.upsertCompanionConfig({ sessionId: manualSid, botTokenBlob: encryptSecret(TOKEN, NO_SEALED_ROWS), channel: TELEGRAM, allowedChatId: "chat-m", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true }); // no `provisioned` ⇒ false
    check("provenance(4b): the manual config row is provisioned:false", rig.db.getCompanionConfig(manualSid)?.provisioned === false);
    rig.stopped.length = 0;
    const delM = await rig.app.inject({ method: "DELETE", url: `/api/companion/config/${manualSid}` });
    const delMBody = JSON.parse(delM.payload);
    check("provenance(4b): delete → 200, retiredSession:false", delM.statusCode === 200 && delMBody.retiredSession === false);
    check("provenance(4b): the pre-existing session was NOT retired", !rig.stopped.some((s) => s.id === manualSid));
    check("provenance(4b): the pre-existing session row still exists (outlives the config)", !!rig.db.getSession(manualSid));
    check("provenance(4b): its config row IS gone (delete still unarms the companion)", rig.db.getCompanionConfig(manualSid) === undefined);
  }

  // ============ Part 6 — fail-closed pre-spawn guards ============
  // (6a) MULTI-COMPANION, now AUTO-NEW-AGENT (card e6f68bc4, option A): provisioning a 2nd companion while
  // one is already enabled SUCCEEDS, but instead of racing a duplicate session onto the SAME agent as the
  // first, it CLONES a fresh agent from the bundled default and binds the 2nd companion to THAT — a
  // genuinely distinct persona, not a duplicate.
  {
    const rig = await makeRig("p6a.db"); rigs.push(rig);
    const agentsBefore = rig.db.listAgents(rig.db.getReservedProjectByName(SETUP_PROJECT_NAME).id).length;
    const first = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { name: "Aria" } });
    check("multi(6a): first provision succeeds", first.statusCode === 201 && rig.spawned.length === 1);
    const firstSid = JSON.parse(first.payload).sessionId;
    check("multi(6a): the FIRST companion binds the bundled default agent directly (no clone, backward-compat)", rig.db.getSession(firstSid)?.agentId === rig.companionAgentId);
    const second = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { name: "Nova" } });
    check("multi(6a): a 2nd provision while one is enabled now SUCCEEDS (201, no 409)", second.statusCode === 201);
    const secondSid = JSON.parse(second.payload).sessionId;
    check("multi(6a): a 2nd DISTINCT session was spawned", rig.spawned.length === 2 && secondSid !== firstSid);
    const firstAgentId = rig.db.getSession(firstSid)?.agentId;
    const secondAgentId = rig.db.getSession(secondSid)?.agentId;
    check("multi(6a): the 2nd companion is bound to a DISTINCT agent (cloned, not the busy default)", !!secondAgentId && secondAgentId !== firstAgentId);
    check("multi(6a): the 2nd companion's agent is NOT the bundled default (a real clone, not a re-bind)", secondAgentId !== rig.companionAgentId);
    const home = rig.db.getReservedProjectByName(SETUP_PROJECT_NAME);
    const clonedAgent = rig.db.getAgent(secondAgentId);
    check("multi(6a): the clone lives in the SAME (setup) home project", clonedAgent?.projectId === home.id);
    check("multi(6a): the clone carries the assistant profile through (least-priv, unchanged)", clonedAgent?.profileId === rig.db.getAgent(rig.companionAgentId)?.profileId);
    check("multi(6a): exactly ONE new agent was minted (the clone)", rig.db.listAgents(home.id).length === agentsBefore + 1);
    check("multi(6a): BOTH configs are enabled in the DB", rig.db.getCompanionConfig(firstSid)?.enabled === true && rig.db.getCompanionConfig(secondSid)?.enabled === true);
    check("multi(6a): BOTH sessions are armed in the live chat_reply gate concurrently", rig.hooks.companionSessionIds.has(firstSid) && rig.hooks.companionSessionIds.has(secondSid));
    check("multi(6a): the controller shows both live", rig.controller.liveSessionIds().sort().join(",") === [firstSid, secondSid].sort().join(","));
  }
  // (6e) SAME-AGENT GUARD (backstop): an EXPLICIT agentId that already has a live enabled companion is
  // REJECTED (409) rather than silently spawning a 2nd session that would duplicate it — no session spawned.
  {
    const rig = await makeRig("p6e.db"); rigs.push(rig);
    const first = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("guard(6e): first (default) provision succeeds", first.statusCode === 201 && rig.spawned.length === 1);
    const dup = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { agentId: rig.companionAgentId } });
    check("guard(6e): an explicit agentId colliding with a live enabled companion → 409", dup.statusCode === 409 && /already has a live enabled companion/.test(JSON.parse(dup.payload).error));
    check("guard(6e): NO session spawned for the rejected collision", rig.spawned.length === 1);
    // A companion that later DISABLES its config frees the agent up for an explicit re-bind.
    await rig.app.inject({ method: "PUT", url: `/api/companion/config/${JSON.parse(first.payload).sessionId}`, payload: { enabled: false } });
    const rebind = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { agentId: rig.companionAgentId } });
    check("guard(6e): once the first companion is DISABLED, the same agent can be re-bound explicitly", rebind.statusCode === 201);
  }
  // (6f) LEAST-PRIVILEGE on the auto-clone path: if the bundled default's profile is (hypothetically)
  // elevated to platform/auditor AFTER its first companion is already live, a 2nd provision that would
  // otherwise auto-clone from it must never mint an agent off that elevated source. In practice GUARD 3
  // (assistant-role rig, above) catches this FIRST and more broadly — it checks the role of the pending
  // clone's SOURCE agent (equivalent to checking the eventual clone's, since profileId carries over
  // VERBATIM) before the clone is ever minted, so it never reaches cloneAgentCore's own elevation guard
  // (clonedProfileRoleError) here. That guard stays load-bearing as a backstop for its OTHER caller, the
  // Platform Lead's agent_clone tool (no equivalent role precondition there) — exercised directly in
  // platform-agent-clone.mjs. Either way: no new agent, no new session.
  {
    const rig = await makeRig("p6f.db"); rigs.push(rig);
    const first = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("guard(6f): first (assistant-role) provision succeeds", first.statusCode === 201 && rig.spawned.length === 1);
    const home = rig.db.getReservedProjectByName(SETUP_PROJECT_NAME);
    const agentsBefore = rig.db.listAgents(home.id).length;
    const companionAgent = rig.db.getAgent(rig.companionAgentId);
    rig.db.updateProfile(companionAgent.profileId, { role: "platform" }); // simulate an elevated rig
    const second = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("guard(6f): the auto-clone is REJECTED (400, GUARD 3) rather than cloning an elevated rig", second.statusCode === 400 && /assistant-role/.test(JSON.parse(second.payload).error));
    check("guard(6f): NO new agent was minted", rig.db.listAgents(home.id).length === agentsBefore);
    check("guard(6f): NO 2nd session was spawned", rig.spawned.length === 1);
  }
  // (6g) NO ORPHAN AGENT LEAK (blocker fix): the auto-clone is DEFERRED until every pre-spawn guard has
  // passed, so a 2nd-companion attempt that WOULD clone (collision on the default) but is then rejected by
  // a LATER guard must reject WITHOUT ever minting the agent — proving the fix for the "clone happens
  // during agentId resolution, before GUARD 2/4 run, and nothing on their reject paths deletes it" leak.
  {
    const rig = await makeRig("p6g.db"); rigs.push(rig);
    const home = rig.db.getReservedProjectByName(SETUP_PROJECT_NAME);
    const first = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("noleak(6g-i): first (default) provision succeeds", first.statusCode === 201 && rig.spawned.length === 1);
    const agentsBefore = rig.db.listAgents(home.id).length;
    // GUARD 2 (chatId required with token) rejects a would-be-cloned 2nd companion — no agent leaked.
    const g2 = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: TOKEN } });
    check("noleak(6g-i): the auto-clone path still enforces GUARD 2 (400)", g2.statusCode === 400 && /allowedChatId is required/.test(JSON.parse(g2.payload).error));
    check("noleak(6g-i): NO agent leaked on the rejected attempt", rig.db.listAgents(home.id).length === agentsBefore);
    check("noleak(6g-i): NO session spawned either", rig.spawned.length === 1);
  }
  {
    const rig = await makeRig("p6g2.db"); rigs.push(rig);
    const home = rig.db.getReservedProjectByName(SETUP_PROJECT_NAME);
    const first = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: TOKEN, allowedChatId: "970970002" } });
    check("noleak(6g-ii): first (default, telegram) provision succeeds", first.statusCode === 201 && rig.spawned.length === 1);
    const agentsBefore = rig.db.listAgents(home.id).length;
    // GUARD 4 (token collision) rejects a would-be-cloned 2nd companion — no agent leaked.
    const g4 = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: TOKEN, allowedChatId: "970970003" } });
    check("noleak(6g-ii): the auto-clone path still enforces GUARD 4 (409)", g4.statusCode === 409 && /already used by another enabled companion/.test(JSON.parse(g4.payload).error));
    check("noleak(6g-ii): NO agent leaked on the rejected attempt", rig.db.listAgents(home.id).length === agentsBefore);
    check("noleak(6g-ii): NO 2nd session spawned either", rig.spawned.length === 1);
  }
  // (6h) an UNNAMED clone gets a distinguishing label rather than inheriting the bundled rig's bare name
  // verbatim — otherwise every unnamed companion would be indistinguishable in the picker.
  {
    const rig = await makeRig("p6h.db"); rigs.push(rig);
    const first = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("label(6h): first (unnamed) provision succeeds", first.statusCode === 201);
    const second = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("label(6h): second (unnamed, cloned) provision succeeds", second.statusCode === 201);
    const secondSid = JSON.parse(second.payload).sessionId;
    const secondAgent = rig.db.getAgent(rig.db.getSession(secondSid).agentId);
    check("label(6h): the unnamed clone gets a label DISTINCT from the bundled default's bare name",
      secondAgent.name !== COMPANION_AGENT_NAME && secondAgent.name.startsWith(COMPANION_AGENT_NAME));
  }
  // (6j) card 46d1faa5: through the REAL route, an UNNAMED clone whose would-be count label ("Companion 3":
  // one existing agent after a 2nd is added, so count+1 = 3) is already taken walks to the next free suffix;
  // an EXPLICIT name that collides is a 409 (a name conflict) and mints/spawns nothing.
  {
    const rig = await makeRig("p6j.db"); rigs.push(rig);
    const homeId = rig.db.getAgent(rig.companionAgentId).projectId;
    // The 1st provision takes the bundled rig itself; only later ones are clones.
    const base = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("collide(6j): the first (bundled-rig) provision succeeds", base.statusCode === 201);
    rig.db.insertAgent({ id: randomUUID(), projectId: homeId, name: `${COMPANION_AGENT_NAME} 3`, startupPrompt: "", position: 1, profileId: rig.db.getAgent(rig.companionAgentId).profileId });
    const agentsBefore = rig.db.listAgents(homeId).length; // 2 → unnamed clone's would-be label is "Companion 3"
    const unnamed = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("collide(6j): an unnamed provision whose would-be label is taken still succeeds (201)", unnamed.statusCode === 201);
    const unnamedAgent = rig.db.getAgent(rig.db.getSession(JSON.parse(unnamed.payload).sessionId).agentId);
    check("collide(6j): it got the NEXT free suffix (\"Companion 4\"), not the taken \"Companion 3\"", unnamedAgent.name === `${COMPANION_AGENT_NAME} 4`);
    const spawnedBefore = rig.spawned.length;
    const explicit = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { name: `${COMPANION_AGENT_NAME} 3` } });
    check("collide(6j): an explicit colliding given name → 409 (name conflict, not 403)", explicit.statusCode === 409);
    check("collide(6j): the 409 mints no agent and spawns no session",
      rig.db.listAgents(homeId).length === agentsBefore + 1 && rig.spawned.length === spawnedBefore);
  }
  // (6i) card a06650d2 fix round: the owner GRANTS the bundled Companion profile capabilities+connections
  // (a supported live-upgrade flow — see companion-live-upgrade.mjs ~176, a direct db.updateProfile write
  // mirroring what a human-only REST PATCH /api/profiles would persist). Provisioning a 2nd companion (the
  // auto-clone path: cloneAgentCore → createAgentCore) must still SUCCEED — the field check (connections/
  // capabilities/vaultWrite) is an AGENT-SURFACE rule and must never reach this human-only REST route (the
  // bug: it used to 403 here, since the check lived inside the shared clone-core).
  {
    const rig = await makeRig("p6i.db"); rigs.push(rig);
    const first = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("fieldcheck(6i): first (default) provision succeeds", first.statusCode === 201 && rig.spawned.length === 1);
    const companionAgent = rig.db.getAgent(rig.companionAgentId);
    // @decision afe1bc90 — capabilities/connections are AGENT-row grants now (the profile keeps vaultWrite,
    // the one profile-side field of this trio), so the owner's grant lands on the companion AGENT.
    rig.db.updateProfile(companionAgent.profileId, { vaultWrite: true });
    rig.db.updateAgent(companionAgent.id, { capabilities: [{ slug: "acme-tool" }], connections: ["connX"] });
    check("fieldcheck(6i): the Companion agent now carries capabilities+connections (and its profile vaultWrite)",
      rig.db.getAgent(companionAgent.id).capabilities.length > 0 && rig.db.getAgent(companionAgent.id).connections.length > 0 &&
      rig.db.getProfile(companionAgent.profileId).vaultWrite === true);
    const second = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("fieldcheck(6i): a 2nd provision (auto-clone) SUCCEEDS even though the source profile carries capabilities+connections (201, not 403)",
      second.statusCode === 201);
    const secondSid = JSON.parse(second.payload).sessionId;
    check("fieldcheck(6i): a 2nd DISTINCT session was spawned", rig.spawned.length === 2 && secondSid !== first && !!secondSid);
  }
  // (6b) botToken without allowedChatId → 400 (a token with nowhere to reach).
  {
    const rig = await makeRig("p6b.db"); rigs.push(rig);
    const res = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: TOKEN } });
    check("guard(6b): botToken without allowedChatId → 400", res.statusCode === 400 && /allowedChatId is required/.test(JSON.parse(res.payload).error));
    check("guard(6b): NO session spawned on the rejected provision", rig.spawned.length === 0);
  }
  // (6c) a non-assistant rig → 400 (chat_reply is gated on role=assistant; a non-assistant rig is broken +
  // a blast-radius escalation for a chat-reachable agent).
  {
    const rig = await makeRig("p6c.db"); rigs.push(rig);
    // Seed a MANAGER-role rig in the same home and try to provision onto it.
    const home = rig.db.getReservedProjectByName(SETUP_PROJECT_NAME);
    const mgrProf = randomUUID();
    rig.db.insertProfile({ id: mgrProf, name: "Orchestrator", role: "manager", description: "", allowDelta: [], skills: null, model: null, icon: null });
    const mgrAgent = randomUUID();
    rig.db.insertAgent({ id: mgrAgent, projectId: home.id, name: "Manager", startupPrompt: "MGR", position: 1, profileId: mgrProf });
    const res = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { agentId: mgrAgent } });
    check("guard(6c): a non-assistant rig → 400", res.statusCode === 400 && /assistant-role/.test(JSON.parse(res.payload).error));
    check("guard(6c): NO session spawned on the rejected provision", rig.spawned.length === 0);
    // And the assistant default rig still provisions fine (guard admits assistant).
    const ok = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("guard(6c): the assistant default rig still provisions (201)", ok.statusCode === 201 && rig.spawned.length === 1);
  }
  // (6d) companion multi-bot-token collision guard: provisioning a 2nd Telegram companion on a token already
  // ARMED by another enabled companion → 409, no session spawned (rejected BEFORE the spawn, so there is
  // nothing to roll back). A DISTINCT token still provisions fine.
  {
    const rig = await makeRig("p6d.db"); rigs.push(rig);
    const first = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: TOKEN, allowedChatId: "970970002" } });
    check("guard(6d): first Telegram provision succeeds", first.statusCode === 201 && rig.spawned.length === 1);
    const collide = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: TOKEN, allowedChatId: "970970003" } });
    check("guard(6d): a 2nd provision on the SAME token → 409", collide.statusCode === 409 && /already used by another enabled companion/.test(JSON.parse(collide.payload).error));
    check("guard(6d): NO session spawned for the rejected collision (nothing to roll back)", rig.spawned.length === 1);
    check("guard(6d): the collision error never leaks the plaintext token", !collide.payload.includes(TOKEN));
    // A DISTINCT token still provisions fine (the guard is token-scoped, not a single-companion 409).
    const TOKEN_OTHER = "8222222222:distinct-second-companion-token";
    const distinct = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: TOKEN_OTHER, allowedChatId: "970970004" } });
    check("guard(6d): a DIFFERENT token still provisions (201) — distinct tokens are never a collision", distinct.statusCode === 201 && rig.spawned.length === 2);
  }

  // ============ Part 5 — the REAL factory applies the SAME token guard (no injected builder) ============
  // Prove createCompanionGateway itself registers the Telegram adapter ONLY when a token exists: a tokenless
  // gateway routes an in-app reply but returns `no-adapter` for a Telegram target (no long-poll constructed).
  {
    const db = new Db(path.join(tmpHome, "p5.db"));
    const inApp = new InAppChannel();
    const sid = "sess-factory";
    // A tokenless in-app companion: an in-app binding + a (card d3f9b4d2: SAME-session, so the factory's
    // own cfg.sessionId-scoped load still picks it up) telegram binding to probe adapter presence.
    db.upsertCompanionBinding({ sessionId: sid, channel: IN_APP_CHANNEL, chatId: sid, scope: "dm" });
    // card 94754bbe: a dm-scope chatId must be numeric (a non-numeric one is refused at this write
    // chokepoint), so this bound route uses a valid numeric chat id rather than a placeholder string.
    db.upsertCompanionBinding({ sessionId: sid, channel: TELEGRAM, chatId: "960960001", scope: "dm" });
    const cfg = { botToken: null, allowedChatId: "", sessionId: sid, chatScope: "dm", homeChannel: IN_APP_CHANNEL, homeChatId: sid, heartbeatIntervalMinutes: 0, heartbeatPrompt: "x" };
    // 5th arg = the per-turn origin resolver (stands in for pty.getActiveTurnOrigin): mutated between calls
    // below so the SAME session's in-flight turn can be made to appear to originate on either of its two
    // bound routes — proving adapter PRESENCE (in-app yes, telegram no), not binding liveness (both are
    // live bindings of this one session either way).
    let currentRoute = { channel: IN_APP_CHANNEL, chatId: sid };
    const originResolver = (s) => (s === sid ? currentRoute : null);
    const gw = createCompanionGateway(cfg, () => ({ delivered: true }), db, inApp, originResolver);
    const inAppOut = await gw.deliverReply(sid, "hi"); // in-app adapter registered ⇒ delivered
    currentRoute = { channel: TELEGRAM, chatId: "960960001" };
    const tgOut = await gw.deliverReply(sid, "hi"); // bound route, but NO telegram adapter (tokenless) ⇒ no-adapter
    check("factory: tokenless gateway registers the in-app adapter (reply delivered)", inAppOut.delivered === true);
    check("factory: tokenless gateway registers NO Telegram adapter (deliver → no-adapter)", tgOut.delivered === false && tgOut.reason === "no-adapter");
    db.close();
  }

  // ============ Part 7 — card a8480338 fix round (MINOR 2): provision sets bindingsSeeded; no re-seed =====
  // Runs the REAL REST provision route (rig.app.inject), then revokes the Telegram binding and rebuilds the
  // gateway through the REAL createCompanionGateway (not Part 1-6's injected faithful-but-not-real builder)
  // — proving the bootstrap-seed guard end to end against the config row this REST route actually wrote.
  {
    const rig = await makeRig("p7.db"); rigs.push(rig);
    const res = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: TOKEN, allowedChatId: "970970099" } });
    check("(7) provision → 201", res.statusCode === 201);
    const sid = JSON.parse(res.payload).sessionId;

    const row = rig.db.getCompanionConfig(sid);
    check("(7) a REST-provisioned companion is marked bindingsSeeded:true at write time (never via the bootstrap-seed path)", row?.bindingsSeeded === true);

    const bindsBefore = rig.db.listCompanionBindings().filter((b) => b.sessionId === sid);
    check("(7 setup) the provisioned session holds its Telegram binding before the revoke", bindsBefore.some((b) => b.channel === TELEGRAM && b.chatId === "970970099"));

    // Owner revokes: delete every binding for this session (mirrors DELETE /api/companion/bindings/:sessionId
    // with no `channel` query param).
    rig.db.deleteCompanionBinding(sid);
    check("(7) zero bindings remain after the revoke", rig.db.listCompanionBindings().filter((b) => b.sessionId === sid).length === 0);

    // Rebuild the gateway exactly like a daemon restart would: resolveAllEnabledConfigs (the REAL, side-
    // effect-free resolver reconcile/boot both use) → createCompanionGateway (the REAL factory, not the
    // test's injected builder).
    const cfgs = resolveAllEnabledConfigs(rig.db, {});
    const cfg = cfgs.find((c) => c.sessionId === sid);
    check("(7 setup) the resolved config carries bindingsSeeded:true through from the row", cfg?.bindingsSeeded === true);
    createCompanionGateway(cfg, () => ({ delivered: true }), rig.db);
    check("(7) THE FIX: rebuilding the gateway after a revoke does NOT re-seed the REST-provisioned binding", rig.db.listCompanionBindings().filter((b) => b.sessionId === sid).length === 0);
  }
  // ============ Part 8 — card 5dff8d08: default-agent resolution survives a human rename ============
  // The home is seeded as SETUP_PROJECT_NAME ("Platform") by makeRig via a raw insertProject (NOT the real
  // seedSetupHome), so — unlike production boot, where seedSetupHome always runs first and stamps the
  // marker before any request can reach gateway/server.ts — this rig's home carries NO marker yet. Run
  // seedSetupHome once to backfill the marker exactly like boot does (it finds the already-inserted home
  // by name and no-ops on agents/checklist — see setup-home.mjs (8) for that backfill behavior in
  // isolation), THEN rename — otherwise this test would exercise a home state production never produces.
  {
    const rig = await makeRig("p8.db"); rigs.push(rig);
    const homeBefore = rig.db.getReservedProjectByName(SETUP_PROJECT_NAME);
    check("(8 setup) the home starts out named SETUP_PROJECT_NAME", !!homeBefore);
    seedSetupHome(rig.db); // backfill the stable marker onto the already-seeded home (mirrors boot order)
    check("(8 setup) backfilling the marker did not add a 2nd agent (still just the Companion rig)",
      rig.db.listAgents(homeBefore.id).length === 1);
    rig.db.updateProject(homeBefore.id, { name: "My Renamed Companion Home" });
    check("(8 setup) the home is genuinely renamed", rig.db.getProject(homeBefore.id)?.name === "My Renamed Companion Home");

    const res = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: {} });
    check("(8) default provision AFTER a home rename → 201 (not 400 'no default Companion rig is available')", res.statusCode === 201);
    check("(8) a session was spawned on the bundled Companion agent despite the rename", rig.spawned.length === 1);
    const sid = rig.spawned[0];
    check("(8) the spawned session is bound to the SAME companion agent", rig.db.getSession(sid)?.agentId === rig.companionAgentId);
  }

  // (9) card 6ad95cfe — a KEY-MISSING host with a sealed row: provision seals the token BEFORE minting a clone
  // or spawning, so the refusal (409 SECRET_KEY_MISSING) leaves nothing to roll back; a config edit is refused
  // the same way and the stored blob is untouched. Neither creates a key file.
  {
    const rig = await makeRig("p9.db"); rigs.push(rig);
    const { SECRET_KEY_PATH } = await import("../dist/paths.js");
    const home = rig.db.getReservedProjectByName(SETUP_PROJECT_NAME);
    const first = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: TOKEN, allowedChatId: "970970009" } });
    check("keymissing(9): setup — a telegram companion provisions (its token is a sealed row)", first.statusCode === 201 && rig.db.hasSealedSecretRows());
    const firstSid = JSON.parse(first.payload).sessionId;
    const savedKey = fs.readFileSync(SECRET_KEY_PATH);
    fs.rmSync(SECRET_KEY_PATH);
    try {
      const agentsBefore = rig.db.listAgents(home.id).length;
      const sessionsBefore = rig.spawned.length;
      const configsBefore = rig.db.listCompanionConfigs().length;
      // A 2nd provision WOULD clone (the default agent already has an enabled companion) and seal a new token.
      const second = await rig.app.inject({ method: "POST", url: "/api/companion/provision", payload: { botToken: "8222222222:AAanother-token", allowedChatId: "970970010" } });
      const sb = JSON.parse(second.payload);
      check("keymissing(9): provision on a key-missing host → 409 SECRET_KEY_MISSING", second.statusCode === 409 && sb.code === "SECRET_KEY_MISSING" && /original secret\.key/.test(sb.error));
      check("keymissing(9): NO agent/clone row was minted", rig.db.listAgents(home.id).length === agentsBefore);
      check("keymissing(9): NO session spawned and NO config written", rig.spawned.length === sessionsBefore && rig.db.listCompanionConfigs().length === configsBefore);
      check("keymissing(9): NO key file was created", !fs.existsSync(SECRET_KEY_PATH));
      check("keymissing(9): the refusal names no path", !second.payload.includes(tmpHome));
      // A config edit that re-seals a new token is refused the same way.
      const blobBefore = rig.db.getCompanionConfig(firstSid)?.botTokenBlob;
      const put = await rig.app.inject({ method: "PUT", url: `/api/companion/config/${firstSid}`, payload: { botToken: "8333333333:AAedited-token" } });
      check("keymissing(9): PUT /api/companion/config/:sessionId with a new token → 409 SECRET_KEY_MISSING", put.statusCode === 409 && JSON.parse(put.payload).code === "SECRET_KEY_MISSING");
      check("keymissing(9): the stored token blob is untouched and no key file appeared", rig.db.getCompanionConfig(firstSid)?.botTokenBlob === blobBefore && !fs.existsSync(SECRET_KEY_PATH));
    } finally {
      fs.writeFileSync(SECRET_KEY_PATH, savedKey);
    }
  }
} finally {
  for (const r of rigs) { try { await r.app.close(); } catch { /* ignore */ } try { r.db.close(); } catch { /* ignore */ } }
  cleanupPathSync(tmpHome);
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — POST /api/companion/provision one-shot provisions a companion: a DEFAULT (no-token) provision spawns a session + config + in-app binding and arms the in-app gateway with NO Telegram adapter, a botToken provision ALSO writes the Telegram dm binding + arms the adapter (token encrypted, masked to last-4), a post-spawn write failure tears the spawned session down with no orphan, delete retires a PROVISIONED session but leaves a manually-bound one running, and (card 5dff8d08) the default-agent resolution keeps finding the Companion rig by the reserved home's stable marker after a human rename — human-only, claude-free."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

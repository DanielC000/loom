import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
const NO_SEALED_ROWS = { hasSealedSecretRows: () => false }; // card 6ad95cfe: encryptSecret's required sealed-row probe (these fixtures do not exercise the mint guard)
// Loom Companion — the HOT LIFECYCLE controller (Companion epic Phase 3 backend): the "no .env, no restart"
// half of the PL ruling. Fully hermetic: a REAL Db on a temp LOOM_HOME + the REAL envelope key file, an
// INJECTED fake gateway builder (a real ChatGateway wrapping a fake adapter — NO live Telegram / long-poll)
// + an INJECTED fake heartbeat builder (spy handles — no wall-clock interval) + the REAL OrchestrationMcpRouter
// (shared hooks) to observe the chat_reply gate, and the REAL buildServer (app.inject) for the integrated
// REST→reconcile smoke. NO network, NO real claude, NO daemon. Asserts the card DoD:
//   0. default-OFF byte-identical: no config ⇒ startInitial(null) leaves NO gateway, NO heartbeat, chat_reply
//      unregistered on the bound session's MCP surface.
//   1. create-live: an enabled config write + reconcile starts the adapter (once), registers the binding
//      (inbound routes to the bound session; outbound routes back to the chat — NOT cross-wired), flips
//      chat_reply ON for the bound session, and arms the heartbeat — all with NO rebuild/restart.
//   1b. no-reroute: BINDINGS own routing/authz — a config.allowedChatId change does NOT rebuild the adapter
//      and does NOT re-route the live gateway (the durable binding stays authoritative; no phantom route).
//   2. update-live: a cadence change re-arms/disarms the heartbeat (old watcher stopped, ≤1 armed) with NO
//      gateway rebuild; a token change RESTARTS the adapter (old stopped, exactly one new started) and does
//      NOT churn the heartbeat; a no-op reconcile rebuilds/re-arms NOTHING.
//   2b. token-only rebuild: the adapter rebuilds ONLY on a botToken change — sessionId/allowedChatId/
//      chatScope/cadence changes do NOT rebuild it (a sessionId change re-points the gate + heartbeat only).
//   3. delete-live: disable AND hard-delete each tear down to the SAME OFF state as an unconfigured boot
//      (adapter stopped, heartbeat disarmed, chat_reply OFF, snapshot == the Part-0 OFF snapshot).
//   4. toggle idempotency: repeated enable/disable never stacks a watcher or leaks a long-poll — every built
//      adapter/watcher ends stopped except the final live one, and each ENABLE builds exactly one adapter.
//   5. integrated smoke: the REAL buildServer REST (POST/PUT/DELETE /api/companion/config) drives the SAME
//      live controller — POST starts it + lights chat_reply, PUT(new token) restarts the adapter, DELETE
//      tears it to OFF — proving the wiring end-to-end with no restart.
//   6. cascade-on-delete: deleteCompanionConfig cascade-cleans the session's bindings + allowed-senders +
//      pairing codes in one txn (an unrelated session untouched); ONE-WAY (removing a binding never deletes
//      its config — provisioned-but-unarmed is valid).
//   7. onSessionExit (fix 9227335b): a pty exit tears the live session down DIRECTLY (adapter stopped,
//      heartbeat/reminders disarmed, chat_reply gate cleared) WITHOUT touching its still-`enabled` DB row —
//      unlike delete, a plain reconcile() would no-op here since the row never leaves the enabled set. A
//      later reconcile (a future config write / revive) restarts it fresh; repeat/unknown-session calls
//      are safe no-ops.
//   7b. onSessionExit's STALE-EXIT GUARD (companion live-upgrade CR fix): an exit event whose session has
//      ALREADY come back alive by the time this (chain-serialized) op actually runs — e.g. a live-upgrade's
//      own stop→resume completing first — is a no-op, not a teardown; tearing down a freshly-live companion
//      for a stale exit would silently kill its gateway/heartbeat/chat_reply gate.
//   8. AUTO-UPGRADE-ON-ENABLE (card dbba993f): startOne (OFF→ON) auto-triggers the conversation-preserving
//      respawn when — and only when — the injected `wasSessionAlreadyLive(sid)` says the session was
//      ALREADY LIVE before being armed, since that's the case whose already-running claude process can't
//      discover the freshly-registered chat_reply on its own. index.ts wires that predicate from
//      db.getSession(sid)?.engineSessionId != null; a session with none yet (freshly spawned in the SAME
//      call, e.g. companion PROVISION) is untouched — byte-identical to before this card. A rejected/thrown
//      respawn doesn't fail the enable (best-effort, matches reconcile's own contract) — chat_reply still
//      goes live. An ON→ON update (updateOne) never triggers it — only the OFF→ON transition can hit the gap.
//   8c. REGRESSION GUARD: startOne itself never touches `deps.db` for this check — it reads ONLY the
//      injected `wasSessionAlreadyLive` (absent ⇒ never auto-respawns). Proven against the SAME minimal
//      db-mock + resolveEffective shape 4 OTHER fixtures (companion-in-app/-messages/-mirror/-voice-web-
//      inbound) actually use — a `db.getSession` that THROWS if ever called, to fail loudly on a regression
//      back to calling it directly (which is what broke those 4 fixtures the first time this card shipped).
// Run: 1) build (turbo builds shared first), 2) node test/companion-lifecycle.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// --- Hermetic LOOM_HOME + sandboxed HOME. Set BEFORE importing dist (paths.ts reads LOOM_HOME at import). ---
const tmpHome = path.join(os.tmpdir(), `loom-companion-lifecycle-${Date.now()}-${process.pid}`);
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
const { CompanionController } = await import("../dist/companion/controller.js");
const { ChatGateway } = await import("../dist/companion/chat-gateway.js");
const { encryptSecret } = await import("../dist/keys/envelope.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");

const dbFile = (name) => path.join(tmpHome, name);
const TOKEN_A = "8111111111:AAtoken-A-secret";
const TOKEN_B = "9222222222:BBtoken-B-secret";

// A fake ChannelAdapter that records lifecycle + sends (no network). One is built per gateway build.
function makeFakeAdapter() {
  const adapter = {
    name: "telegram",
    maxMessageLength: 4096,
    started: 0,
    stopped: 0,
    sent: [],
    start() { adapter.started++; },
    async stop() { adapter.stopped++; },
    async send(chatId, text) { adapter.sent.push({ chatId, text }); },
  };
  return adapter;
}

// A fake gateway builder: a REAL ChatGateway (so bind/route/deliver logic is real) wrapping a fake adapter.
// FAITHFUL to the real factory (createCompanionGateway) — routing comes from the DURABLE bindings store
// (db.listCompanionBindings), and cfg.allowedChatId/chatScope only seed the INITIAL binding when the store
// is empty (mirroring LOOM_COMPANION_CHAT_ID). Deriving routing from cfg would MASK a config↔binding
// desync; deriving it from the db is what proves the adapter must NOT be rebuilt on an allowedChatId change.
// Records every gateway built + its adapter so the test can assert start/stop counts + count restarts.
function makeGatewayBuilder(submitSpy) {
  const built = []; // { cfg, gw, adapter } per build
  const builder = (cfg, submitTurn, db) => {
    const adapter = makeFakeAdapter();
    let bindings = db.listCompanionBindings();
    if (bindings.length === 0) {
      db.upsertCompanionBinding({ sessionId: cfg.sessionId, channel: "telegram", chatId: cfg.allowedChatId, scope: cfg.chatScope });
      bindings = db.listCompanionBindings();
    }
    // Origin resolver stand-in for pty.getActiveTurnOrigin: this lifecycle test isn't about per-turn routing
    // nuance (that's covered in companion-multichannel/loop/heartbeat) — it just needs deliverReply to reach
    // the CURRENT gateway's adapter, so resolve a session to its bound route (as if an in-flight turn came
    // from that chat). Reads the SAME durable bindings, so it survives an adapter rebuild.
    const routeFor = (sid) => { const b = bindings.find((x) => x.sessionId === sid); return b ? { channel: b.channel, chatId: b.chatId } : null; };
    const gw = new ChatGateway(
      submitTurn ?? submitSpy,
      bindings.map((b) => ({ sessionId: b.sessionId, channel: b.channel, chatId: b.chatId, scope: b.scope })),
      undefined, undefined, routeFor,
    );
    gw.registerAdapter(adapter);
    built.push({ cfg, gw, adapter });
    return gw;
  };
  return { built, builder };
}

// Build a full CompanionConfig (the shape resolveEffectiveConfig returns) for the direct-diff test seam.
function cfgOf({ sessionId, botToken = TOKEN_A, allowedChatId = "990990001", chatScope = "dm", cadence = 360 }) {
  return {
    botToken, allowedChatId, sessionId, chatScope,
    homeChannel: "telegram", homeChatId: allowedChatId,
    heartbeatIntervalMinutes: cadence, heartbeatPrompt: "PROACTIVE",
  };
}

// A fake heartbeat builder: spy handles recording start/stop so the test can prove no watcher is stacked or
// leaked (each armed watcher must be stopped before the next is armed).
function makeHeartbeatBuilder() {
  const built = []; // { cfg, started, stopped }
  const builder = (cfg) => {
    const h = { cfg, started: 0, stopped: 0, start() { h.started++; }, stop() { h.stopped++; } };
    built.push(h);
    return h;
  };
  return { built, builder };
}

// List the tool names on an orchestration MCP server for (sessionId, role) — used to observe the chat_reply gate.
async function listTools(server) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "lifecycle-test", version: "0" });
  await client.connect(clientT);
  const names = (await client.listTools()).tools.map((t) => t.name);
  await client.close();
  return names;
}

// Write a companion config row directly (the durable half of a REST write) — the controller.reconcile then
// picks it up via resolveEffectiveConfig (env empty ⇒ first-enabled row).
function writeConfig(db, { sessionId, token = TOKEN_A, chatId = "990990001", scope = "dm", cadence = 360, enabled = true }) {
  db.upsertCompanionConfig({
    sessionId, botTokenBlob: encryptSecret(token, NO_SEALED_ROWS), channel: "telegram", allowedChatId: chatId,
    chatScope: scope, heartbeatIntervalMinutes: cadence, heartbeatPrompt: null, enabled,
  });
}

// Build a controller + a shared hooks object + an orchMcp that reads the SAME hooks (so chat_reply reflects
// the controller's live gate). Returns everything the assertions need. `resolveEffective` (optional, returns
// a CompanionConfig[]) drives applyDesired's diff directly (bypassing resolveAllEnabledConfigs's DB read) so
// a test can exercise an ON→ON change of ANY single field in isolation.
function makeRig(db, resolveEffective, opts = {}) {
  const submitted = [];
  const submitSpy = (sid, text) => { submitted.push({ sid, text }); return { delivered: true }; };
  const gw = makeGatewayBuilder(submitSpy);
  const hb = makeHeartbeatBuilder();
  const hooks = { companionSessionIds: new Set(), deliverReply: (sid, text) => controller.deliverReply(sid, text) };
  // Per-session alive tracking (default alive:true, matching every OTHER test's assumption) — a plain
  // hardcoded `isAlive: () => true` can't model onSessionExit's real precondition (it only ever fires
  // AFTER the pty in question has actually died — see CompanionController.onSessionExit's stale-exit
  // guard), so Part 7 below needs `pty.kill(sessionId)` to mark ONE session dead before simulating its
  // exit, without disturbing every other rig usage that never touches aliveness at all.
  const dead = new Set();
  const ptyStub = {
    isAlive: (sid) => !dead.has(sid),
    enqueueStdin: () => ({ delivered: true }),
    getPending: () => [],
    kill: (sid) => dead.add(sid),
  };
  const controller = new CompanionController({
    db,
    submitTurn: submitSpy,
    pty: ptyStub,
    hooks,
    env: {},
    buildGateway: gw.builder,
    buildHeartbeat: hb.builder,
    ...(resolveEffective ? { resolveEffective } : {}),
    ...(opts.upgradeCompanionSession ? { upgradeCompanionSession: opts.upgradeCompanionSession } : {}),
    ...(opts.wasSessionAlreadyLive ? { wasSessionAlreadyLive: opts.wasSessionAlreadyLive } : {}),
  });
  const orch = new OrchestrationMcpRouter(db, {}, hooks);
  return { submitted, gw, hb, hooks, controller, orch, pty: ptyStub };
}

const chatReplyOn = async (orch, sessionId) => (await listTools(orch.buildServer(sessionId, "assistant"))).includes("chat_reply");

try {
  // ============ Part 0 — default-OFF byte-identical ============
  {
    const db = new Db(dbFile("p0.db"));
    const rig = makeRig(db);
    await rig.controller.startInitial(null); // no config at boot
    const snap = rig.controller.snapshot();
    check("off: startInitial(null) built NO gateway", rig.gw.built.length === 0 && snap.running === false);
    check("off: NO heartbeat armed", rig.hb.built.length === 0 && snap.heartbeatArmed === false);
    check("off: chat_reply gate is empty (companionSessionIds)", rig.hooks.companionSessionIds.size === 0);
    check("off: chat_reply NOT registered on any session's MCP surface", (await chatReplyOn(rig.orch, "assist-1")) === false);
    db.close();
  }

  // ============ Part 1 — create-live ============
  const OFF_SNAP = JSON.stringify({ running: false, sessionId: null, heartbeatArmed: false });
  {
    const db = new Db(dbFile("p1.db"));
    const rig = makeRig(db);
    await rig.controller.startInitial(null);
    check("create: OFF before the config write", JSON.stringify(rig.controller.snapshot()) === OFF_SNAP);

    writeConfig(db, { sessionId: "assist-1", cadence: 360 });
    await rig.controller.reconcile(); // the hot path — no restart

    check("create: adapter built + started exactly once (no restart)", rig.gw.built.length === 1 && rig.gw.built[0].adapter.started === 1 && rig.gw.built[0].adapter.stopped === 0);
    check("create: heartbeat armed (cadence>0)", rig.hb.built.length === 1 && rig.hb.built[0].started === 1 && rig.controller.snapshot().heartbeatArmed === true);
    check("create: chat_reply gate ON for the bound session", rig.hooks.companionSessionIds.has("assist-1") && (await chatReplyOn(rig.orch, "assist-1")) === true);
    check("create: chat_reply still OFF for a DIFFERENT session (single-session gate)", (await chatReplyOn(rig.orch, "other-sess")) === false);
    // Binding registered: INBOUND routes to the bound session via submitTurn (NOT the outbound path).
    const inb = await rig.gw.built[0].gw.handleInbound({ channel: "telegram", chatId: "990990001", body: "hello", chatIsDirect: true });
    check("create: inbound to the bound chat submits a TURN (binding registered, inbound=submitTurn)", inb.accepted === true && rig.submitted.length === 1 && rig.submitted[0].sid === "assist-1" && rig.submitted[0].text === "hello");
    // OUTBOUND routes back to the chat via the adapter — NEVER submits a turn (not cross-wired).
    const out = await rig.controller.deliverReply("assist-1", "hi back");
    check("create: chat_reply/deliverReply routes OUT to the chat (outbound=deliverReply, no extra turn)", out.delivered === true && rig.gw.built[0].adapter.sent.length === 1 && rig.gw.built[0].adapter.sent[0].chatId === "990990001" && rig.submitted.length === 1);
    db.close();
  }

  // ============ Part 1b — a config write does NOT silently re-route (bindings are authoritative) ============
  // BINDINGS (companion_bindings) own routing/authz; config.allowedChatId only SEEDS the initial binding.
  // Changing config.allowedChatId must NOT re-route the live gateway (and must NOT rebuild the adapter) —
  // otherwise a config edit would silently claim a new route the bindings layer never granted.
  {
    const db = new Db(dbFile("p1b.db"));
    const rig = makeRig(db);
    writeConfig(db, { sessionId: "assist-1", chatId: "990990001", cadence: 0 });
    await rig.controller.startInitial(null);
    await rig.controller.reconcile();
    check("no-reroute: seeded binding routes chat-1", (await rig.gw.built[0].gw.handleInbound({ channel: "telegram", chatId: "990990001", body: "a", chatIsDirect: true })).accepted === true);

    // Change ONLY config.allowedChatId → chat-2. No rebuild; routing UNCHANGED (still chat-1, not chat-2).
    writeConfig(db, { sessionId: "assist-1", chatId: "990990002", cadence: 0 });
    await rig.controller.reconcile();
    check("no-reroute: allowedChatId change did NOT rebuild the adapter", rig.gw.built.length === 1 && rig.gw.built[0].adapter.stopped === 0);
    const stillOld = await rig.gw.built[0].gw.handleInbound({ channel: "telegram", chatId: "990990001", body: "b", chatIsDirect: true });
    const newRejected = await rig.gw.built[0].gw.handleInbound({ channel: "telegram", chatId: "990990002", body: "c", chatIsDirect: true });
    check("no-reroute: the DURABLE binding (chat-1) still routes — config did not silently re-route", stillOld.accepted === true);
    check("no-reroute: the new config chatId (chat-2) is NOT routed (no phantom route from a config write)", newRejected.accepted === false && newRejected.reason === "chat-not-allowlisted");
    db.close();
  }

  // ============ Part 2 — update-live ============
  {
    const db = new Db(dbFile("p2.db"));
    const rig = makeRig(db);
    writeConfig(db, { sessionId: "assist-1", token: TOKEN_A, cadence: 360 });
    await rig.controller.startInitial(null);
    await rig.controller.reconcile();
    check("update: baseline — 1 adapter, 1 watcher", rig.gw.built.length === 1 && rig.hb.built.length === 1);
    const adapter0 = rig.gw.built[0].adapter;
    const watcher0 = rig.hb.built[0];

    // (2a) cadence → 0 disarms the heartbeat; NO gateway rebuild.
    writeConfig(db, { sessionId: "assist-1", token: TOKEN_A, cadence: 0 });
    await rig.controller.reconcile();
    check("update(cadence→0): old watcher STOPPED, none re-armed", watcher0.stopped === 1 && rig.hb.built.length === 1 && rig.controller.snapshot().heartbeatArmed === false);
    check("update(cadence→0): NO gateway rebuild (same adapter, still live)", rig.gw.built.length === 1 && adapter0.started === 1 && adapter0.stopped === 0);

    // (2b) cadence 0 → 120 re-arms a FRESH watcher; NO gateway rebuild.
    writeConfig(db, { sessionId: "assist-1", token: TOKEN_A, cadence: 120 });
    await rig.controller.reconcile();
    check("update(cadence→120): a FRESH watcher armed (exactly one live)", rig.hb.built.length === 2 && rig.hb.built[1].started === 1 && rig.hb.built[1].stopped === 0 && rig.controller.snapshot().heartbeatArmed === true);
    check("update(cadence→120): STILL no gateway rebuild", rig.gw.built.length === 1);
    const watcher1 = rig.hb.built[1];

    // (2c) token change RESTARTS the adapter (old stopped, one new started); heartbeat NOT churned (cadence same).
    writeConfig(db, { sessionId: "assist-1", token: TOKEN_B, cadence: 120 });
    await rig.controller.reconcile();
    check("update(token): OLD adapter stopped (no leaked long-poll)", adapter0.stopped === 1);
    check("update(token): exactly ONE new adapter built + started", rig.gw.built.length === 2 && rig.gw.built[1].adapter.started === 1 && rig.gw.built[1].adapter.stopped === 0);
    check("update(token): heartbeat NOT churned (cadence unchanged — same watcher still live)", rig.hb.built.length === 2 && watcher1.stopped === 0);
    check("update(token): chat_reply still ON, still routes via the CURRENT gateway", (await chatReplyOn(rig.orch, "assist-1")) === true && (await rig.controller.deliverReply("assist-1", "x")).delivered === true && rig.gw.built[1].adapter.sent.length === 1);

    // (2d) a no-op reconcile (identical config) rebuilds/re-arms NOTHING.
    await rig.controller.reconcile();
    check("update(no-op): identical reconcile builds no adapter + re-arms no watcher", rig.gw.built.length === 2 && rig.hb.built.length === 2 && watcher1.stopped === 0);
    db.close();
  }

  // ============ Part 2b — the adapter rebuilds ONLY on a botToken change (direct applyDesired diff) ============
  // Drive applyDesired's diff via the resolveEffective seam so each field can change in ISOLATION. Proves
  // the adapter/long-poll is rebuilt ONLY on a token change, while allowedChatId/chatScope/cadence changes
  // do NOT rebuild it (they either no-op or re-arm the heartbeat, which routing/authz do NOT depend on).
  // NOTE (no "sessionId change" case here, unlike the pre-multi-companion version of this test): the
  // controller now keys its live state by session id (a Map<sessionId, …>), so `current`/`desired` in
  // updateOne are ALWAYS the same session (company_config's sessionId is its primary key and never changes
  // for an existing row) — there is no more "the one global slot retargets to a different session" case to
  // exercise. A session leaving the enabled set while a DIFFERENT one joins is a STOP + a START (covered by
  // Part 1/Part 3's create/delete-live tests), not an in-place diff.
  {
    const db = new Db(dbFile("p2b.db"));
    let desired = cfgOf({ sessionId: "s1", botToken: TOKEN_A, allowedChatId: "991991001", chatScope: "dm", cadence: 360 });
    const rig = makeRig(db, () => [desired]);
    await rig.controller.reconcile(); // OFF → ON (build #1)
    check("diff: initial build", rig.gw.built.length === 1 && rig.hb.built.length === 1 && rig.hooks.companionSessionIds.has("s1"));

    desired = { ...desired, allowedChatId: "991991002" };
    await rig.controller.reconcile();
    check("diff: allowedChatId change → NO adapter rebuild", rig.gw.built.length === 1);

    desired = { ...desired, chatScope: "group" };
    await rig.controller.reconcile();
    check("diff: chatScope change → NO adapter rebuild", rig.gw.built.length === 1);

    desired = { ...desired, heartbeatIntervalMinutes: 120 };
    await rig.controller.reconcile();
    check("diff: cadence change → NO adapter rebuild (heartbeat re-armed only)", rig.gw.built.length === 1 && rig.hb.built.length === 2);

    desired = { ...desired, botToken: TOKEN_B };
    await rig.controller.reconcile();
    check("diff: botToken change → REBUILD (old adapter stopped, exactly one new started)", rig.gw.built.length === 2 && rig.gw.built[0].adapter.stopped === 1 && rig.gw.built[1].adapter.started === 1 && rig.gw.built[1].adapter.stopped === 0);
    db.close();
  }

  // ============ Part 3 — delete-live (disable AND hard-delete → OFF) ============
  {
    const db = new Db(dbFile("p3.db"));
    const rig = makeRig(db);
    writeConfig(db, { sessionId: "assist-1", cadence: 360 });
    await rig.controller.startInitial(null);
    await rig.controller.reconcile();
    check("delete: live before teardown", rig.controller.snapshot().running === true);
    const adapter0 = rig.gw.built[0].adapter;
    const watcher0 = rig.hb.built[0];

    // (3a) DISABLE (enabled:false) → OFF.
    writeConfig(db, { sessionId: "assist-1", cadence: 360, enabled: false });
    await rig.controller.reconcile();
    check("delete(disable): adapter stopped (long-poll released)", adapter0.stopped === 1);
    check("delete(disable): heartbeat disarmed", watcher0.stopped === 1 && rig.controller.snapshot().heartbeatArmed === false);
    check("delete(disable): chat_reply OFF (gate cleared)", rig.hooks.companionSessionIds.size === 0 && (await chatReplyOn(rig.orch, "assist-1")) === false);
    check("delete(disable): snapshot byte-identical to the OFF state", JSON.stringify(rig.controller.snapshot()) === OFF_SNAP);

    // (3b) re-enable then HARD-DELETE the row → OFF again (no leak across the re-enable).
    writeConfig(db, { sessionId: "assist-1", cadence: 360, enabled: true });
    await rig.controller.reconcile();
    check("delete(re-enable): back live, fresh adapter", rig.controller.snapshot().running === true && rig.gw.built.length === 2 && rig.gw.built[1].adapter.started === 1);
    db.deleteCompanionConfig("assist-1");
    await rig.controller.reconcile();
    check("delete(hard): row gone → adapter stopped + OFF snapshot", rig.gw.built[1].adapter.stopped === 1 && JSON.stringify(rig.controller.snapshot()) === OFF_SNAP);
    check("delete(hard): chat_reply OFF", (await chatReplyOn(rig.orch, "assist-1")) === false);
    db.close();
  }

  // ============ Part 4 — toggle idempotency (no stacked watcher / leaked long-poll) ============
  {
    const db = new Db(dbFile("p4.db"));
    const rig = makeRig(db);
    await rig.controller.startInitial(null);
    for (let i = 0; i < 4; i++) {
      writeConfig(db, { sessionId: "assist-1", cadence: 360, enabled: true });
      await rig.controller.reconcile(); // enable
      writeConfig(db, { sessionId: "assist-1", cadence: 360, enabled: false });
      await rig.controller.reconcile(); // disable
    }
    // 4 enable transitions ⇒ exactly 4 adapters + 4 watchers built; every one stopped (ended OFF).
    check("toggle: exactly one adapter built per ENABLE (no double-start)", rig.gw.built.length === 4);
    check("toggle: every built adapter started once and is now stopped (no leaked long-poll)", rig.gw.built.every((b) => b.adapter.started === 1 && b.adapter.stopped === 1));
    check("toggle: exactly one watcher built per ENABLE, all stopped (no stacked watcher)", rig.hb.built.length === 4 && rig.hb.built.every((h) => h.started === 1 && h.stopped === 1));
    check("toggle: ends in the OFF state (gate cleared)", JSON.stringify(rig.controller.snapshot()) === OFF_SNAP && rig.hooks.companionSessionIds.size === 0);
    // A redundant enable while ALREADY live must not stack a second adapter.
    writeConfig(db, { sessionId: "assist-1", cadence: 360, enabled: true });
    await rig.controller.reconcile();
    const builtAfterEnable = rig.gw.built.length; // 5
    await rig.controller.reconcile(); // identical — no-op
    await rig.controller.reconcile(); // identical — no-op
    check("toggle: redundant enable/reconcile does NOT stack a second live adapter", rig.gw.built.length === builtAfterEnable && rig.gw.built[builtAfterEnable - 1].adapter.stopped === 0);
    db.close();
  }

  // ============ Part 5 — integrated smoke: the REAL buildServer REST drives the SAME live controller ============
  {
    const db = new Db(dbFile("p5.db"));
    const rig = makeRig(db);
    await rig.controller.startInitial(null);
    const stub = {};
    const app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub, companion: rig.controller, requestShutdown: () => {} });

    // A real assistant-role session backing "assist-1" — the write routes below now resolve the session
    // via resolveCompanionAgent, same as the read routes.
    const p5Now = new Date().toISOString();
    db.insertProject({ id: "p5-proj", name: "Lifecycle REST", repoPath: "p5-proj", vaultPath: "p5-proj", config: {}, createdAt: p5Now, archivedAt: null });
    db.insertAgent({ id: "p5-agent-asst", projectId: "p5-proj", name: "Companion", startupPrompt: "P", position: 0, profileId: null, endpoint: false, ioSchema: null });
    db.insertSession({
      id: "assist-1", projectId: "p5-proj", agentId: "p5-agent-asst", engineSessionId: "eng-assist-1", title: null, cwd: "p5-proj",
      processState: "live", resumability: "resumable", busy: false, createdAt: p5Now, lastActivity: p5Now, lastError: null, role: "assistant",
    });

    // POST create → 201, and the LIVE controller started (no restart), chat_reply lit.
    const create = await app.inject({ method: "POST", url: "/api/companion/config", payload: {
      sessionId: "assist-1", botToken: TOKEN_A, allowedChatId: "990990001", chatScope: "dm", heartbeatIntervalMinutes: 360,
    } });
    check("REST create: → 201", create.statusCode === 201);
    check("REST create: controller went live via reconcile (adapter started, heartbeat armed)", rig.controller.snapshot().running === true && rig.gw.built.length === 1 && rig.gw.built[0].adapter.started === 1 && rig.controller.snapshot().heartbeatArmed === true);
    check("REST create: chat_reply lit for the bound session", (await chatReplyOn(rig.orch, "assist-1")) === true);

    // PUT a new token → the adapter restarts live (old stopped, one new started).
    const put = await app.inject({ method: "PUT", url: "/api/companion/config/assist-1", payload: { botToken: TOKEN_B } });
    check("REST put(token): → 200", put.statusCode === 200);
    check("REST put(token): adapter RESTARTED live (old stopped, new started)", rig.gw.built.length === 2 && rig.gw.built[0].adapter.stopped === 1 && rig.gw.built[1].adapter.started === 1 && rig.gw.built[1].adapter.stopped === 0);

    // DELETE → torn down to OFF, chat_reply gone.
    const del = await app.inject({ method: "DELETE", url: "/api/companion/config/assist-1" });
    check("REST delete: → 200", del.statusCode === 200);
    check("REST delete: controller torn down to OFF (adapter stopped, gate cleared)", rig.gw.built[1].adapter.stopped === 1 && JSON.stringify(rig.controller.snapshot()) === OFF_SNAP);
    check("REST delete: chat_reply gone", (await chatReplyOn(rig.orch, "assist-1")) === false);

    await app.close();
    db.close();
  }

  // ============ Part 6 — deleteCompanionConfig CASCADES routing/authz cleanup (one-way, data-integrity) ============
  // Deleting a config must cascade-clean its bindings + allowed-senders + pairing codes in ONE txn so no
  // stale row routes to a torn-down companion. ONE-WAY: an unrelated session is untouched, and removing a
  // BINDING never deletes a config (provisioned-but-unarmed is a valid state). pairing_attempts (keyed by
  // channel+sender, self-expiring) is deliberately NOT cascaded.
  {
    const db = new Db(dbFile("p6.db"));
    for (const s of ["A", "B"]) {
      writeConfig(db, { sessionId: `sess-${s}`, chatId: `chat-${s}`, scope: "group" });
      db.upsertCompanionBinding({ sessionId: `sess-${s}`, channel: "telegram", chatId: `chat-${s}`, scope: "group" });
      db.addAllowedSender({ sessionId: `sess-${s}`, channel: "telegram", senderId: `sender-${s}`, label: null });
    }
    const codeA = db.mintPairingCode({ sessionId: "sess-A", channel: "telegram", grantType: "dm-bind", ttlMs: 600_000 }, 1000);
    const codeB = db.mintPairingCode({ sessionId: "sess-B", channel: "telegram", grantType: "dm-bind", ttlMs: 600_000 }, 1000);
    check("cascade: preconditions — both sessions fully provisioned (config+binding+sender+code)",
      !!db.getCompanionConfig("sess-A") && db.listCompanionBindings().length === 2 && db.listAllowedSenders("sess-A").length === 1 && !!db.getPairingCodeById(codeA.codeId));

    db.deleteCompanionConfig("sess-A");

    check("cascade: config row for A removed", db.getCompanionConfig("sess-A") === undefined);
    check("cascade: A's binding removed", db.listCompanionBindings().every((b) => b.sessionId !== "sess-A"));
    check("cascade: A's allowed-senders removed", db.listAllowedSenders("sess-A").length === 0);
    check("cascade: A's pairing code removed", db.getPairingCodeById(codeA.codeId) === undefined);
    // Isolation: the unrelated session B is fully intact (the cascade is session-scoped).
    check("cascade: unrelated session B config intact", !!db.getCompanionConfig("sess-B"));
    check("cascade: B's binding intact", db.listCompanionBindings().some((b) => b.sessionId === "sess-B"));
    check("cascade: B's allowed-senders intact", db.listAllowedSenders("sess-B").length === 1);
    check("cascade: B's pairing code intact", !!db.getPairingCodeById(codeB.codeId));
    // Idempotent + ONE-WAY: deleting a nonexistent config is a no-op; removing a BINDING does NOT delete its config.
    db.deleteCompanionConfig("sess-nonexistent");
    db.deleteCompanionBinding("sess-B");
    check("cascade: one-way — removing B's binding did NOT delete B's config (provisioned-but-unarmed is valid)", !!db.getCompanionConfig("sess-B"));
    db.close();
  }

  // ============ Part 7 — onSessionExit disarms a leaked timer on pty exit (fix 9227335b) ============
  // Unlike the DELETE REST path (which drops the config row BEFORE reconcile, so applyDesired's STOP
  // branch naturally fires), a pty exit does NOT touch the config row — the companion stays `enabled`
  // (see companion/revive.ts). onSessionExit must therefore tear the live session down DIRECTLY (bypassing
  // the enabled-set diff), leaving every other live companion and the DB row itself untouched.
  {
    const db = new Db(dbFile("p7.db"));
    const rig = makeRig(db);
    writeConfig(db, { sessionId: "assist-1", cadence: 360 });
    await rig.controller.startInitial(null);
    await rig.controller.reconcile();
    check("exit: live before the pty exit", rig.controller.snapshot().running === true && rig.controller.snapshot().heartbeatArmed === true);
    const adapter0 = rig.gw.built[0].adapter;
    const watcher0 = rig.hb.built[0];

    // onSessionExit only ever fires (in real use) AFTER the pty has actually died — mark it dead here so
    // the stale-exit guard (below, Part 7b) has a real contrast: alive ⇒ skip, dead ⇒ tear down.
    rig.pty.kill("assist-1");
    await rig.controller.onSessionExit("assist-1");
    check("exit: adapter stopped (long-poll released)", adapter0.stopped === 1);
    check("exit: heartbeat disarmed", watcher0.stopped === 1 && rig.controller.snapshot().heartbeatArmed === false);
    check("exit: chat_reply OFF (gate cleared)", rig.hooks.companionSessionIds.size === 0 && (await chatReplyOn(rig.orch, "assist-1")) === false);
    check("exit: snapshot byte-identical to the OFF state", JSON.stringify(rig.controller.snapshot()) === OFF_SNAP);
    check("exit: the DB config row is UNTOUCHED — still enabled (only the live runtime was torn down)", db.getCompanionConfig("assist-1")?.enabled === true);

    // A later reconcile (e.g. a config write, or a chat-triggered revive) sees the row is STILL enabled and
    // the session no longer live ⇒ starts it fresh — proving the config survives for a future revival.
    await rig.controller.reconcile();
    check("exit: a later reconcile restarts it fresh (config untouched by the exit)", rig.controller.snapshot().running === true && rig.gw.built.length === 2 && rig.gw.built[1].adapter.started === 1);

    // A repeat onSessionExit (already torn down) and a call for a session with NO live companion are both
    // safe no-ops — never throw, never touch a DIFFERENT session's live state.
    await rig.controller.onSessionExit("assist-1");
    await rig.controller.onSessionExit("assist-1");
    await rig.controller.onSessionExit("no-such-session");
    check("exit: repeat/unknown-session onSessionExit is a safe no-op", rig.gw.built.length === 2 && rig.gw.built[1].adapter.stopped === 1);
    db.close();
  }

  // ============ Part 7b — onSessionExit's STALE-EXIT GUARD (companion live-upgrade CR fix) ============
  // onSessionExit's op is SERIALIZED on the controller's chain — a live-upgrade respawn (stop→re-pin→
  // resume, all sharing that SAME chain) can mean the session is ALREADY alive again by the time this
  // enqueued teardown actually runs. Tearing it down anyway would silently kill a freshly-live companion's
  // gateway/heartbeat/chat_reply gate. Prove the guard: an onSessionExit for a session the pty stub still
  // reports ALIVE is a no-op (contrast with Part 7 above, which kills the pty first and DOES tear down).
  {
    const db = new Db(dbFile("p7b.db"));
    const rig = makeRig(db);
    writeConfig(db, { sessionId: "assist-1", cadence: 360 });
    await rig.controller.startInitial(null);
    await rig.controller.reconcile();
    check("stale-exit: live before the (stale) exit event", rig.controller.snapshot().running === true && rig.controller.snapshot().heartbeatArmed === true);
    const adapter0 = rig.gw.built[0].adapter;
    const watcher0 = rig.hb.built[0];

    // NEVER killed — the pty stub still reports this session alive, simulating a live-upgrade's own
    // stop→resume having already completed by the time this exit event's enqueued op gets its turn.
    await rig.controller.onSessionExit("assist-1");
    check("stale-exit: the adapter is NOT stopped (the exit event was stale — session already alive again)", adapter0.stopped === 0);
    check("stale-exit: the heartbeat is NOT disarmed", watcher0.stopped === 0 && rig.controller.snapshot().heartbeatArmed === true);
    check("stale-exit: chat_reply stays ON (gate untouched)", rig.hooks.companionSessionIds.has("assist-1") && (await chatReplyOn(rig.orch, "assist-1")) === true);
    check("stale-exit: no second gateway was built (nothing was torn down to rebuild)", rig.gw.built.length === 1);
    db.close();
  }

  // ============ Part 8 — AUTO-UPGRADE-ON-ENABLE (card dbba993f) ============
  // A companion armed on a session whose claude process was ALREADY live can never discover the
  // freshly-registered chat_reply on its own (its tools/list already ran, once, before now) — startOne
  // detects that case (engineSessionId already captured) and auto-triggers the conversation-preserving
  // respawn. A session with NO engineSessionId yet (mirrors PROVISION's own ordering — config is written
  // and reconciled before the freshly-spawned claude process reaches its own first SessionStart) is left
  // alone: its own first tools/list will have chat_reply in it already.
  {
    const db = new Db(dbFile("p8.db"));
    const now = new Date().toISOString();
    db.insertProject({ id: "p8-proj", name: "Auto-upgrade", repoPath: "p8-proj", vaultPath: "p8-proj", config: {}, createdAt: now, archivedAt: null });
    db.insertAgent({ id: "p8-agent", projectId: "p8-proj", name: "Companion", startupPrompt: "", position: 0, profileId: null, endpoint: false, ioSchema: null });
    // (a) already-live: engineSessionId already captured (a prior boot already happened).
    db.insertSession({
      id: "p8-live", projectId: "p8-proj", agentId: "p8-agent", engineSessionId: "eng-p8-live", title: null, cwd: "p8-proj",
      processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "assistant",
    });
    // (b) freshly-spawned: no engineSessionId yet — its own SessionStart hasn't fired.
    db.insertSession({
      id: "p8-fresh", projectId: "p8-proj", agentId: "p8-agent", engineSessionId: null, title: null, cwd: "p8-proj",
      processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "assistant",
    });

    const upgradeCalls = [];
    const upgradeCompanionSession = async (sid) => { upgradeCalls.push(sid); return { id: sid }; };
    // Mirrors index.ts's REAL wiring verbatim (db.getSession(sid)?.engineSessionId != null) — the
    // controller itself no longer touches `db.getSession` directly (see CompanionControllerDeps.
    // wasSessionAlreadyLive's own doc: a first cut called it inline and broke four OTHER fixtures whose
    // db mock didn't implement getSession), so this proves the real glue, not just the controller logic.
    const wasSessionAlreadyLive = (sid) => db.getSession(sid)?.engineSessionId != null;
    const rig = makeRig(db, undefined, { upgradeCompanionSession, wasSessionAlreadyLive });
    await rig.controller.startInitial(null);

    // Distinct tokens — same-token collision guard would otherwise refuse the 2nd companion, unrelated to
    // what this Part is testing.
    writeConfig(db, { sessionId: "p8-live", token: TOKEN_A, chatId: "991991003", cadence: 0 });
    writeConfig(db, { sessionId: "p8-fresh", token: TOKEN_B, chatId: "chat-fresh", cadence: 0 });
    await rig.controller.reconcile();

    check("auto-upgrade: enabling an ALREADY-LIVE session (engineSessionId set) auto-respawns it exactly once", upgradeCalls.length === 1 && upgradeCalls[0] === "p8-live");
    check("auto-upgrade: chat_reply still goes live on the already-live session", rig.hooks.companionSessionIds.has("p8-live") && (await chatReplyOn(rig.orch, "p8-live")) === true);
    check("auto-upgrade: a FRESHLY-SPAWNED session (no engineSessionId yet) does NOT trigger a respawn", !upgradeCalls.includes("p8-fresh"));
    check("auto-upgrade: chat_reply still goes live for the fresh session too", rig.hooks.companionSessionIds.has("p8-fresh") && (await chatReplyOn(rig.orch, "p8-fresh")) === true);

    // ON→ON: a cadence change on the already-enabled p8-live companion must NOT re-trigger the respawn —
    // only the OFF→ON transition (startOne) can hit the discovery gap; updateOne never calls it.
    upgradeCalls.length = 0;
    writeConfig(db, { sessionId: "p8-live", chatId: "991991003", cadence: 120 });
    await rig.controller.reconcile();
    check("auto-upgrade: an ON→ON update (updateOne) never triggers the respawn", upgradeCalls.length === 0);
    db.close();
  }

  // ============ Part 8b — a REJECTED/THROWN auto-respawn doesn't break the enable ============
  // Best-effort, matching reconcile()'s own contract: a failed respawn is logged, not thrown — the
  // companion still ends up enabled with chat_reply live (the owner can retry via the REST upgrade route).
  {
    const db = new Db(dbFile("p8b.db"));
    const now = new Date().toISOString();
    db.insertProject({ id: "p8b-proj", name: "Auto-upgrade fail", repoPath: "p8b-proj", vaultPath: "p8b-proj", config: {}, createdAt: now, archivedAt: null });
    db.insertAgent({ id: "p8b-agent", projectId: "p8b-proj", name: "Companion", startupPrompt: "", position: 0, profileId: null, endpoint: false, ioSchema: null });
    db.insertSession({
      id: "p8b-live", projectId: "p8b-proj", agentId: "p8b-agent", engineSessionId: "eng-p8b-live", title: null, cwd: "p8b-proj",
      processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "assistant",
    });

    const upgradeCompanionSession = async () => { throw new Error("companion process did not stop in time"); };
    const wasSessionAlreadyLive = (sid) => db.getSession(sid)?.engineSessionId != null;
    const rig = makeRig(db, undefined, { upgradeCompanionSession, wasSessionAlreadyLive });
    await rig.controller.startInitial(null);

    writeConfig(db, { sessionId: "p8b-live", chatId: "990990001", cadence: 0 });
    let threw = false;
    try { await rig.controller.reconcile(); } catch { threw = true; }
    check("auto-upgrade: a REJECTED respawn does not throw out of reconcile (best-effort)", threw === false);
    check("auto-upgrade: the companion still ends up enabled — chat_reply live despite the failed respawn", rig.hooks.companionSessionIds.has("p8b-live") && (await chatReplyOn(rig.orch, "p8b-live")) === true);
    db.close();
  }

  // ============ Part 8c — startOne never touches deps.db (regression: the FIRST cut of card dbba993f's
  // fix called db.getSession(...) directly from startOne and broke FOUR other fixtures — companion-in-app,
  // -messages, -mirror, -voice-web-inbound — whose `db` mock is a bare partial object that has NO
  // getSession at all; TypeScript couldn't catch it because the mock is cast to the interface). Prove it
  // directly with the SAME minimal shape those fixtures use: neither `wasSessionAlreadyLive` nor
  // `upgradeCompanionSession` wired, and NO getSession on the mock at all — reconcile must not throw.
  // (NOTE: `getSession`, when a mock DOES provide it, is legitimately called by OTHER pre-existing,
  // unrelated logic on this path — resolveCompanionGrant's lead-mode check — so a getSession THAT THROWS
  // is not a usable regression signal here; omitting it entirely, like the 4 real fixtures do, is.) ============
  {
    // Same minimal db shape + resolveEffective-bypasses-the-DB pattern the 4 broken fixtures actually use
    // (see e.g. companion-in-app.mjs's own controller construction) — no getSession at all.
    // listCompanionBindings/upsertCompanionBinding are here only because this Part reuses the shared rig's
    // REAL gateway builder (makeGatewayBuilder), which needs them regardless of this card's fix — the 4
    // real broken fixtures instead inject their OWN buildGateway that never touches bindings via `db`.
    let bindings = [];
    const db = {
      listEnabledCompanionReminders: () => [],
      listCompanionBindings: () => bindings,
      upsertCompanionBinding: (b) => { bindings.push(b); },
    };
    const cfg = {
      botToken: TOKEN_A, allowedChatId: "990990001", sessionId: "p8c-sess", chatScope: "dm",
      homeChannel: "telegram", homeChatId: "990990001", heartbeatIntervalMinutes: 0, heartbeatPrompt: "p",
    };
    // No wasSessionAlreadyLive, no upgradeCompanionSession wired — exactly the 4 fixtures' shape.
    const rig = makeRig(db, () => [cfg]);
    await rig.controller.startInitial(null);
    let threw = null;
    try { await rig.controller.reconcile(); } catch (e) { threw = e; }
    check("auto-upgrade: startOne on a MINIMAL db mock (no getSession) does not throw", threw === null);
    check("auto-upgrade: chat_reply still goes live on a minimal-db fixture", rig.hooks.companionSessionIds.has("p8c-sess") && (await chatReplyOn(rig.orch, "p8c-sess")) === true);
  }
} finally {
  cleanupPathSync(tmpHome);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — the hot lifecycle controller drives the running companion LIVE from config writes: create starts the adapter + binding + chat_reply + heartbeat with no restart, cadence changes re-arm/disarm the heartbeat, token changes restart the adapter with no leaked long-poll, disable/delete tear down to the OFF state, repeated toggles never stack a watcher or leak a poll, the REAL REST drives the same live controller end-to-end, and enabling an already-live session auto-respawns it so chat_reply is discoverable (fresh/updated sessions and a rejected respawn are all left byte-identical or non-fatal)."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

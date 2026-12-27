import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 2f59c92e: the owner's own "Restricted tools" choice for a Companion survives every re-pin. A REAL Db,
// SessionService, CompanionController and buildServer (app.inject) against a FAKE pty (PtyHost's createPty
// seam): no real claude, no daemon, no network. Temp LOOM_HOME and sandboxed HOME.
//
// Run: 1) build, 2) node packages/daemon/test/companion-restricted-choice.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-rchoice-${Date.now().toString(36)}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_GRACEFUL_GAP_MS = "50";
process.env.LOOM_GRACEFUL_RETRY_MS = "150";
process.env.LOOM_GRACEFUL_KILL_MS = "300";
process.env.LOOM_UPGRADE_BUSY_WAIT_MS = "300";

const { default: Database } = await import("better-sqlite3");
const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { CompanionController } = await import("../dist/companion/controller.js");
const { buildServer } = await import("../dist/gateway/server.js");

class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.capture = []; }
  createPty(opts) {
    this.capture.push(opts);
    return { ...super.createPty(opts), pid: 6000 + this.capture.length };
  }
}

const now = new Date().toISOString();
const cwd = path.join(tmpHome, "cwd");
fs.mkdirSync(cwd, { recursive: true });
const dbFile = path.join(tmpHome, "loom.db");
let db = new Db(dbFile);
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); exitSeen.get(id)?.(true); },
};
/** Waiters for one session's process exit. */
const exitSeen = new Map();
const stub = {};
let host, svc, app;
/** A daemon's objects over the current `db`. */
async function boot() {
  host = new SeamHost(events);
  svc = new SessionService(db, host, new OrchestrationControl());
  app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
}
/** A new daemon start: every earlier process is gone and the database is opened again. */
async function reopen() {
  await app.close();
  db.close();
  db = new Db(dbFile);
  await boot();
}
await boot();

const projId = randomUUID();
db.insertProject({ id: projId, name: "Choice", repoPath: cwd, vaultPath: cwd, config: {}, createdAt: now, archivedAt: null });

function newProfile(restrictedTools) {
  const id = randomUUID();
  db.insertProfile({ id, name: `Companion ${id.slice(0, 6)}`, role: "assistant", description: "", allowDelta: [], skills: null, model: null, icon: null,
    browserTesting: false, documentConversion: false, restrictedTools, noCommit: false });
  return id;
}

/** One enabled Companion that has run once: its own profile (flag `profileOn`), row value `rowOn`. */
function newCompanion({ profileOn, rowOn, name = "Juno" }) {
  const profileId = newProfile(profileOn);
  const agentId = randomUUID();
  db.insertAgent({ id: agentId, projectId: projId, name, startupPrompt: "", position: 0, profileId, endpoint: false, ioSchema: null });
  const sessionId = randomUUID();
  const engineId = `eng-${sessionId}`;
  db.insertSession({ id: sessionId, projectId: projId, agentId, engineSessionId: engineId, title: null, cwd,
    processState: "exited", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role: "assistant", restrictedTools: false, skills: null, connections: [], capabilities: [] });
  db.setRestrictedTools(sessionId, rowOn);
  db.upsertCompanionConfig({ sessionId, botTokenBlob: "", channel: "telegram", allowedChatId: "1", chatScope: "dm",
    heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true, provisioned: true, name });
  const tpath = engineTranscriptPath(cwd, engineId);
  fs.mkdirSync(path.dirname(tpath), { recursive: true });
  fs.writeFileSync(tpath, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
  return { sessionId, agentId, profileId };
}

/** A profile gone while its agent still names it (an older Loom's delete): this one refuses that delete. */
const vanishProfile = (id) => db.db.prepare("DELETE FROM profiles WHERE id = ?").run(id);
const row = (c) => db.getSession(c.sessionId).restrictedTools === true;
const choice = (c) => db.getRestrictedChoice(c.sessionId).choice;
const url = (c) => `/api/companion/restricted-tools/${c.sessionId}`;
const put = (c, value) => app.inject({ method: "PUT", url: url(c), payload: { restrictedTools: value } });
const notices = (c) => db.listQuestionsForSession(c.sessionId).filter((q) => q.type === "notice");
const lastSpawn = (c) => host.capture.filter((o) => o.sessionId === c.sessionId).at(-1);

/** What a daemon start does for one enabled Companion: wire it, which upgrades a row that has run. */
function controllerFor(c) {
  const cfg = { botToken: null, allowedChatId: "1", sessionId: c.sessionId, chatScope: "dm", homeChannel: "telegram", homeChatId: "1",
    heartbeatIntervalMinutes: 0, heartbeatPrompt: null, bindingsSeeded: true };
  const controller = new CompanionController({
    db, submitTurn: () => ({ delivered: true }), pty: host, hooks: { companionSessionIds: new Set() }, env: {},
    resolveEffective: () => [cfg],
    buildGateway: () => ({ start() {}, async stop() {}, bind() {}, unbind() {}, bindingsForSession: () => [] }),
    buildHeartbeat: () => ({ start() {}, stop() {} }),
    buildReminders: () => ({ start() {}, stop() {} }),
    buildAttentionPush: () => ({ start() {}, stop() {} }),
    wasSessionAlreadyLive: () => true,
    upgradeCompanionSession: (sid) => svc.upgradeCompanionCapabilities(sid),
    recycleCompanionSession: (sid, hooks) => svc.recycleCompanion(sid, hooks),
  });
  return { controller, cfg };
}
async function daemonStart(c) {
  const { controller, cfg } = controllerFor(c);
  await controller.startInitial([cfg]);
}
async function recycle(c) {
  db.setContextExhausted(c.sessionId, new Date().toISOString(), "Prompt is too long");
  await svc.recycleCompanion(c.sessionId);
}

try {
  // ===== 1-5: every re-pin trigger keeps a chosen value, in both directions =====
  const triggers = [
    ["daemon start", daemonStart],
    ["recycle", recycle],
    ["human upgrade", (c) => svc.upgradeCompanionCapabilities(c.sessionId)],
    ["wiring torn down, then reconcile", async (c) => {
      const { controller, cfg } = controllerFor(c);
      await controller.startInitial([cfg]);
      host.stop(c.sessionId, "hard");
      await controller.onSessionExit(c.sessionId);
      await controller.reconcile(c.sessionId);
    }],
    ["stop, then resume", async (c) => {
      svc.resume(c.sessionId);
      host.stop(c.sessionId, "hard");
      for (let i = 0; i < 50 && host.isAlive(c.sessionId); i++) await new Promise((r) => setTimeout(r, 20));
      svc.resume(c.sessionId);
    }],
  ];
  for (const [label, run] of triggers) {
    for (const wanted of [true, false]) {
      const c = newCompanion({ profileOn: !wanted, rowOn: !wanted });
      check(`${label}: PUT ${wanted} is accepted`, (await put(c, wanted)).statusCode === 200);
      await run(c);
      check(`${label}: the row keeps the owner's ${wanted}`, row(c) === wanted);
      check(`${label}: the spawn keeps the owner's ${wanted}`, lastSpawn(c)?.restrictedTools === wanted);
      host.stop(c.sessionId, "hard");
    }
  }

  // ===== 6: with no choice the profile is followed, both directions =====
  for (const flag of [true, false]) {
    const c = newCompanion({ profileOn: flag, rowOn: !flag });
    await svc.upgradeCompanionCapabilities(c.sessionId);
    check(`no choice: a re-pin takes the profile's ${flag}`, row(c) === flag && lastSpawn(c).restrictedTools === flag);
    host.stop(c.sessionId, "hard");
  }

  // ===== 7: the lapse =====
  {
    const c = newCompanion({ profileOn: false, rowOn: false, name: "Lapse" });
    await put(c, false);
    db.updateProfile(c.profileId, { restrictedTools: false, description: "edited" });
    check("lapse: an edit that leaves the flag off clears nothing", choice(c) === "off" && notices(c).length === 0);
    db.updateProfile(c.profileId, { restrictedTools: true }, "the Platform Lead");
    check("lapse: off -> on clears the owner's off", choice(c) === null);
    check("lapse: the row is restricted at once", row(c) === true);
    const body = notices(c)[0]?.body ?? "";
    check("lapse: one notice naming the editor and the profile", notices(c).length === 1 && body.includes("the Platform Lead") && body.includes(`"${db.getProfile(c.profileId).name}"`));
    check("lapse: the notice says the owner's off was cleared, when, and how to set it again", /The "off" you set for "Lapse" on \d{4}-\d\d-\d\d \d\d:\d\d UTC was cleared on \d{4}-/.test(body) && body.includes("Restrict tools"));
    await put(c, false);
    db.updateProfile(c.profileId, { restrictedTools: true });
    check("lapse on claude: the notice keeps saying how to keep it unrestricted now",
      body.includes("To keep it unrestricted, switch \"Restricted tools\" off") && !body.includes("Once it runs on claude"));
    check("lapse: writing on over on clears nothing", choice(c) === "off" && row(c) === false && notices(c).length === 1);
  }
  {
    const c = newCompanion({ profileOn: false, rowOn: false, name: "Rebind" });
    await put(c, false);
    db.updateAgent(c.agentId, { profileId: newProfile(false) });
    check("rebind to an unflagged profile clears nothing", choice(c) === "off");
    db.updateAgent(c.agentId, { profileId: newProfile(true) }, "a manager");
    check("rebind to a flagged profile clears the off", choice(c) === null && row(c) === true && notices(c).length === 1);
  }
  {
    const c = newCompanion({ profileOn: false, rowOn: false, name: "KeepOn" });
    await put(c, true);
    db.updateProfile(c.profileId, { restrictedTools: true });
    db.updateProfile(c.profileId, { restrictedTools: false });
    check("an owner's on is never cleared by a profile edit", choice(c) === "on" && row(c) === true && notices(c).length === 0);
  }

  // ===== 8: a deleted or unreadable profile =====
  {
    const c = newCompanion({ profileOn: true, rowOn: true, name: "Deleted" });
    await put(c, true);
    vanishProfile(c.profileId);
    await svc.upgradeCompanionCapabilities(c.sessionId);
    check("deleted profile: an owner's on still holds", row(c) === true && lastSpawn(c).restrictedTools === true);
    host.stop(c.sessionId, "hard");
  }
  {
    const c = newCompanion({ profileOn: true, rowOn: true, name: "Unreadable" });
    const real = db.getProfile.bind(db);
    db.getProfile = (id) => { if (id === c.profileId) throw new Error("unreadable profile"); return real(id); };
    let threw = false;
    try { await svc.upgradeCompanionCapabilities(c.sessionId); } catch { threw = true; }
    db.getProfile = real;
    check("unreadable profile: the re-pin is refused", threw);
    check("unreadable profile: the row is not read as unrestricted", row(c) === true);
  }

  // ===== 9: the route =====
  {
    const c = newCompanion({ profileOn: true, rowOn: true, name: "Route" });
    await put(c, false);
    const res = await put(c, null);
    const body = JSON.parse(res.payload);
    check("PUT null: follows the profile again, at once", res.statusCode === 200 && body.choice === null && body.choiceAt === null && body.restrictedTools === true && row(c));
    const on = JSON.parse((await put(c, true)).payload);
    const off = JSON.parse((await put(c, false)).payload);
    check("two quick writes: the last one holds", on.choice === "on" && off.choice === "off" && choice(c) === "off" && !row(c));
    check("GET carries the choice, its date and the profile's flag", off.choiceAt !== null && off.profileRestrictedTools === true);
    check("PUT: a non-boolean, non-null body is 400 and writes nothing", (await put(c, "yes")).statusCode === 400 && choice(c) === "off");
    db.setSessionHarness(c.sessionId, "codex");
    db.setEngineSessionId(c.sessionId, `eng-${c.sessionId}`);
    check("codex: PUT true is 409 and writes nothing", (await put(c, true)).statusCode === 409 && choice(c) === "off" && !row(c));
    check("codex: PUT null over a restricted profile is 409 too", (await put(c, null)).statusCode === 409 && choice(c) === "off");
  }
  {
    // A failed write changes neither half: the one UPDATE is refused by the database itself.
    const c = newCompanion({ profileOn: false, rowOn: false, name: "Atomic" });
    db.db.exec("CREATE TEMP TRIGGER refuse_row BEFORE UPDATE OF restricted_tools ON sessions BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const res = await put(c, true);
    db.db.exec("DROP TRIGGER refuse_row");
    check("a failed write changes neither the choice nor the row", res.statusCode === 500 && choice(c) === null && !row(c));
  }

  // ===== 11: a fork carries the owner's choice with the value =====
  {
    const c = newCompanion({ profileOn: true, rowOn: true, name: "Fork" });
    await put(c, false);
    const source = db.getSession(c.sessionId);
    const forkId = randomUUID();
    db.insertSession({ ...source, id: forkId, engineSessionId: `eng-${forkId}` }, { continuesSessionId: c.sessionId });
    check("fork: the new row holds the source's off, choice and value", db.getRestrictedChoice(forkId).choice === "off" && db.getSession(forkId).restrictedTools === false);
    check("fork: with the source's date", db.getRestrictedChoice(forkId).choiceAt === db.getRestrictedChoice(c.sessionId).choiceAt);
    const freshId = randomUUID();
    db.insertSession({ ...source, id: freshId, engineSessionId: `eng-${freshId}` });
    check("a new start of the same agent has no choice and is restricted by its profile", db.getRestrictedChoice(freshId).choice === null && db.getSession(freshId).restrictedTools === true);
  }

  // ===== 10: the one-time seed, and a downgrade =====
  {
    const same = newCompanion({ profileOn: true, rowOn: true, name: "Same" });
    const onOverOff = newCompanion({ profileOn: false, rowOn: true, name: "OnOverOff" });
    const offOverOn = newCompanion({ profileOn: true, rowOn: false, name: "OffOverOn" });
    const dangling = newCompanion({ profileOn: true, rowOn: true, name: "Dangling" });
    vanishProfile(dangling.profileId);
    const worker = newCompanion({ profileOn: true, rowOn: false, name: "NotACompanion" });
    db.db.prepare("UPDATE sessions SET role = 'worker' WHERE id = ?").run(worker.sessionId);
    // Every row made so far predates the marker, as on the first start after the update.
    db.db.prepare("UPDATE sessions SET restricted_choice = NULL, restricted_choice_at = NULL").run();
    db.db.prepare("DELETE FROM app_meta WHERE key = 'companion_restricted_choice_seeded'").run();
    db.close();
    db = new Db(dbFile);
    check("seed: row = profile follows the profile", choice(same) === null && row(same));
    check("seed: ON over an unflagged profile is kept as on", choice(onOverOff) === "on" && row(onOverOff) && db.getRestrictedChoice(onOverOff.sessionId).choiceAt === null);
    check("seed: ON over a deleted profile is kept as on", choice(dangling) === "on" && row(dangling));
    check("seed: OFF over a flagged profile asks and stays off", choice(offOverOn) === "ask" && !row(offOverOn));
    check("seed: one notice for the asked one, none for the others", notices(offOverOn).length === 1 && notices(onOverOff).length === 0);
    check("seed: a row that is not a Companion's is untouched", choice(worker) === null && !row(worker));
    db.close();
    db = new Db(dbFile);
    check("second open: nothing changes, no second notice", choice(offOverOn) === "ask" && notices(offOverOn).length === 1);

    // An open question stays without a flag change, and lapses with one.
    db.updateProfile(offOverOn.profileId, { restrictedTools: true, description: "edited" });
    check("ask: an edit that leaves the flag as it was keeps asking, off", choice(offOverOn) === "ask" && !row(offOverOn) && notices(offOverOn).length === 1);
    db.updateProfile(offOverOn.profileId, { restrictedTools: false });
    check("ask: the flag going off keeps asking, off", choice(offOverOn) === "ask" && !row(offOverOn));
    db.updateProfile(offOverOn.profileId, { restrictedTools: true }, "the Platform Lead");
    check("ask: off -> on after the question follows the profile, restricted", choice(offOverOn) === null && row(offOverOn));
    check("ask: its lapse has its own notice", notices(offOverOn).length === 2 && notices(offOverOn).some((n) => n.body.includes("The open question about")));

    // An older daemon ignores the columns and may re-pin the row from the profile.
    db.db.prepare("UPDATE sessions SET restricted_tools = 0 WHERE id = ?").run(onOverOff.sessionId);
    db.close();
    db = new Db(dbFile);
    check("after a downgrade: a stored on restricts the row again", choice(onOverOff) === "on" && row(onOverOff));
    await app.close();
    await boot();
  }

  /** What the upgrade's first open does: read every row that has no choice yet. */
  async function seedNow() {
    db.db.prepare("DELETE FROM app_meta WHERE key = 'companion_restricted_choice_seeded'").run();
    await reopen();
  }
  /** A Companion the upgrade has to ask about: unrestricted over a flagged profile. */
  async function newAsked(name) {
    const c = newCompanion({ profileOn: true, rowOn: false, name });
    await seedNow();
    return c;
  }
  /** What an older daemon's re-pin, or its own switch, leaves: the row on, the columns untouched. */
  const olderDaemonRestricts = (c) => db.db.prepare("UPDATE sessions SET restricted_tools = 1 WHERE id = ?").run(c.sessionId);

  // ===== 12: an open question through a real re-pin =====
  for (const [label, run] of [["daemon start", daemonStart], ["recycle", recycle]]) {
    const c = await newAsked(`Asked ${label}`);
    await run(c);
    check(`ask, ${label}: the row and the spawn stay unrestricted`, !row(c) && lastSpawn(c)?.restrictedTools === false);
    check(`ask, ${label}: still asked, one notice`, choice(c) === "ask" && notices(c).length === 1);
    host.stop(c.sessionId, "hard");
  }

  // ===== 13: an open question beside a restricted row (an older daemon ran in between) =====
  for (const [label, change, wanted] of [
    ["profile on", () => {}, null],
    ["profile off", (c) => db.updateProfile(c.profileId, { restrictedTools: false }), "on"],
    ["profile deleted", (c) => vanishProfile(c.profileId), "on"],
    ["agent without a profile", (c) => db.updateAgent(c.agentId, { profileId: null }), "on"],
  ]) {
    const c = await newAsked(`Answered ${label}`);
    change(c);
    olderDaemonRestricts(c);
    await reopen();
    check(`ask beside on, ${label}: the question ends at the open, restricted`, choice(c) === wanted && row(c));
    const added = notices(c).filter((n) => n.title.includes("stays restricted"));
    check(`ask beside on, ${label}: one notice saying so and where to change it`, added.length === 1 && added[0].body.includes("Restrict tools"));
    check(`ask beside on, ${label}: the notice says which way`, added[0]?.body.includes(wanted === null ? "follows its profile" : `your own "on"`));
    await daemonStart(c);
    check(`ask beside on, ${label}: the re-pin and spawn are restricted`, row(c) && lastSpawn(c)?.restrictedTools === true);
    host.stop(c.sessionId, "hard");
    await reopen();
    check(`ask beside on, ${label}: the next open adds nothing`, choice(c) === wanted && row(c) && notices(c).length === 2);
  }

  // ===== 14: a question whose notice could not be filed at the seed =====
  {
    const c = newCompanion({ profileOn: true, rowOn: false, name: "Unconfigured" });
    const config = db.getCompanionConfig(c.sessionId);
    db.deleteCompanionConfig(c.sessionId);
    await seedNow();
    check("no config at the seed: asked, no notice", choice(c) === "ask" && notices(c).length === 0);
    db.upsertCompanionConfig(config);
    check("config given: the pending notice is filed", notices(c).length === 1 && notices(c)[0].body.includes("its profile says restricted"));
    db.upsertCompanionConfig(config);
    check("config written again: still one", notices(c).length === 1);
    const d = newCompanion({ profileOn: true, rowOn: false, name: "FlagGone" });
    const other = db.getCompanionConfig(d.sessionId);
    db.deleteCompanionConfig(d.sessionId);
    await seedNow();
    db.updateProfile(d.profileId, { restrictedTools: false });
    db.upsertCompanionConfig(other);
    check("config given after the flag went off: the notice does not say the profile says restricted",
      notices(d).length === 1 && !notices(d)[0].body.includes("its profile says restricted"));
  }

  // ===== 15: the lapse, further =====
  {
    const a = newCompanion({ profileOn: false, rowOn: false, name: "SharedA" });
    const b = newCompanion({ profileOn: false, rowOn: false, name: "SharedB" });
    db.updateAgent(b.agentId, { profileId: a.profileId });
    await put(a, false);
    await put(b, false);
    db.updateProfile(a.profileId, { restrictedTools: true });
    check("two agents on one profile: both offs are cleared", choice(a) === null && choice(b) === null && row(a) && row(b));
    check("two agents on one profile: each gets its notice", notices(a).length === 1 && notices(b).length === 1);
  }
  {
    const c = newCompanion({ profileOn: false, rowOn: false, name: "NoticeFails" });
    await put(c, false);
    db.db.exec("CREATE TEMP TRIGGER refuse_notice BEFORE INSERT ON questions BEGIN SELECT RAISE(ABORT, 'refused'); END");
    let threw = false;
    try { db.updateProfile(c.profileId, { restrictedTools: true }); } catch { threw = true; }
    db.db.exec("DROP TRIGGER refuse_notice");
    check("a failing notice: the caller gets the error", threw);
    check("a failing notice: flag, choice and row are all unchanged",
      db.getProfile(c.profileId).restrictedTools !== true && choice(c) === "off" && !row(c) && notices(c).length === 0);
  }
  {
    const c = newCompanion({ profileOn: false, rowOn: false, name: "LapseSpawn" });
    await put(c, false);
    db.updateProfile(c.profileId, { restrictedTools: true });
    await daemonStart(c);
    check("lapse then a daemon start: the re-pin and spawn are restricted", row(c) && lastSpawn(c)?.restrictedTools === true);
    host.stop(c.sessionId, "hard");
  }
  {
    const c = newCompanion({ profileOn: false, rowOn: false, name: "LapseLive" });
    await put(c, false);
    db.setProcessState(c.sessionId, "live");
    db.updateProfile(c.profileId, { restrictedTools: true });
    check("lapse on a running session: the notice says it keeps its tools until the next start",
      notices(c)[0]?.body.includes("The running session keeps its current tools"));
    db.setProcessState(c.sessionId, "exited");
  }
  {
    const c = newCompanion({ profileOn: false, rowOn: false, name: "LapseCodex" });
    await put(c, false);
    db.setSessionHarness(c.sessionId, "codex");
    db.updateProfile(c.profileId, { restrictedTools: true });
    const n = notices(c)[0];
    check("lapse on codex: the choice goes, the row keeps its value", choice(c) === null && !row(c));
    check("lapse on codex: the title does not claim it is restricted", n?.title.includes("its profile now says restricted tools") && !n.title.includes("again"));
    check("lapse on codex: the notice says its next start is restricted, while the profile says so",
      !!n?.body.includes("comes up on claude, restricted, as long as the profile still says so"));
    check("lapse on codex: it names switching off only once it runs on claude, applying from the start after",
      !!n?.body.includes("Once it runs on claude you can switch \"Restricted tools\" off") && n.body.includes("applies from the start after") && !n.body.includes("To keep it unrestricted"));
    check("GET says the row runs on codex", JSON.parse((await app.inject({ method: "GET", url: url(c) })).payload).codex === true);

    svc.resume(c.sessionId); // the boot revive
    check("codex, first start: the revive comes up on claude restricted, row and spawn",
      db.getSession(c.sessionId).harness !== "codex" && row(c) && lastSpawn(c)?.restrictedTools === true);
    const spawns = host.capture.length;
    await daemonStart(c);
    check("codex, first start: no engine id yet, so no re-pin and no new spawn", row(c) && host.capture.length === spawns);
    // The claude engine reports its id; the next daemon start revives and re-pins it.
    const engineId = `eng-claude-${c.sessionId}`;
    db.setEngineSessionId(c.sessionId, engineId);
    fs.writeFileSync(engineTranscriptPath(cwd, engineId), JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
    host.stop(c.sessionId, "hard");
    await reopen();
    svc.resume(c.sessionId);
    check("codex, second start: the revive spawns restricted", lastSpawn(c)?.restrictedTools === true);
    await daemonStart(c);
    check("codex, second start: the re-pin and spawn are restricted", row(c) && lastSpawn(c)?.restrictedTools === true);
    host.stop(c.sessionId, "hard");
  }
  {
    const c = await newAsked("Dropped");
    db.updateProfile(c.profileId, { restrictedTools: false });
    db.updateProfile(c.profileId, { restrictedTools: true });
    const n = notices(c).find((q) => q.body.includes("The open question about"));
    check("dropped question: no 'again' and no claim about what it was before", !!n && !`${n.title} ${n.body}`.includes("again") && !n.body.includes("off before"));
  }
  {
    const c = newCompanion({ profileOn: true, rowOn: true, name: "NoProfile" });
    await put(c, true);
    db.updateAgent(c.agentId, { profileId: null });
    const res = await put(c, null);
    const body = JSON.parse(res.payload);
    check("PUT null without a profile: no choice, unrestricted", res.statusCode === 200 && body.choice === null && body.profileRestrictedTools === null && !row(c));
  }

  // ===== 16: the repair and the pending notice, further =====
  {
    const c = await newAsked("RepairFails");
    olderDaemonRestricts(c);
    db.db.exec("CREATE TRIGGER refuse_notice BEFORE INSERT ON questions BEGIN SELECT RAISE(ABORT, 'refused'); END");
    await app.close();
    db.close();
    let threw = false;
    try { new Db(dbFile); } catch { threw = true; }
    const raw = new Database(dbFile);
    const held = raw.prepare("SELECT restricted_tools AS v, restricted_choice AS c FROM sessions WHERE id = ?").get(c.sessionId);
    raw.exec("DROP TRIGGER refuse_notice");
    raw.close();
    check("a failing notice at the repair: the open fails", threw);
    check("a failing notice at the repair: the row stays restricted with the question open", held.v === 1 && held.c === "ask");
    db = new Db(dbFile);
    await boot();
    check("the next open ends it", choice(c) === null && row(c));
  }
  {
    const c = newCompanion({ profileOn: true, rowOn: false, name: "PendingFails" });
    const config = db.getCompanionConfig(c.sessionId);
    db.deleteCompanionConfig(c.sessionId);
    await seedNow();
    db.db.exec("CREATE TEMP TRIGGER refuse_notice BEFORE INSERT ON questions BEGIN SELECT RAISE(ABORT, 'refused'); END");
    let threw = false;
    try { db.upsertCompanionConfig(config); } catch { threw = true; }
    db.db.exec("DROP TRIGGER refuse_notice");
    check("a failing pending notice: the config write is rolled back",
      threw && !db.getCompanionConfig(c.sessionId) && notices(c).length === 0);
  }
  {
    const c = await newAsked("RecycleFirst");
    db.updateProfile(c.profileId, { restrictedTools: false });
    olderDaemonRestricts(c);
    await reopen();
    await recycle(c);
    check("repair then a recycle as the first re-pin: the row and spawn are restricted", row(c) && lastSpawn(c)?.restrictedTools === true);
    host.stop(c.sessionId, "hard");
  }
  {
    const c = newCompanion({ profileOn: true, rowOn: false, name: "NoConfigRepair" });
    db.deleteCompanionConfig(c.sessionId);
    await seedNow();
    olderDaemonRestricts(c);
    await reopen();
    check("ask beside on without a config: ends restricted, no notice", choice(c) === null && row(c) && notices(c).length === 0);
  }

  // ===== 17: a codex row's move to claude is restricted at that start (no re-pin follows it) =====
  /** An enabled Companion whose row is pinned to codex, with a codex engine id, and `stored` as its choice. */
  function newCodex({ profileOn, rowOn, stored = null, name }) {
    const c = newCompanion({ profileOn, rowOn, name });
    db.setSessionHarness(c.sessionId, "codex");
    db.setEngineSessionId(c.sessionId, `codex-${c.sessionId}`);
    db.db.prepare("UPDATE sessions SET restricted_choice = ? WHERE id = ?").run(stored, c.sessionId);
    return c;
  }
  const onCodex = (c) => db.getSession(c.sessionId).harness === "codex";
  const forced = (c) => notices(c).filter((q) => q.id === `companion-restriction-forced:${c.sessionId}`);
  const stopped = async (c) => {
    host.stop(c.sessionId, "hard");
    for (let i = 0; i < 50 && host.isAlive(c.sessionId); i++) await new Promise((r) => setTimeout(r, 20));
  };
  const resumeThrows = (c) => { try { svc.resume(c.sessionId); return false; } catch { return true; } };

  for (const [label, shape, wanted, why] of [
    ["never asked, profile on", { profileOn: true, rowOn: false }, true, "because its profile says restricted"],
    ["stored on, row off", { profileOn: false, rowOn: false, stored: "on" }, true, "as you chose"],
    ["row on, profile off, no choice", { profileOn: false, rowOn: true }, true, null],
    ["stored off, profile on", { profileOn: true, rowOn: false, stored: "off" }, false, null],
    ["open question, profile on", { profileOn: true, rowOn: false, stored: "ask" }, false, null],
  ]) {
    const c = newCodex({ ...shape, name: `Forced ${label}` });
    const result = svc.resume(c.sessionId);
    check(`codex to claude, ${label}: row, spawn and result are ${wanted ? "restricted" : "unrestricted"}`,
      !onCodex(c) && row(c) === wanted && lastSpawn(c)?.restrictedTools === wanted && result.restrictedTools === wanted);
    check(`codex to claude, ${label}: the stored choice is untouched`, choice(c) === (shape.stored ?? null));
    check(`codex to claude, ${label}: ${why ? "one notice saying why" : "no notice"}`,
      why ? forced(c).length === 1 && forced(c)[0].body.includes(why) && forced(c)[0].body.includes("Restrict") && !forced(c)[0].body.includes("daemon")
        : forced(c).length === 0);
    await stopped(c);
  }
  {
    const c = newCodex({ profileOn: true, rowOn: false, name: "ForcedUnreadable" });
    const real = db.getProfile.bind(db);
    db.getProfile = (id) => { if (id === c.profileId) throw new Error("unreadable profile"); return real(id); };
    const spawns = host.capture.length;
    const threw = resumeThrows(c);
    db.getProfile = real;
    check("codex to claude, unreadable profile: no start, row untouched, no notice",
      threw && host.capture.length === spawns && onCodex(c) && !row(c) && forced(c).length === 0);
  }
  {
    const c = newCodex({ profileOn: true, rowOn: false, name: "ForcedSpawnFails" });
    const real = host.createPty.bind(host);
    host.createPty = () => { throw new Error("simulated spawn failure"); };
    const threw = resumeThrows(c);
    host.createPty = real;
    check("codex to claude, spawn fails: row untouched, no notice", threw && onCodex(c) && !row(c) && forced(c).length === 0);
    svc.resume(c.sessionId);
    check("codex to claude, spawn fails: the retry is restricted, one notice", !onCodex(c) && row(c) && forced(c).length === 1);
    await stopped(c);
  }
  {
    const c = newCodex({ profileOn: true, rowOn: false, name: "ForcedNoticeFails" });
    db.db.exec("CREATE TEMP TRIGGER refuse_notice BEFORE INSERT ON questions BEGIN SELECT RAISE(ABORT, 'refused'); END");
    let limit;
    const exit = new Promise((r) => { exitSeen.set(c.sessionId, r); limit = setTimeout(() => r(false), 3000); });
    const threw = resumeThrows(c);
    db.db.exec("DROP TRIGGER refuse_notice");
    const ended = await exit;
    clearTimeout(limit);
    check("codex to claude, notice fails: throws and the process it started ends", threw && ended === true);
    check("codex to claude, notice fails: the row is still codex and unrestricted", onCodex(c) && !row(c) && forced(c).length === 0);
    svc.resume(c.sessionId);
    check("codex to claude, notice fails: the next resume is restricted", !onCodex(c) && row(c) && lastSpawn(c)?.restrictedTools === true);
    await stopped(c);
  }
  {
    // Not a Companion's role: the move keeps the row's value, as before.
    const c = newCodex({ profileOn: true, rowOn: false, name: "ForcedManager" });
    db.db.prepare("UPDATE sessions SET role = 'manager' WHERE id = ?").run(c.sessionId);
    svc.resume(c.sessionId);
    check("codex to claude, a manager row: the row's value, no notice",
      !onCodex(c) && !row(c) && lastSpawn(c)?.restrictedTools === false && forced(c).length === 0);
    await stopped(c);
  }

  {
    // A session never set up as a Companion: restricted all the same, with nobody to tell.
    const c = newCodex({ profileOn: true, rowOn: false, name: "ForcedNoConfig" });
    db.deleteCompanionConfig(c.sessionId);
    const threw = resumeThrows(c);
    check("codex to claude, no companion config: restricted, no notice, no error",
      !threw && !onCodex(c) && row(c) && lastSpawn(c)?.restrictedTools === true && notices(c).length === 0);
    await stopped(c);
  }
  for (const [label, shape, wanted] of [
    ["row on, no choice", { profileOn: false, rowOn: true }, true],
    ["row off, no choice", { profileOn: true, rowOn: false }, false],
    ["stored on, row off", { profileOn: false, rowOn: false, stored: "on" }, true],
  ]) {
    const c = newCodex({ ...shape, name: `ForcedNoAgent ${label}` });
    const real = db.getAgent.bind(db);
    db.getAgent = (id) => (id === c.agentId ? undefined : real(id));
    svc.resume(c.sessionId);
    db.getAgent = real;
    check(`codex to claude, agent row missing, ${label}: ${wanted ? "restricted" : "unrestricted"}`,
      !onCodex(c) && row(c) === wanted && lastSpawn(c)?.restrictedTools === wanted);
    await stopped(c);
  }

  // ===== 18: the question's own notice closes with the question =====
  const askNotice = (c) => db.getQuestion(`companion-restriction-ask:${c.sessionId}`);
  const askOpen = (c) => !!askNotice(c) && !askNotice(c).dismissedAt;
  const askClosed = (c) => !!askNotice(c)?.dismissedAt;
  for (const answer of [true, false, null]) {
    const c = await newAsked(`Answer ${answer}`);
    check(`answer ${answer}: the question's notice is open before it`, askOpen(c));
    await put(c, answer);
    check(`answer ${answer}: and closed by it`, askClosed(c));
  }
  {
    const c = await newAsked("AnswerFails");
    db.db.exec("CREATE TEMP TRIGGER refuse_dismiss BEFORE UPDATE OF dismissed_at ON questions BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const res = await put(c, true);
    db.db.exec("DROP TRIGGER refuse_dismiss");
    check("a failing close: the answer is not stored either", res.statusCode === 500 && choice(c) === "ask" && !row(c) && askOpen(c));
  }
  {
    const c = await newAsked("LapseCloses");
    db.updateProfile(c.profileId, { restrictedTools: false });
    db.updateProfile(c.profileId, { restrictedTools: true });
    check("lapse of an open question closes its notice", choice(c) === null && askClosed(c));
    const lapse = () => notices(c).find((q) => q.body.includes("The open question about"));
    await reopen();
    check("the next open leaves the lapse notice open", !!lapse() && !lapse().dismissedAt);
  }
  {
    const c = await newAsked("RepairCloses");
    olderDaemonRestricts(c);
    await reopen();
    check("the repair closes the question's notice", askClosed(c));
  }
  {
    // What a version that did not close them leaves behind.
    const c = await newAsked("LeftBehind");
    db.db.prepare("UPDATE sessions SET restricted_choice = 'off' WHERE id = ?").run(c.sessionId);
    await reopen();
    check("a question notice left behind is closed at the open", askClosed(c));
  }

  // ===== 19: a question still open gets its notice at every open =====
  /** Asked, and configured by a version that files no notice. */
  async function newSilentlyAsked(name) {
    const c = await newAsked(name);
    db.db.prepare("DELETE FROM questions WHERE id = ?").run(`companion-restriction-ask:${c.sessionId}`);
    return c;
  }
  {
    const c = await newSilentlyAsked("NeverTold");
    await reopen();
    check("an open question without a notice gets one at the open", askOpen(c) && notices(c).length === 1);
    await reopen();
    check("and only one", notices(c).length === 1);
  }
  {
    const c = await newSilentlyAsked("NeverToldRestricted");
    olderDaemonRestricts(c);
    await reopen();
    const all = notices(c);
    check("never asked and found restricted: one closing notice that does not say the owner was asked",
      choice(c) === null && all.length === 1 && all[0].body.includes("It was still open") && !all[0].body.includes("You were asked"));
  }

  {
    const c = await newAsked("Dismissed");
    db.dismissNotices([`companion-restriction-ask:${c.sessionId}`], "2026-01-01T00:00:00.000Z");
    await reopen();
    check("a notice the owner dismissed stays dismissed and is not filed again",
      choice(c) === "ask" && notices(c).length === 1 && askNotice(c).dismissedAt === "2026-01-01T00:00:00.000Z");
  }

  // ===== 20: an answer from a stale page =====
  const answer = (c, value) => app.inject({ method: "PUT", url: url(c), payload: { restrictedTools: value, answersQuestion: true } });
  {
    const c = await newAsked("StaleAnswer");
    db.updateProfile(c.profileId, { restrictedTools: false });
    db.updateProfile(c.profileId, { restrictedTools: true });
    for (const value of [false, true]) {
      const res = await answer(c, value);
      check(`stale answer ${value}: 409 naming the closed question, nothing written`,
        res.statusCode === 409 && res.payload.includes("no longer open") && choice(c) === null && row(c));
    }
    // A page of an older version does not say it answers, and writes as before.
    check("a save that does not say it answers is not checked", (await put(c, false)).statusCode === 200 && choice(c) === "off" && !row(c));
  }
  {
    const c = await newAsked("LiveAnswer");
    const res = await answer(c, false);
    check("an answer to an open question is accepted", res.statusCode === 200 && choice(c) === "off" && askClosed(c));
  }
} finally {
  try { await app.close(); } catch { /* ignore */ }
  try { db.close(); } catch { /* ignore */ }
  cleanupPathSync(tmpHome);
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

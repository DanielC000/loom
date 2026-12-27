// Card f1338ba2: a restriction must not go with its profile. A restricted profile that an agent uses is not
// deleted (all three delete surfaces), and a re-pin of an agent whose profile is ALREADY gone keeps the
// restriction its row holds. A REAL Db, SessionService, MCP router and buildServer (app.inject) against a FAKE
// pty (PtyHost's createPty seam): no real claude, no daemon, no network.
//
// Not covered: a NEW session of an agent that already dangles starts unrestricted (stated in the decision record).
//
// Run: 1) build, 2) node packages/daemon/test/restricted-profile-delete.mjs
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("loom-rpd-");
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_GRACEFUL_GAP_MS = "50";
process.env.LOOM_GRACEFUL_RETRY_MS = "150";
process.env.LOOM_GRACEFUL_KILL_MS = "300";
process.env.LOOM_UPGRADE_BUSY_WAIT_MS = "300";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { PlatformMcpRouter } = await import("../dist/mcp/platform.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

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
const db = new Db();
const host = new SeamHost({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
});
const svc = new SessionService(db, host, new OrchestrationControl());
const stub = {};
const app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub });

const project = (id, name) => db.insertProject({ id, name, repoPath: cwd, vaultPath: cwd, config: {}, createdAt: now, archivedAt: null });
project("p1", "Home");
project("pOld", "Old");

const profile = (restrictedTools, extra = {}) => {
  const id = randomUUID();
  db.insertProfile({ id, name: `Rig ${id.slice(0, 6)}`, role: null, description: "", allowDelta: [], skills: null, model: null, icon: null, restrictedTools, ...extra });
  return id;
};
let position = 0;
const agent = (profileId, projectId = "p1", name = `Agent ${++position}`) => {
  const id = randomUUID();
  db.insertAgent({ id, projectId, name, startupPrompt: "", position: position++, profileId });
  return id;
};
/** A profile that is gone while its agents still name it: what an older Loom's delete leaves. */
const vanish = (profileId) => db.db.prepare("DELETE FROM profiles WHERE id = ?").run(profileId);
const bound = (agentId) => db.getAgent(agentId).profileId;

const restDelete = (id) => app.inject({ method: "DELETE", url: `/api/profiles/${id}` });
const platform = new PlatformMcpRouter(db, {});
const server = platform.buildServer("any-caller");
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await server.connect(serverT);
const client = new Client({ name: "restricted-profile-delete-test", version: "0" });
await client.connect(clientT);
const leadDelete = async (profileId) => JSON.parse((await client.callTool({ name: "profile_delete", arguments: { profileId } })).content[0].text);

const session = (id, agentId, role, extra = {}) => ({
  id, projectId: "p1", agentId, engineSessionId: null, title: null, cwd, processState: "exited", resumability: "unknown",
  busy: false, createdAt: now, lastActivity: now, lastError: null, role, restrictedTools: false, skills: null,
  connections: [], capabilities: [], ...extra,
});
db.insertSession(session("mgr", agent(profile(false)), "manager", { processState: "live" }));
const managerDelete = (id) => { try { return svc.deleteProfileAsManager("mgr", id); } catch (e) { return { error: e.message }; } };

/** A Companion that has run once, on its own profile, with `rowOn` on its row. */
function companion(rowOn, profileOn = true) {
  const profileId = profile(profileOn, { role: "assistant", browserTesting: true });
  const agentId = agent(profileId);
  const sessionId = randomUUID();
  const engineId = `eng-${sessionId}`;
  db.insertSession(session(sessionId, agentId, "assistant", { engineSessionId: engineId, resumability: "resumable", browserTesting: true }));
  db.setRestrictedTools(sessionId, rowOn);
  db.upsertCompanionConfig({ sessionId, botTokenBlob: "", channel: "telegram", allowedChatId: "1", chatScope: "dm",
    heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true, provisioned: true, name: "Juno" });
  const tpath = engineTranscriptPath(cwd, engineId);
  fs.mkdirSync(path.dirname(tpath), { recursive: true });
  fs.writeFileSync(tpath, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
  return { sessionId, agentId, profileId };
}
const row = (sessionId) => db.getSession(sessionId).restrictedTools === true;
const lastSpawn = (sessionId) => host.capture.filter((o) => o.sessionId === sessionId).at(-1);
const url = (sessionId) => `/api/companion/restricted-tools/${sessionId}`;
const put = (sessionId, value) => app.inject({ method: "PUT", url: url(sessionId), payload: { restrictedTools: value } });
const view = async (sessionId) => JSON.parse((await app.inject({ method: "GET", url: url(sessionId) })).payload);

try {
  // ===== the three delete surfaces =====
  {
    const p = profile(true);
    const a = agent(p, "p1", "Keeper");
    const res = await restDelete(p);
    const error = JSON.parse(res.payload).error ?? "";
    check("(R1) human delete of a restricted, used profile is 409", res.statusCode === 409);
    check("(R1) it names the agent and its project", error.includes("Keeper (Home)"));
    check("(R1) it names both ways out", error.includes("another profile") && error.includes("\"Restricted tools\" off on this profile"));
    check("(R1) profile and binding intact", !!db.getProfile(p) && bound(a) === p);
    check("(R7) a refused delete files no reach event", db.db.prepare("SELECT COUNT(*) AS n FROM orchestration_events WHERE kind = 'profile_grant_reach'").get().n === 0);

    const lead = await leadDelete(p);
    check("(R2) Lead profile_delete returns the refusal", typeof lead.error === "string" && lead.error.includes("Keeper") && !lead.deleted);
    check("(R2) intact", !!db.getProfile(p));
    const mgr = managerDelete(p);
    check("(R3) manager profile_delete refuses", typeof mgr.error === "string" && mgr.error.includes("Keeper") && !mgr.deleted);
    check("(R3) intact", !!db.getProfile(p));

    db.updateAgent(a, { profileId: profile(false) });
    const after = await restDelete(p);
    check("(R8) once the agent has another profile, the delete succeeds", after.statusCode === 200 && !db.getProfile(p));
  }
  {
    const p = profile(true);
    agent(p);
    db.updateProfile(p, { restrictedTools: false });
    check("(R8) flag switched off, then the delete succeeds", (await restDelete(p)).statusCode === 200 && !db.getProfile(p));
  }
  {
    const p = profile(true);
    agent(p, "pOld", "Sleeper");
    db.archiveProject("pOld");
    const res = await restDelete(p);
    const error = JSON.parse(res.payload).error ?? "";
    check("(R4) an agent of an archived project blocks the delete", res.statusCode === 409 && !!db.getProfile(p));
    check("(R4) the message says it is archived and how to reach it", error.includes("Sleeper (Old, archived)") && error.includes("restore the project"));
    // (R13) deleting that project takes its agents, and the profile is free.
    db.deleteProject("pOld");
    check("(R13) after the project is deleted, the profile can be deleted", (await restDelete(p)).statusCode === 200 && !db.getProfile(p));
  }
  {
    const open = profile(false);
    agent(open);
    const unused = profile(true);
    check("(R5) an unrestricted profile that is used still deletes", (await restDelete(open)).statusCode === 200 && !db.getProfile(open));
    check("(R5) a restricted profile nobody uses still deletes", (await restDelete(unused)).statusCode === 200 && !db.getProfile(unused));
  }
  {
    const p = profile(true);
    for (let i = 1; i <= 7; i++) agent(p, "p1", `Many ${i}`);
    const error = JSON.parse((await restDelete(p)).payload).error ?? "";
    check("(R14) a long list names five agents and counts the rest", (error.match(/Many \d \(Home\)/g) ?? []).length === 5 && error.includes("and 2 more"));
  }
  {
    const p = profile(false);
    const a = agent(p);
    const real = db.db.prepare.bind(db.db);
    db.db.prepare = (sql) => {
      if (sql.startsWith("SELECT name, restricted_tools AS v FROM profiles")) throw new Error("unreadable flag");
      return real(sql);
    };
    let threw = false;
    try { db.deleteProfile(p); } catch { threw = true; }
    db.db.prepare = real;
    check("(R6) a flag that cannot be read aborts the delete", threw && !!db.getProfile(p) && bound(a) === p);
  }

  // ===== an agent whose profile is already gone =====
  for (const [label, repin] of [
    ["live upgrade", (c) => svc.upgradeCompanionCapabilities(c.sessionId)],
    ["recycle", (c) => { db.setContextExhausted(c.sessionId, new Date().toISOString(), "Prompt is too long"); return svc.recycleCompanion(c.sessionId); }],
  ]) {
    const c = companion(true);
    vanish(c.profileId);
    await repin(c);
    check(`(R9) ${label}: the row stays restricted`, row(c.sessionId));
    check(`(R9) ${label}: the spawn is restricted`, lastSpawn(c.sessionId)?.restrictedTools === true);
    check(`(R9) ${label}: the grant still goes with the profile`, db.getSession(c.sessionId).browserTesting === false);
    host.stop(c.sessionId, "hard");
  }
  {
    const a = agent(profile(true));
    db.insertSession(session("lead-worker", a, "worker", { parentSessionId: "mgr" }));
    vanish(bound(a));
    const drift = svc.sessionGrantDrift("lead-worker");
    check("(R9) drift shows no lifted restriction", drift.restrictedTools.pinned === true && drift.restrictedTools.current === true);
    svc.repinSessionGrants("lead-worker");
    check("(R9) a grant re-pin keeps the restriction", row("lead-worker"));
  }
  {
    const off = companion(false);
    db.setCompanionRestriction(off.sessionId, "off", false);
    vanish(off.profileId);
    await svc.upgradeCompanionCapabilities(off.sessionId);
    check("(R10) the owner's off stays off", !row(off.sessionId) && lastSpawn(off.sessionId).restrictedTools === false);
    host.stop(off.sessionId, "hard");
    const lagging = companion(true);
    // An older Loom can leave this: the choice says off while the row still says on.
    db.setCompanionRestriction(lagging.sessionId, "off", true);
    vanish(lagging.profileId);
    await svc.upgradeCompanionCapabilities(lagging.sessionId);
    check("(R16) the owner's off wins over a restricted row", !row(lagging.sessionId) && lastSpawn(lagging.sessionId).restrictedTools === false);
    host.stop(lagging.sessionId, "hard");
    const on = companion(false, false);
    // The row lags behind the choice here, so "keep the row" alone would not pass.
    db.setCompanionRestriction(on.sessionId, "on", false);
    vanish(on.profileId);
    await svc.upgradeCompanionCapabilities(on.sessionId);
    check("(R10) the owner's on wins over an unrestricted row", row(on.sessionId) && lastSpawn(on.sessionId).restrictedTools === true);
    host.stop(on.sessionId, "hard");
  }
  {
    const c = companion(false);
    vanish(c.profileId);
    await svc.upgradeCompanionCapabilities(c.sessionId);
    check("(R15) a missing profile restricts nothing that was not restricted", !row(c.sessionId) && lastSpawn(c.sessionId).restrictedTools === false);
    host.stop(c.sessionId, "hard");
  }
  {
    const c = companion(true);
    vanish(c.profileId);
    const seen = await view(c.sessionId);
    check("(R11) the page is told the profile is missing", seen.profileMissing === true && seen.profileRestrictedTools === null);
    const res = await put(c.sessionId, null);
    check("(R11) \"use the profile's setting\" keeps a restricted row", res.statusCode === 200 && row(c.sessionId) && db.getRestrictedChoice(c.sessionId).choice === null);
    await put(c.sessionId, false);
    check("(R11) the owner can still switch it off", !row(c.sessionId));
    await put(c.sessionId, null);
    check("(R11) and following then keeps it off", !row(c.sessionId));
  }
  {
    const c = companion(true);
    db.updateAgent(c.agentId, { profileId: null });
    check("(R12) no profile is not a missing one", (await view(c.sessionId)).profileMissing === false);
    await svc.upgradeCompanionCapabilities(c.sessionId);
    check("(R12) an agent rebound to nothing follows that", !row(c.sessionId));
    host.stop(c.sessionId, "hard");
  }
} finally {
  await client.close();
  await app.close();
  db.close();
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
finishAndExit(failures === 0 ? 0 : 1);

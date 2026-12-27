// Card f6152255 — a profile's "Restricted tools" survives a run and a forced plain start, which drop its grants.
// Dropping a grant is safe; dropping a restriction is not.
//
// The observation point is the argv the REAL `PtyHost.createPty` builds: only its last step, `launchClaudePty`,
// is replaced by a fake pty, so no engine and no process of its own is started. A REAL Db + SessionService and a
// real temp git repo (for the run snapshot) drive it.
//
// Rows: (1) a run  (2) forced plain, both entries; grants still dropped  (3) an unrestricted agent is unchanged
// (4) the owner's switched-off Companion: resume, "/new" and fork leave it off  (5) a new row whose caller says
// false is restricted anyway  (6) a continuing row takes the SOURCE row's value, not the caller's  (7) a deleted
// profile adds nothing  (8) a lookup that throws: no row, or no spawn  (9) codex + restricted run is refused
// (10) the human runs routes give the value out  (11) worker_revive: the source row OR the profile.
//
// Not covered: the Companion's recycle and upgrade, which re-pin from the profile (card 2f59c92e); the line in
// index.ts that hands the reader to PtyHost (restricted-tools-wiring-pin.mjs); a real engine's reading of the flag.
//
// Run: 1) build, 2) node test/restricted-survives-run-and-plain.mjs
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { commitAll } from "./_git-commit.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("loom-rsr-");
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
// Never launched (launchClaudePty is replaced below); it only has to resolve as a binary.
process.env.LOOM_CLAUDE_BIN = process.execPath;
requireHermeticEnv();

const { ensureDirs } = await import("../dist/paths.js");
ensureDirs();
const { Db } = await import("../dist/db.js");
const { PtyHost, RESTRICTED_NATIVE_TOOLS } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { withCompanionSelfHeal } = await import("../dist/companion/revive.js");
const { InAppChannel, IN_APP_CHANNEL } = await import("../dist/companion/in-app.js");
const { CompanionController } = await import("../dist/companion/controller.js");

const repo = path.join(tmpHome, "repo");
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# restricted-survives\n");
execSync("git init -q", { cwd: repo });
commitAll(repo, "init", "-c user.email=r@loom -c user.name=r");

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "p1", name: "P", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });

const profile = (id, extra) => db.insertProfile({
  id, name: id, role: null, description: "", allowDelta: [], skills: null, model: null, icon: null, ...extra,
});
profile("profRestricted", { restrictedTools: true });
profile("profOpen", { restrictedTools: false });
profile("profComp", { role: "assistant", restrictedTools: true });
profile("profCodex", { restrictedTools: true, harness: "codex" }); // saved before the validator refused the pair
profile("profGone", { restrictedTools: true });
let position = 0;
const agent = (id, profileId) => db.insertAgent({
  id, projectId: "p1", name: id, startupPrompt: `PROMPT_${id}`, position: position++, profileId,
  endpoint: true, ioSchema: null, connections: ["conn-1"],
});
agent("agRestricted", "profRestricted");
agent("agOpen", "profOpen");
agent("agComp", "profComp");
agent("agCodex", "profCodex");
agent("agGone", "profGone");
// A profile gone while its agent still names it (an older Loom's delete): this one refuses that delete.
db.db.prepare("DELETE FROM profiles WHERE id = ?").run("profGone");

/** The real createPty, with a fake pty where node-pty would start the engine. */
class Host extends createSeamHost(PtyHost) {
  constructor(events, opts) { super(events, opts); this.launches = []; }
  createPty(opts, hookToken, mcpToken) {
    this.current = opts.sessionId;
    return PtyHost.prototype.createPty.call(this, opts, hookToken, mcpToken);
  }
  launchClaudePty(_bin, args) {
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
    this.launches.push({ sessionId: this.current, args: [...args], allow: settings.permissions?.allow ?? [] });
    return super.createPty({});
  }
  createCodexPty() { throw new Error("a codex spawn was attempted in a hermetic test"); }
}
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
// The same reader index.ts hands PtyHost.
const hostOpts = { getSessionRestrictedTools: (sid) => db.getSession(sid)?.restrictedTools === true };
const host = new Host(events, hostOpts);
const svc = new SessionService(db, host, new OrchestrationControl());

const lastLaunch = (sid) => [...host.launches].reverse().find((l) => l.sessionId === sid);
const disallowed = (sid) => {
  const args = lastLaunch(sid)?.args ?? [];
  const from = args.indexOf("--disallowedTools");
  if (from === -1) return [];
  const rest = args.slice(from + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end === -1 ? rest : rest.slice(0, end);
};
const restricted = (sid) => !!lastLaunch(sid) && RESTRICTED_NATIVE_TOOLS.every((t) => disallowed(sid).includes(t));
const untouched = (sid) => !!lastLaunch(sid) && !["Bash", "Edit", "Write"].some((t) => disallowed(sid).includes(t));

const giveTranscript = (sid) => {
  const eng = randomUUID();
  db.setEngineSessionId(sid, eng);
  const file = engineTranscriptPath(repo, eng);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
};
const row = (id, extra) => ({
  id, projectId: "p1", agentId: "agRestricted", engineSessionId: null, title: null, cwd: repo,
  processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
  restrictedTools: false, ...extra,
});

try {
  // (1) a run
  const run = await svc.startRun({ agentId: "agRestricted", input: { q: 1 } });
  check("(1) a restricted agent's run spawns without the restricted tools", restricted(run.session.id));
  check("(1) the run's row holds the restriction", db.getSession(run.session.id).restrictedTools === true);
  check("(1) the run can still answer: mcp__loom-run is allowed and not disallowed",
    lastLaunch(run.session.id).allow.some((a) => a.startsWith("mcp__loom-run")) && !disallowed(run.session.id).some((t) => t.startsWith("mcp__loom-run")));
  check("(1) the run keeps reading its snapshot", !["Read", "Glob", "Grep"].some((t) => disallowed(run.session.id).includes(t)));

  // (2) forced plain: the spawn the Lead's, the setup agent's and the Companion's session_spawn make, and the human one.
  const viaSpawn = svc.spawnSessionAsPlatform("p1", "agRestricted", "plain");
  const viaRest = await svc.startNewWithPrefetch("agRestricted", { forcePlain: true, humanInteractive: true });
  for (const [label, s] of [["session_spawn", viaSpawn], ["the human route", viaRest]]) {
    const stored = db.getSession(s.id);
    check(`(2) forced plain by ${label}: spawns without the restricted tools`, restricted(s.id));
    check(`(2) forced plain by ${label}: row restricted, still role-less`, stored.restrictedTools === true && !stored.role);
    check(`(2) forced plain by ${label}: the grants are still dropped`,
      stored.connections.length === 0 && stored.capabilities.length === 0);
  }

  // (3) an agent without the flag
  const openRun = await svc.startRun({ agentId: "agOpen", input: {} });
  const openPlain = svc.spawnSessionAsPlatform("p1", "agOpen", "plain");
  check("(3) unrestricted run: keeps its tools, row false", untouched(openRun.session.id) && db.getSession(openRun.session.id).restrictedTools === false);
  check("(3) unrestricted plain: keeps its tools, row false", untouched(openPlain.id) && db.getSession(openPlain.id).restrictedTools === false);

  // (4) the owner's Companion: the profile has the flag, the owner switched the row off.
  const comp = svc.startNew("agComp");
  check("(4) control: a fresh Companion starts restricted", restricted(comp.id));
  db.setRestrictedTools(comp.id, false);
  giveTranscript(comp.id);
  host.stop(comp.id, "hard");
  svc.resume(comp.id);
  check("(4) resume leaves it off", untouched(comp.id) && db.getSession(comp.id).restrictedTools === false);

  db.upsertCompanionConfig({
    sessionId: comp.id, botTokenBlob: "", channel: IN_APP_CHANNEL, allowedChatId: comp.id, chatScope: "dm",
    heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true, name: "Aria",
  });
  db.upsertCompanionBinding({ sessionId: comp.id, channel: IN_APP_CHANNEL, chatId: comp.id, scope: "dm" });
  const controller = new CompanionController({
    db,
    submitTurn: withCompanionSelfHeal((sid, text) => host.enqueueStdin(sid, text, "system"), { resume: (sid) => { svc.resume(sid); } }),
    pty: host, hooks: { companionSessionIds: new Set() }, env: {},
    inApp: new InAppChannel({ record: () => {} }),
    resolveEffective: () => [{
      botToken: null, allowedChatId: comp.id, sessionId: comp.id, chatScope: "dm",
      homeChannel: IN_APP_CHANNEL, homeChatId: comp.id, heartbeatIntervalMinutes: 0, heartbeatPrompt: "p",
    }],
  });
  await controller.reconcile();
  const spawnsBefore = host.launches.length;
  const rowsBefore = db.listSessions("agComp").length;
  const ack = await controller.handleInAppInbound(comp.id, "/new");
  check("(4) control: \"/new\" was handled as the command", ack?.reason === "command" && ack?.command === "new");
  check("(4) \"/new\" starts no process and adds no row", host.launches.length === spawnsBefore && db.listSessions("agComp").length === rowsBefore);
  check("(4) \"/new\" leaves it off", db.getSession(comp.id).restrictedTools === false);

  const fork = svc.forkSession(comp.id);
  check("(4) a fork of it stays off", untouched(fork.id) && db.getSession(fork.id).restrictedTools === false);

  // (5) a start path written later, which says false for a restricted agent.
  db.insertSession(row("new-says-false", {}));
  check("(5) a new row is restricted although its caller said false", db.getSession("new-says-false").restrictedTools === true);

  // (6) a continuing row: the SOURCE row's stored value, whatever the caller says. Agent is restricted throughout.
  db.insertSession(row("src-off", {}));
  db.setRestrictedTools("src-off", false);
  db.insertSession(row("src-on", { restrictedTools: true }));
  db.insertSession(row("rec-off", { restrictedTools: true, recycledFrom: "src-off" }));
  db.insertSession(row("rec-on", { restrictedTools: false, recycledFrom: "src-on" }));
  db.insertSession(row("fork-off", { restrictedTools: true }), { continuesSessionId: "src-off" });
  db.insertSession(row("fork-on", { restrictedTools: false }), { continuesSessionId: "src-on" });
  db.insertRecycleSuccessor(row("succ-off", { restrictedTools: true, recycledFrom: "src-off" }), "src-off");
  for (const [id, want] of [["rec-off", false], ["rec-on", true], ["fork-off", false], ["fork-on", true], ["succ-off", false]]) {
    check(`(6) ${id}: takes the source row's value (${want})`, db.getSession(id).restrictedTools === want);
  }
  db.insertSession(row("unknown-source", { recycledFrom: "no-such-row" }));
  check("(6) a source that is not there is a new start: restricted", db.getSession("unknown-source").restrictedTools === true);

  // (11) worker_revive: a NEW row that takes over a merged worker's conversation. Restricted if the source row is,
  // OR the agent's current profile is. It goes through the real reviveWorker and createPty.
  db.setProjectConfig("p1", { orchestration: { maxConcurrentWorkers: 50 } });
  db.insertSession(row("mgr", { agentId: "agOpen", role: "manager", processState: "live" }));
  profile("profRevOff", { restrictedTools: false });
  profile("profRevGone", { restrictedTools: true });
  profile("profRevOn", { restrictedTools: true });
  // No agent connections: a worker spawn refuses an agent that carries them.
  for (const [id, profileId] of [["agRevOff", "profRevOff"], ["agRevGone", "profRevGone"], ["agRevOn", "profRevOn"], ["agRevNone", "profOpen"]]) {
    db.insertAgent({ id, projectId: "p1", name: id, startupPrompt: `PROMPT_${id}`, position: position++, profileId });
  }
  db.db.prepare("DELETE FROM profiles WHERE id = ?").run("profRevGone");
  let taskNo = 0;
  const task = (title) => {
    const id = randomUUID();
    db.insertTask({ id, projectId: "p1", title, body: "", columnKey: "backlog", position: ++taskNo, priority: "p2", createdAt: now, updatedAt: now });
    return id;
  };
  const revive = async (name, agentId, sourceRestricted) => {
    const original = task(`feat(x): landed ${name}`);
    const src = `src-${name}`;
    db.insertSession(row(src, { agentId, role: "worker", parentSessionId: "mgr", taskId: original }));
    db.setRestrictedTools(src, sourceRestricted);
    giveTranscript(src);
    db.appendEvent({ id: `ev-${src}`, ts: now, managerSessionId: "mgr", workerSessionId: src, taskId: original, kind: "merge_done", detail: {} });
    return svc.reviveWorker("mgr", { workerSessionId: src, taskId: task(`fix(x): follow up ${name}`) });
  };
  for (const [name, agentId, sourceRestricted, want, label] of [
    ["flag-off", "agRevOff", true, true, "source restricted, flag off in the profile"],
    ["profile-gone", "agRevGone", true, true, "source restricted, profile deleted"],
    ["profile-on", "agRevOn", false, true, "source off, profile restricted since"],
    ["both-off", "agRevNone", false, false, "source off, profile off"],
  ]) {
    const revived = await revive(name, agentId, sourceRestricted);
    check(`(11) revive, ${label}: argv ${want ? "restricted" : "keeps its tools"}`, want ? restricted(revived.id) : untouched(revived.id));
    check(`(11) revive, ${label}: row ${want}`, db.getSession(revived.id).restrictedTools === want);
  }
  // A source row that is gone: the new-start rule.
  db.insertSession(row("revive-gone-on", {}), { revivesSessionId: "no-such-row" });
  db.insertSession(row("revive-gone-off", { agentId: "agOpen" }), { revivesSessionId: "no-such-row" });
  check("(11) revive with no source row: the profile decides", db.getSession("revive-gone-on").restrictedTools === true && db.getSession("revive-gone-off").restrictedTools === false);

  // (7) a deleted profile adds nothing, as on every other start today.
  const gone = await svc.startRun({ agentId: "agGone", input: {} });
  check("(7) a deleted profile: the run starts, unrestricted", untouched(gone.session.id));

  // (8) a lookup that throws
  const realRestriction = db.getAgentProfileRestriction;
  db.getAgentProfileRestriction = () => { throw new Error("profile row unreadable"); };
  let insertError = null;
  try { db.insertSession(row("lookup-throws", {})); } catch (e) { insertError = e; } finally { db.getAgentProfileRestriction = realRestriction; }
  check("(8) a profile lookup that throws fails the insert and writes no row",
    /profile row unreadable/.test(insertError?.message ?? "") && !db.getSession("lookup-throws"));
  const blind = new Host(events, { getSessionRestrictedTools: () => { throw new Error("session row unreadable"); } });
  const blindSvc = new SessionService(db, blind, new OrchestrationControl());
  let spawnError = null;
  try { blindSvc.spawnSessionAsPlatform("p1", "agOpen", "plain"); } catch (e) { spawnError = e; }
  check("(8) a session row that cannot be read at the spawn refuses it",
    /session row unreadable/.test(spawnError?.message ?? "") && blind.launches.length === 0);

  // (9) codex cannot remove single tools
  const launchesBefore = host.launches.length;
  let codexError = null;
  try { await svc.startRun({ agentId: "agCodex", input: {} }); } catch (e) { codexError = e; }
  const refused = db.listRuns("p1").find((r) => r.agentId === "agCodex");
  check("(9) a restricted run on codex is refused, naming what the owner can change",
    /harness to claude/.test(codexError?.message ?? "") && /Restricted tools/.test(codexError?.message ?? ""));
  check("(9) nothing was spawned", host.launches.length === launchesBefore);
  check("(9) the refusal is recorded as a failed run with no session",
    refused?.status === "failed" && refused?.sessionId === null && /harness to claude/.test(refused?.error ?? ""));

  // (10) what the owner sees
  const stub = {};
  const app = await buildServer({ db, pty: stub, sessions: svc, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
  try {
    const list = (await app.inject({ method: "GET", url: "/api/projects/p1/runs" })).json();
    const value = (id) => list.find((r) => r.id === id)?.restrictedTools;
    check("(10) the runs list says which run lost the tools", value(run.run.id) === true && value(openRun.run.id) === false);
    check("(10) a run with no session row says null", value(refused.id) === null);
    const one = (await app.inject({ method: "GET", url: `/api/projects/p1/runs/${run.run.id}` })).json();
    check("(10) the single-run route says it too", one.restrictedTools === true);
  } finally {
    await app.close();
  }
} finally {
  db.close();
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);

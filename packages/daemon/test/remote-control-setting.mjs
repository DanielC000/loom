import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 64cba82c — the per-project / per-agent Remote Control tri-state. No real claude, codex or daemon.
//   (1) resolution: all 9 agent x project combinations, pure and pinned on an inserted session row.
//   (2) settings file: inherit carries no key and differs from on/off by that one key only.
//   (3) the REAL createPty writes the ROW's pin (win32 only: node.exe stands in for claude).
//   (4) the pin survives resume, fork and the three recycles while both settings are flipped.
//   (5) human-only: validators, project_configure and agent_update/agent_create on every router.
//   (6) REST: the human PATCH routes, the read for the UI, and the user-level value.
// NOT COVERED: that the claude CLI honours the key (measured in decision a3ec84ff), the web UI, and the
// daemon's own index.js wiring (remote-control-wiring-pin.mjs).
//
// Run: 1) build, 2) node test/remote-control-setting.mjs
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, mkdtempManaged, registerForCleanup, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const tmpHome = useOwnLoomHome("loom-rcs-");
requireHermeticEnv();
const claudeConfigDir = path.join(tmpHome, "claude-config");
fs.mkdirSync(claudeConfigDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.env.LOOM_CLAUDE_BIN = process.execPath;

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { PlatformMcpRouter, validateProjectConfigOverride, validateAgentProjectConfigOverride } = await import("../dist/mcp/platform.js");
const { SetupMcpRouter } = await import("../dist/mcp/setup.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { writeSessionSettings } = await import("../dist/pty/claude-settings.js");
const { engineTranscriptPath } = await import("../dist/pty/claude-transcript.js");
const { ensureDirs, SETTINGS_DIR, WORKTREES_DIR } = await import("../dist/paths.js");
const { resolveRemoteControl, resolveConfig } = await import("@loom/shared");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
ensureDirs();
registerForCleanup(WORKTREES_DIR);

const repo = mkdtempManaged("loom-rcs-repo-");
fs.writeFileSync(path.join(repo, "README.md"), "# remote-control-setting test\n");
execSync("git init -q", { cwd: repo });
commitAll(repo, "init", "-c user.email=rcs@loom -c user.name=rcs");

const now = new Date().toISOString();
const db = new Db();
const base = { orchestration: { maxConcurrentWorkers: 50 } };
db.insertProject({ id: "pR", name: "R", repoPath: repo, vaultPath: repo, config: base, createdAt: now, archivedAt: null });
for (const role of ["worker", "manager", "platform"]) {
  db.insertProfile({ id: `prof-${role}`, name: role, role, description: "", allowDelta: [], skills: null, model: null, icon: null });
  db.insertAgent({ id: `a-${role}`, projectId: "pR", name: `agent ${role}`, startupPrompt: "P", position: 0, profileId: `prof-${role}` });
}
db.insertAgent({ id: "a-mcp", projectId: "pR", name: "mcp target", startupPrompt: "P", position: 1, profileId: null });
// An end-user install (LOOM_DEV unset) lets only the setup home's Lead hold the platform role.
db.insertProject({ id: "pS", name: "Platform", repoPath: repo, vaultPath: repo, config: base, createdAt: now, archivedAt: null, reserved: true });
db.insertAgent({ id: "a-lead", projectId: "pS", name: "Platform", startupPrompt: "P", position: 0, profileId: "prof-platform" });
db.setMeta("setup.homeProjectId", "pS");
db.setMeta("setup.platformLeadAgentId", "a-lead");

const setProject = (v) => { for (const p of ["pR", "pS"]) db.setProjectConfig(p, v === "inherit" ? base : { ...base, remoteControl: v }); };
const setAgent = (v, id = "a-worker") => db.updateAgent(id, { remoteControl: v });
const setBoth = (agent, project) => { for (const id of ["a-worker", "a-manager", "a-platform", "a-lead", "a-assistant"]) setAgent(agent, id); setProject(project); };
// isLoomDev() reads the env live; run `fn` as one kind of install, then restore the ambient value.
const asInstall = async (dev, fn) => {
  const ambient = process.env.LOOM_DEV;
  process.env.LOOM_DEV = dev ? "1" : "0";
  try { return await fn(); } finally {
    if (ambient === undefined) delete process.env.LOOM_DEV; else process.env.LOOM_DEV = ambient;
  }
};
// [install, agent, project] a platform-lead recycle is legitimate for on each.
const LEADS = [["dev", "a-platform", "pR"], ["end-user", "a-lead", "pS"]];

let n = 0;
const seed = (role, agentId, extra = {}) => {
  const id = `${role}-${++n}`;
  db.insertSession({
    id, projectId: "pR", agentId, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown",
    busy: false, createdAt: now, lastActivity: now, lastError: null, role, gen: 0, ...extra,
  });
  return id;
};
const pinOf = (id) => db.getSession(id).remoteControl;

// ============ (1) resolution ============
const SETTINGS = ["inherit", "on", "off"];
const expected = (agent, project) => (agent !== "inherit" ? agent : project !== "inherit" ? project : null);
check("(1) the default is inherit", resolveConfig(undefined).remoteControl === "inherit" && resolveConfig({}).remoteControl === "inherit");
for (const agent of SETTINGS) {
  for (const project of SETTINGS) {
    setBoth(agent, project);
    const want = expected(agent, project);
    check(`(1) agent=${agent} project=${project} resolves to ${want}`, resolveRemoteControl(agent, project) === want);
    check(`(1) agent=${agent} project=${project} pins ${want} on a new row`, pinOf(seed("worker", "a-worker")) === want);
  }
}
setBoth("inherit", "inherit");

// ============ (2) settings file ============
const permission = { mode: "acceptEdits", allow: [], deny: [] };
const write = (...rc) => {
  const file = writeSessionSettings("rcs-file", permission, "tok", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, ...rc);
  return fs.readFileSync(file, "utf8");
};
const inheritText = write();
check("(2) inherit writes no remoteControlAtStartup key", !inheritText.includes("remoteControlAtStartup"));
check("(2) an explicit undefined is byte-identical to the omitted argument", write(undefined) === inheritText);
for (const value of [true, false]) {
  const parsed = JSON.parse(write(value));
  check(`(2) ${value} is written as remoteControlAtStartup:${value}`, parsed.remoteControlAtStartup === value);
  delete parsed.remoteControlAtStartup;
  check(`(2) ${value}: removing that one key gives the inherit file byte for byte`, JSON.stringify(parsed, null, 2) === inheritText);
}

// ============ (3) the REAL createPty ============
if (process.platform === "win32") {
  // The real createPty; only the post-spawn/exit OS process-table queries are stubbed (seconds each).
  class RealCreatePtyHost extends PtyHost {
    reapExitedDescendants() {}
    sweepOrphanedDescendants() {}
    async captureRootCreationRow() { return null; }
    async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  }
  const host = new RealCreatePtyHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} },
    { getSessionRemoteControl: (sid) => db.getSession(sid)?.remoteControl ?? null });
  for (const [agent, want] of [["inherit", undefined], ["on", true], ["off", false]]) {
    setBoth(agent, "inherit");
    const id = seed("worker", "a-worker");
    setBoth("inherit", "inherit"); // the settings changed after the pin; the file must follow the ROW
    try {
      host.spawn({ sessionId: id, cwd: tmpHome, permission: { ...permission, startupModeCycles: 2 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker" });
      const settings = JSON.parse(fs.readFileSync(path.join(SETTINGS_DIR, `${id}.json`), "utf8"));
      check(`(3) a REAL createPty for a row pinned from agent=${agent} writes ${want}`,
        want === undefined ? !("remoteControlAtStartup" in settings) : settings.remoteControlAtStartup === want);
    } finally {
      try { host.stop(id, "hard"); } catch { /* best-effort cleanup */ }
    }
  }
} else {
  console.log("WARN  SKIP  (3) the node.exe-for-claude substitution is only verified on Windows");
}

// ============ (4) the pin survives resume / fork / recycle ============
const reads = [];
class SeamHost extends createSeamHost(PtyHost) {
  createPty(opts) { reads.push({ id: opts.sessionId, rc: this.getSessionRemoteControl(opts.sessionId) }); return super.createPty(opts); }
  stop() {}
  isAlive() { return false; }
}
const svc = new SessionService(db, new SeamHost({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
}, { getSessionRemoteControl: (sid) => db.getSession(sid)?.remoteControl ?? null }), new OrchestrationControl());
const readOf = (id) => reads.filter((r) => r.id === id).pop()?.rc;
const resumable = (id) => {
  const engine = `rcs-eng-${id}`;
  db.setEngineSessionId(id, engine);
  db.setProcessState(id, "exited");
  const file = engineTranscriptPath(db.getSession(id).cwd, engine);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: "user", message: { content: "hi" } })}\n`);
};

const worktrees = [];
try {
  // Each case: pin from the settings, then change the PROJECT and re-spawn every way. A recycle successor
  // re-resolves the current setting; fork and resume keep the source's pin.
  db.insertProfile({ id: "prof-assistant", name: "assistant", role: "assistant", description: "", allowDelta: [], skills: null, model: null, icon: null });
  db.insertAgent({ id: "a-assistant", projectId: "pR", name: "agent assistant", startupPrompt: "P", position: 2, profileId: "prof-assistant" });
  for (const [started, flipped] of [["on", "off"], ["inherit", "off"], ["off", "inherit"], ["inherit", "on"]]) {
    const want = started === "inherit" ? null : started;
    const now2 = flipped === "inherit" ? null : flipped;
    const taskId = `task-${++n}`;
    db.insertTask({ id: taskId, projectId: "pR", title: `T${n}`, body: "", columnKey: "todo", position: 1, createdAt: now, updatedAt: now });
    setBoth(started, "inherit");
    const boss = seed("manager", "a-manager");
    const worker = await svc.spawnWorker(boss, { taskId, agentId: "a-worker", kickoffPrompt: "KICK" });
    worktrees.push(worker.worktreePath);
    const mgr = seed("manager", "a-manager");
    const leads = LEADS.map(([install, agentId, projectId]) => [install, seed("platform", agentId, { projectId })]);
    const solo = seed("worker", "a-worker");
    check(`(4) ${want}: a spawned worker pins it and the spawn path reads it`, pinOf(worker.id) === want && readOf(worker.id) === want);

    const companion = seed("assistant", "a-assistant");
    db.setContextExhausted(companion, now, "exhausted");
    check(`(4) ${want}: a new companion row pins it`, pinOf(companion) === want);

    setBoth("inherit", flipped);
    const label = `${want} then project ${flipped}`;
    const w2 = await svc.recycleWorker(boss, worker.id, "handoff");
    check(`(4) ${label}: worker recycle successor pins ${now2}`, pinOf(w2.id) === now2 && readOf(w2.id) === now2);
    const m2 = await svc.recycleManager(mgr, "handoff");
    check(`(4) ${label}: manager recycle successor pins ${now2}`, pinOf(m2.id) === now2 && readOf(m2.id) === now2);
    for (const [install, lead] of leads) {
      const l2 = await asInstall(install === "dev", () => svc.recyclePlatformLead(lead, "handoff"));
      check(`(4) ${label}: platform-lead recycle successor pins ${now2} (${install} install)`, pinOf(l2.id) === now2 && readOf(l2.id) === now2);
    }
    await svc.recycleCompanion(companion);
    check(`(4) ${label}: companion recycle re-pins its row to ${now2}`, pinOf(companion) === now2 && readOf(companion) === now2);
    resumable(solo);
    const fork = svc.forkSession(solo);
    check(`(4) ${want}: fork keeps it`, fork.id !== solo && pinOf(fork.id) === want && readOf(fork.id) === want);
    await svc.resume(solo);
    check(`(4) ${want}: resume keeps it`, pinOf(solo) === want && readOf(solo) === want);
    check(`(4) CONTROL: a FRESH row under the changed settings pins ${now2}`, pinOf(seed("worker", "a-worker")) === now2);
  }
} finally {
  const { removeWorktree } = await import("../dist/git/worktrees.js");
  for (const wt of worktrees) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } }
}
setBoth("inherit", "inherit");
// Without this the end-user legs above could be running as a dev install.
const stray = seed("platform", "a-platform");
const refused = await asInstall(false, () => svc.recyclePlatformLead(stray, "handoff").then(() => "", (e) => e.message));
check("(4) CONTROL: an end-user install refuses to recycle a Lead outside the setup home", /restricted to the seeded/.test(refused));

// ============ (5) human-only ============
for (const v of SETTINGS) check(`(5) the human validator accepts ${v}`, validateProjectConfigOverride({ remoteControl: v }).ok === true);
check("(5) the human validator rejects another value", validateProjectConfigOverride({ remoteControl: true }).ok === false);
for (const v of SETTINGS) {
  const r = validateAgentProjectConfigOverride({ remoteControl: v });
  check(`(5) the AGENT validator rejects remoteControl:${v}`, r.ok === false && /remoteControl/.test(r.error));
}

const connect = async (server) => {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "remote-control-setting-test", version: "0" });
  await client.connect(clientT);
  return async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: r.isError === true, text: r.content?.[0]?.text ?? "" };
  };
};
const routers = {
  manager: await connect(new OrchestrationMcpRouter(db, svc).buildServer(seed("manager", "a-manager"), "manager")),
  platform: await connect(new PlatformMcpRouter(db, svc).buildServer()),
  setup: await connect(new SetupMcpRouter(db, svc).buildServer("SETUP")),
};

setAgent("off", "a-mcp");
for (const [name, call] of Object.entries(routers)) {
  const r = await call("agent_update", { agentId: "a-mcp", remoteControl: "on" });
  check(`(5) ${name} agent_update refuses remoteControl`, /remoteControl/.test(r.text) && (r.isError || /error/i.test(r.text)));
  check(`(5) ${name} agent_update left the agent's value alone`, db.getAgent("a-mcp").remoteControl === "off");
  const ok = await call("agent_update", { agentId: "a-mcp", appendToStartupPrompt: name });
  check(`(5) CONTROL: ${name} agent_update without the key does write`, !ok.isError && db.getAgent("a-mcp").startupPrompt.includes(name));
}
for (const name of ["platform", "setup"]) {
  const before = db.listAgents("pR").length;
  const r = await routers[name]("agent_create", { projectId: "pR", name: `made by ${name}`, startupPrompt: "x", remoteControl: "on" });
  check(`(5) ${name} agent_create refuses remoteControl and creates nothing`, /remoteControl/.test(r.text) && db.listAgents("pR").length === before);
}

// A clone keeps "off" and drops "on", on both agent-reachable clone tools.
for (const [source, want] of [["off", "off"], ["on", "inherit"], ["inherit", "inherit"]]) {
  setAgent(source, "a-mcp");
  const one = await routers.platform("agent_clone", { sourceAgentId: "a-mcp", targetProjectId: "pR", nameOverride: `clone ${source}` });
  const many = await routers.platform("agent_clone_batch", { sourceAgentId: "a-mcp", targets: [{ targetProjectId: "pR", nameOverride: `batch ${source}` }] });
  for (const [tool, name, r] of [["agent_clone", `clone ${source}`, one], ["agent_clone_batch", `batch ${source}`, many]]) {
    const clone = db.listAgents("pR").find((a) => a.name === name);
    check(`(5) ${tool} of a "${source}" agent is "${want}"`, !r.isError && !!clone && clone.remoteControl === want);
  }
}

setProject("off");
for (const name of ["platform", "setup"]) {
  const r = await routers[name]("project_configure", { projectId: "pR", config: { remoteControl: "on" } });
  check(`(5) ${name} project_configure refuses remoteControl`, /remoteControl/.test(r.text));
  check(`(5) ${name} project_configure left the stored value alone`, db.getProject("pR").config.remoteControl === "off");
}
for (const args of [{ unset: ["remoteControl"] }, { replace: true, config: { docLint: false } }]) {
  const r = await routers.platform("project_configure", { projectId: "pR", ...args });
  check(`(5) platform project_configure cannot clear it (${Object.keys(args)[0]})`, /remoteControl/.test(r.text) && db.getProject("pR").config.remoteControl === "off");
}

// ============ (6) REST ============
setBoth("inherit", "inherit");
for (const a of db.listAgents("pR")) setAgent("inherit", a.id); // including section (5)'s clones
const stub = {};
const app = await buildServer({
  db, pty: { enqueueStdin: () => ({ delivered: true }) }, sessions: stub, mcp: stub, orchMcp: stub,
  platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub,
});
const view = async () => (await app.inject({ method: "GET", url: "/api/projects/pR/remote-control" })).json();
const settingsFile = path.join(claudeConfigDir, "settings.json");

const patched = await app.inject({ method: "PATCH", url: "/api/projects/pR/config", payload: { remoteControl: "on" } });
check("(6) the human project-config PATCH stores it", patched.statusCode === 200 && db.getProject("pR").config.remoteControl === "on");
const agentPatched = await app.inject({ method: "POST", url: "/api/agents/a-worker", payload: { remoteControl: "off" } });
check("(6) the human agent PATCH stores it and returns it", agentPatched.statusCode === 200 && db.getAgent("a-worker").remoteControl === "off" && agentPatched.json().remoteControl === "off");
const bad = await app.inject({ method: "POST", url: "/api/agents/a-worker", payload: { remoteControl: "maybe" } });
check("(6) a bad agent value is a 400 and writes nothing", bad.statusCode === 400 && db.getAgent("a-worker").remoteControl === "off");
const v1 = await view();
check("(6) the read reports the project value and ONLY the overriding agent",
  v1.project === "on" && JSON.stringify(v1.agentOverrides) === JSON.stringify([{ agentId: "a-worker", agentName: "agent worker", setting: "off" }]));
check("(6) no user settings file ⇒ unknown", v1.userSetting === "unknown");
for (const [content, want] of [
  [{ remoteControlAtStartup: true, env: { SECRET_KEY: "sk-rcs-secret" } }, "on"],
  [{ remoteControlAtStartup: false }, "off"],
  [{ remoteControlAtStartup: "yes" }, "unknown"],
  [{}, "unknown"],
]) {
  fs.writeFileSync(settingsFile, JSON.stringify(content));
  const v = await view();
  check(`(6) user setting ${JSON.stringify(content.remoteControlAtStartup)} ⇒ ${want}`, v.userSetting === want);
  check("(6) the response carries nothing else from that file", !JSON.stringify(v).includes("sk-rcs-secret"));
}
fs.writeFileSync(settingsFile, "{not json");
check("(6) an unparsable user settings file ⇒ unknown", (await view()).userSetting === "unknown");

// A symlinked settings.json (a dotfiles setup) is followed. A stand-in runs on every host: lstat calls the
// path a link while stat still sees the file, so only a link-following read can answer.
fs.writeFileSync(settingsFile, JSON.stringify({ remoteControlAtStartup: false }));
const realLstat = fs.lstatSync;
let lstatAsLink;
fs.lstatSync = (p, ...rest) => {
  const st = realLstat(p, ...rest);
  if (path.resolve(String(p)) === path.resolve(settingsFile)) lstatAsLink = Object.assign(Object.create(st), { isSymbolicLink: () => true });
  else return st;
  return lstatAsLink;
};
try {
  check("(6) a settings.json that lstat reports as a link is still read", (await view()).userSetting === "off");
} finally {
  fs.lstatSync = realLstat;
}
const linkTarget = path.join(tmpHome, "dotfiles-settings.json");
fs.writeFileSync(linkTarget, JSON.stringify({ remoteControlAtStartup: true }));
fs.rmSync(settingsFile);
try {
  fs.symlinkSync(linkTarget, settingsFile, "file");
  check("(6) a real symlinked settings.json is followed", fs.lstatSync(settingsFile).isSymbolicLink() && (await view()).userSetting === "on");
  fs.rmSync(settingsFile);
} catch (e) {
  if (e.code !== "EPERM") throw e;
  console.log("WARN  SKIP  (6) real symlink: this host may not create file symlinks (EPERM)");
}
const cleared = await app.inject({ method: "POST", url: "/api/agents/a-worker", payload: { remoteControl: "inherit" } });
check("(6) inherit clears the agent override", cleared.statusCode === 200 && (await view()).agentOverrides.length === 0);
check("(6) an unknown project is a 404", (await app.inject({ method: "GET", url: "/api/projects/nope/remote-control" })).statusCode === 404);
await app.close();

// ============ (7) migrating a database from before this card ============
{
  const file = path.join(tmpHome, "legacy.db");
  const old = new Db(file);
  old.insertProject({ id: "pL", name: "L", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
  old.insertAgent({ id: "aL", projectId: "pL", name: "legacy", startupPrompt: "P", position: 0, profileId: null });
  old.insertSession({
    id: "sL", projectId: "pL", agentId: "aL", engineSessionId: null, title: null, cwd: repo, processState: "exited",
    resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0,
  });
  const has = (handle, table) => handle.db.pragma(`table_info(${table})`).some((c) => c.name === "remote_control");
  for (const table of ["agents", "sessions"]) old.db.exec(`ALTER TABLE ${table} DROP COLUMN remote_control`);
  check("(7) CONTROL: the legacy database has neither column", !has(old, "agents") && !has(old, "sessions"));
  old.close();
  const migrated = new Db(file);
  check("(7) reopening adds both columns", has(migrated, "agents") && has(migrated, "sessions"));
  check("(7) a legacy session pins null and a legacy agent is inherit",
    migrated.getSession("sL").remoteControl === null && migrated.getAgent("aL").remoteControl === "inherit");
  migrated.close();
}

db.close();
console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);

import "./_guard.mjs";
// Card 81321f54 — a grant change that lands INSIDE an await of a spawn/recycle must reach the row AND the spawn opts:
//   (S) worker spawn (inside `git worktree add`), (R) worker recycle (inside the predecessor-root verification),
//   (C) companion recycle (inside its stop wait), (T) run start (inside the snapshot).
// Each path also has an unchanged-grant control. Real Db + SessionService + git; fake pty. CLAUDE-FREE, NETWORK-FREE.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, cleanupPathSync, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { gitSubSubcommand } from "./_git-argv.mjs";

useOwnLoomHome("pingrants-");
requireHermeticEnv();
process.env.LOOM_MCP_READY_TIMEOUT_MS = "25";
process.env.LOOM_GRACEFUL_GAP_MS = "50";
process.env.LOOM_GRACEFUL_RETRY_MS = "150";
process.env.LOOM_GRACEFUL_KILL_MS = "300";

process.env.CODEX_HOME = path.join(process.env.LOOM_HOME, "codex-home");

const { Db } = await import("../dist/db.js");
const { RUNS_DIR } = await import("../dist/paths.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { simpleGit: realSimpleGit } = await import("simple-git");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 500)}` : ""}`); if (!cond) failures++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const repo = path.join(os.tmpdir(), `loom-pingrants-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# pinned-grants\n");
execSync(`git init -q && git config user.email pg@loom && git config user.name pg`, { cwd: repo });
commitAll(repo, "init", "-c user.email=pg@loom -c user.name=pg");

const now = new Date().toISOString();
const db = new Db();
const PROJECT_CONFIG = { orchestration: { maxConcurrentWorkers: 40 } };
db.insertProject({ id: "p", name: "P", repoPath: repo, vaultPath: repo, config: PROJECT_CONFIG, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "p", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertSession({ id: "mgr", projectId: "p", agentId: "agentMgr", engineSessionId: "eng-mgr", title: null, cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });

const DELTA = "Bash(echo wide:*)";
const mail = (...paths) => ({ folders: paths.map((p) => ({ account: "imap:a@b.test", path: p })) });
const WIDE = { connections: ["conn-wide"], vaultWrite: true, capabilities: [{ slug: "cap-wide" }], browserTesting: true, documentConversion: true, restrictedTools: false, noCommit: false, skills: ["skill-wide"], allowDelta: [DELTA], model: "model-wide" };
const REVOKED = { connections: [], vaultWrite: false, capabilities: [], browserTesting: false, documentConversion: false, restrictedTools: true, noCommit: true, skills: ["skill-narrow"], allowDelta: [], model: "model-narrow" };
const ROW_KEYS = ["connections", "vaultWrite", "capabilities", "browserTesting", "documentConversion", "restrictedTools", "noCommit", "skills"];
const OPT_KEYS = ["capabilities", "browserTesting", "documentConversion", "restrictedTools", "skills"];

let n = 0;
const mkProfile = (id, grants, role = "worker") => db.insertProfile({ id, name: id, role, description: "", icon: null, ...grants });
// connections + capabilities live on the AGENT row (card afe1bc90); everything else on its profile.
const agentGrants = (g) => ({ connections: g.connections, capabilities: g.capabilities });
const setGrants = (s, g) => { db.updateProfile(s.profileId, g); db.updateAgent(s.agentId, agentGrants(g)); };
const scenario = (tag, grants = WIDE) => {
  const profileId = `prof-${tag}`, agentId = `agent-${tag}`, taskId = randomUUID();
  mkProfile(profileId, grants);
  db.insertAgent({ id: agentId, projectId: "p", name: `Dev ${tag}`, startupPrompt: "DEV", position: ++n, profileId, ...agentGrants(grants) });
  db.insertTask({ id: taskId, projectId: "p", title: tag, body: "", columnKey: "backlog", position: n, priority: "p2", createdAt: now, updatedAt: now });
  return { profileId, agentId, taskId };
};
/** A rebind swaps the profile only: the agent keeps its own connections + capabilities. */
const REBOUND = { ...REVOKED, ...agentGrants(WIDE) };

/** Every ROW grant field + every spawn-opts grant field matches `want`; permission allow + model match too. */
const expectGrants = (label, id, want) => {
  const row = db.getSession(id);
  const opts = host.opts.get(id);
  const badRow = ROW_KEYS.filter((k) => !eq(row?.[k], want[k]));
  check(`${label}: stored row carries the expected grants`, badRow.length === 0, Object.fromEntries(badRow.map((k) => [k, row?.[k]])));
  const badOpts = OPT_KEYS.filter((k) => !eq(opts?.[k], want[k]));
  check(`${label}: spawn opts carry the expected grants`, !!opts && badOpts.length === 0, Object.fromEntries(badOpts.map((k) => [k, opts?.[k]])));
  check(`${label}: spawn permission + model follow the current profile`, !!opts && opts.permission.allow.includes(DELTA) === want.allowDelta.includes(DELTA) && opts.model === want.model, { model: opts?.model });
};

let spawnHook = null;
let recycleHook = null;
const gitFactory = (repoPathArg) => {
  const real = realSimpleGit(repoPathArg);
  return {
    raw: async (args) => {
      const { sub, subSub } = gitSubSubcommand(args);
      const out = await real.raw(args);
      if (sub === "worktree" && subSub === "add" && spawnHook) { const h = spawnHook; spawnHook = null; h(); }
      return out;
    },
  };
};
class Host extends createSeamHost(PtyHost) {
  opts = new Map();
  spawn(o) { this.opts.set(o.sessionId, o); return super.spawn(o); }
  createCodexPty(o) { return this.createPty(o); } // never a real codex, even if a regression picks that harness
  getPid() { return 4242; }
  async verifyRootDeadOrForceKill() {
    if (recycleHook) { const h = recycleHook; recycleHook = null; h(); }
    return { pid: 4242, dead: true, identityConfirmed: true, forceKilled: false, checkFailed: false, identity: "confirmed" };
  }
}
const host = new Host({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
});
const svc = new SessionService(db, host, new OrchestrationControl(), { spawnCreateWorktreeTestDeps: { gitFactory } });

const spawn = (s) => svc.spawnWorker("mgr", { agentId: s.agentId, taskId: s.taskId, kickoffPrompt: "go" });
const spawnDuring = async (s, change) => {
  let ran = false;
  spawnHook = () => { ran = true; change(); };
  const w = await spawn(s);
  return { w, ran };
};
const recycleDuring = async (workerId, change) => {
  let ran = false;
  recycleHook = () => { ran = true; change(); };
  const fresh = await svc.recycleWorker("mgr", workerId, "handoff: carry on");
  return { fresh, ran };
};

// ---- (S) worker spawn
{
  const s = scenario("s-control");
  const { w, ran } = await spawnDuring(s, () => {});
  check("(S0) precondition: the seam ran inside the worktree cut", ran);
  expectGrants("(S0) control, nothing changed", w.id, WIDE);
}
{
  const s = scenario("s-revoke");
  const { w, ran } = await spawnDuring(s, () => setGrants(s, REVOKED));
  check("(S1) precondition: the profile + agent revoke ran inside the worktree cut", ran);
  expectGrants("(S1) profile + agent revoke during the cut", w.id, REVOKED);
  check("(S1) the returned session matches the stored row", eq(w.connections, db.getSession(w.id).connections) && w.vaultWrite === false, w.connections);
}
{
  const s = scenario("s-rebind");
  mkProfile("prof-s-rebind-to", REVOKED);
  const { w, ran } = await spawnDuring(s, () => db.updateAgent(s.agentId, { profileId: "prof-s-rebind-to" }));
  check("(S2) precondition: the rebind ran inside the worktree cut", ran);
  expectGrants("(S2) agent rebind during the cut", w.id, REBOUND);
}
{
  const s = scenario("s-add", REVOKED);
  const { w, ran } = await spawnDuring(s, () => setGrants(s, WIDE));
  check("(S3) precondition: the grant was added inside the worktree cut", ran);
  expectGrants("(S3) a grant ADDED during the cut applies, as to a spawn made then (accepted)", w.id, WIDE);
}
{
  const s = scenario("s-role");
  mkProfile("prof-s-role-mgr", WIDE, "manager");
  const trees = () => execSync("git worktree list", { cwd: repo }).toString().trim().split("\n").length;
  const before = trees();
  let ran = false, error = null;
  spawnHook = () => { ran = true; db.updateAgent(s.agentId, { profileId: "prof-s-role-mgr" }); };
  try { await spawn(s); } catch (e) { error = e.message; }
  check("(S4) precondition: the rebind to a manager rig ran inside the cut", ran);
  check("(S4) the spawn is refused, naming the reason", !!error && /refused after the worktree was prepared/.test(error) && /manager-role profile/.test(error), error);
  check("(S4) no worker row exists for the task", db.listWorkers("mgr").every((x) => x.taskId !== s.taskId));
  check("(S4) the worktree is kept for reuse", trees() === before + 1, { before, after: trees() });
}

// ---- (R) worker recycle
const predecessor = async (tag) => {
  const s = scenario(tag);
  const w = await spawn(s);
  expectGrants(`(${tag}) precondition: predecessor`, w.id, WIDE);
  return { s, w };
};
{
  const { w } = await predecessor("r-control");
  const { fresh, ran } = await recycleDuring(w.id, () => {});
  check("(R0) precondition: the seam ran inside the teardown", ran && fresh.id !== w.id);
  expectGrants("(R0) control, nothing changed", fresh.id, WIDE);
}
{
  const { s, w } = await predecessor("r-repin");
  const { fresh, ran } = await recycleDuring(w.id, () => { setGrants(s, REVOKED); svc.repinSessionGrants(w.id); });
  check("(R1) precondition: the revoke + human re-pin ran inside the teardown", ran && db.getSession(w.id).vaultWrite === false);
  expectGrants("(R1) a revoke re-pinned during the teardown reaches the successor", fresh.id, REVOKED);
}
{
  // The row is the source of truth: a profile/agent edit alone does not move a pinned grant (298b826e).
  const { s, w } = await predecessor("r-freeze");
  const { fresh, ran } = await recycleDuring(w.id, () => setGrants(s, REVOKED));
  const r = db.getSession(fresh.id);
  check("(R2) an edit without a re-pin keeps every pinned row grant", ran && ROW_KEYS.every((k) => eq(r[k], WIDE[k])), r);
  check("(R2) permission + model still follow the current profile", !host.opts.get(fresh.id).permission.allow.includes(DELTA) && host.opts.get(fresh.id).model === "model-narrow");
}
{
  const { w } = await predecessor("r-gone");
  let error = null, ran = false;
  host.enqueueStdin(w.id, "CARRY-ME-R3", "system", undefined, undefined, "agent");
  check("(R3) precondition: a message is queued for the predecessor", host.getPending(w.id).some((t) => t.includes("CARRY-ME-R3")));
  const notes = [];
  const realNudge = svc.enqueueDurableNudge.bind(svc);
  svc.enqueueDurableNudge = (...a) => { notes.push(a); return realNudge(...a); };
  try { ({ ran } = await recycleDuring(w.id, () => db.deleteSession(w.id))); } catch (e) { error = e.message; ran = true; }
  svc.enqueueDurableNudge = realNudge;
  check("(R3) the flushed queue reaches the manager, quoted", notes.some((a) => a[0] === "mgr" && a[2].includes("[loom:recycle-failed-queue]") && a[2].includes("> CARRY-ME-R3")), notes.map((a) => a[2]));
  const failed = db.listEventsForWorker(w.id).find((e) => e.kind === "recycle_failed");
  check("(R3) the recycle_failed event carries the count", failed?.detail?.carriedForwarded === 1, failed?.detail);
  check("(R3) a predecessor row deleted in the window refuses the recycle, never defaults the grants", ran && /session row no longer exists/.test(error ?? ""), error);
  check("(R3) no successor row was created", db.listWorkers("mgr").every((x) => x.recycledFrom !== w.id));
  check("(R3) the refusal releases the cap-queue drain hold", svc.capDrainHolds.size === 0, svc.capDrainHolds.size);
}

// ---- (C) companion recycle
const companion = (tag) => {
  const profileId = `prof-${tag}`, agentId = `agent-${tag}`, id = randomUUID();
  mkProfile(profileId, { ...WIDE, mailAccess: mail("INBOX", "Secret") }, "assistant");
  db.insertAgent({ id: agentId, projectId: "p", name: tag, startupPrompt: "COMPANION", position: ++n, profileId, ...agentGrants(WIDE) });
  db.insertSession({ id, projectId: "p", agentId, engineSessionId: `eng-${tag}`, title: null, cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "assistant", ...Object.fromEntries(ROW_KEYS.map((k) => [k, WIDE[k]])), mailAccess: mail("INBOX", "Secret") });
  host.spawn({ sessionId: id, cwd: repo, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, resumeId: `eng-${tag}`, role: "assistant", capabilities: [], skills: null });
  db.setContextExhausted(id, now, "Context exhausted: test");
  host.opts.delete(id);
  return { id, agentId };
};
{
  const c = companion("c-control");
  await svc.recycleCompanion(c.id);
  expectGrants("(C0) control, nothing changed", c.id, WIDE);
  check("(C0) control keeps the mail grant", eq(db.getSession(c.id).mailAccess, mail("INBOX", "Secret")), db.getSession(c.id).mailAccess);
}
{
  const c = companion("c-rebind");
  mkProfile("prof-c-rebind-to", { ...REVOKED, mailAccess: mail("INBOX") }, "assistant");
  const pending = svc.recycleCompanion(c.id); // runs synchronously up to its first stop-wait
  const insideWindow = !host.opts.has(c.id);
  db.updateAgent(c.agentId, { profileId: "prof-c-rebind-to" });
  await pending;
  check("(C1) precondition: the rebind landed before the fresh spawn", insideWindow && host.opts.has(c.id));
  expectGrants("(C1) agent rebind during the stop", c.id, REBOUND);
  check("(C1) the mail grant is the rebound profile's, not the old one", eq(db.getSession(c.id).mailAccess, mail("INBOX")), db.getSession(c.id).mailAccess);
}
{
  const c = companion("c-revoke");
  const pending = svc.recycleCompanion(c.id);
  db.updateAgent(c.agentId, agentGrants(REVOKED)); // an agent-row revoke, not a rebind
  await pending;
  check("(C2) an agent-row revoke during the stop reaches the row", eq(db.getSession(c.id).connections, []) && eq(db.getSession(c.id).capabilities, []), db.getSession(c.id));
  check("(C2) and the spawn opts", eq(host.opts.get(c.id)?.capabilities, []), host.opts.get(c.id)?.capabilities);
}

{
  // Mail is the exception: a widening during the stop does not land (pre-stop value ∩ current profile).
  const c = companion("c-widen");
  const writes = [];
  const realSet = db.setSessionCapabilitySurface.bind(db);
  db.setSessionCapabilitySurface = (id, patch) => { if (patch.mailAccess !== undefined) writes.push(patch.mailAccess); return realSet(id, patch); };
  const pending = svc.recycleCompanion(c.id);
  const insideWindow = !host.opts.has(c.id);
  db.updateProfile("prof-c-widen", { mailAccess: mail("INBOX", "Secret", "Extra"), skills: ["skill-added"] });
  await pending;
  db.setSessionCapabilitySurface = realSet;
  check("(C4) the mail pin is written once, already narrowed: no wider value ever reaches the row", eq(writes, [mail("INBOX", "Secret")]), writes);
  check("(C3) precondition: the widening landed before the fresh spawn", insideWindow && host.opts.has(c.id));
  check("(C3) the mail grant does not widen", eq(db.getSession(c.id).mailAccess, mail("INBOX", "Secret")), db.getSession(c.id).mailAccess);
  check("(C3) every other grant follows the current profile", eq(db.getSession(c.id).skills, ["skill-added"]), db.getSession(c.id).skills);
}

// ---- (T) run start
const runAgent = (tag) => {
  const profileId = `prof-${tag}`, agentId = `agent-${tag}`;
  mkProfile(profileId, { skills: ["skill-wide"] }, null);
  db.insertAgent({ id: agentId, projectId: "p", name: tag, startupPrompt: "RUN", position: ++n, profileId, endpoint: true, ioSchema: null });
  return { profileId, agentId };
};
for (const [tag, change, want] of [["t-control", false, ["skill-wide"]], ["t-change", true, ["skill-narrow"]]]) {
  const a = runAgent(tag);
  const pending = svc.startRun({ agentId: a.agentId, input: "go" }); // runs synchronously up to the snapshot await
  if (change) db.updateProfile(a.profileId, { skills: want });
  const { session } = await pending;
  check(`(${tag}) the run row and spawn opts carry ${JSON.stringify(want)}`, eq(db.getSession(session.id).skills, want) && eq(host.opts.get(session.id)?.skills, want), { row: db.getSession(session.id).skills, opts: host.opts.get(session.id)?.skills });
}

{
  // An endpoint switched off during the snapshot is refused, leaving no session row and no snapshot.
  const a = runAgent("t-endpoint");
  const snapshots = () => (fs.existsSync(RUNS_DIR) ? fs.readdirSync(RUNS_DIR).sort() : []);
  const before = { rows: db.listAllSessions().length, snapshots: snapshots() };
  const pending = svc.startRun({ agentId: a.agentId, input: "go" });
  db.updateAgent(a.agentId, { endpoint: false });
  let error = null;
  try { await pending; } catch (e) { error = e.message; }
  check("(T1) an endpoint switched off mid-snapshot refuses the run", error === "agent is not an endpoint", error);
  check("(T1) no session row was created", db.listAllSessions().length === before.rows);
  check("(T1) the snapshot is gone", eq(snapshots(), before.snapshots), snapshots());
}
{
  const a = runAgent("t-rebind");
  mkProfile("prof-t-rebind-to", { skills: ["skill-narrow"] }, null);
  const pending = svc.startRun({ agentId: a.agentId, input: "go" });
  db.updateAgent(a.agentId, { profileId: "prof-t-rebind-to" });
  const { session } = await pending;
  check("(T2) an agent rebind during the snapshot reaches the run", eq(db.getSession(session.id).skills, ["skill-narrow"]) && eq(host.opts.get(session.id)?.skills, ["skill-narrow"]), db.getSession(session.id).skills);
}
{
  const a = runAgent("t-harness");
  db.updateProfile(a.profileId, { harness: "codex", model: "model-wide" });
  const pending = svc.startRun({ agentId: a.agentId, input: "go" });
  db.updateProfile(a.profileId, { harness: null, model: "model-narrow" });
  const { session } = await pending;
  const opts = host.opts.get(session.id);
  check("(T3) a model + harness change during the snapshot reaches the run", opts?.model === "model-narrow" && opts?.harness !== "codex" && db.getSession(session.id).harness !== "codex", { model: opts?.model, harness: opts?.harness });
}

// ---- (P) project config + name change inside the await, on all four paths
const PROJ_ALLOW = "Bash(echo proj:*)";
const setProject = (config, name) => { db.setProjectConfig("p", config); db.updateProject("p", { name }); };
const wideProject = () => setProject({ ...PROJECT_CONFIG, sessionEnv: { PROJ_FLAG: "on" }, permission: { allow: [PROJ_ALLOW] } }, "oldname");
const revokeProject = () => setProject(PROJECT_CONFIG, "newname");
const projectGrants = (id) => {
  const o = host.opts.get(id);
  return { env: o?.sessionEnv?.PROJ_FLAG ?? null, allow: !!o?.permission?.allow.includes(PROJ_ALLOW), name: o?.sessionName ?? null };
};
const expectRevoked = (label, id) => {
  const g = projectGrants(id);
  check(`${label}: the revoked project sessionEnv + permission do not reach the spawn`, host.opts.has(id) && g.env === null && !g.allow, g);
};
{
  wideProject();
  const c = await spawn(scenario("p-control"));
  const g = projectGrants(c.id);
  check("(P0) control: an unchanged project's sessionEnv, permission and name reach the spawn", g.env === "on" && g.allow && g.name.includes("oldname"), g);

  const s = scenario("p-spawn");
  const { w, ran } = await spawnDuring(s, revokeProject);
  check("(P1) precondition: the project revoke ran inside the cut", ran);
  expectRevoked("(P1) worker spawn", w.id);
  check("(P1) worker spawn: the session is named after the current project", projectGrants(w.id).name.includes("newname"), projectGrants(w.id));

  wideProject();
  const pred = await spawn(scenario("p-recycle"));
  const { fresh, ran: recycled } = await recycleDuring(pred.id, revokeProject);
  check("(P2) precondition: the project revoke ran inside the teardown", recycled);
  expectRevoked("(P2) worker recycle", fresh.id);
  check("(P2) worker recycle: the session is named after the current project", projectGrants(fresh.id).name.includes("newname"), projectGrants(fresh.id));

  wideProject();
  const comp = companion("p-companion");
  const pending = svc.recycleCompanion(comp.id);
  const insideWindow = !host.opts.has(comp.id);
  revokeProject();
  await pending;
  check("(P3) precondition: the project revoke landed before the fresh spawn", insideWindow);
  expectRevoked("(P3) companion recycle", comp.id);

  wideProject();
  const a = runAgent("p-run");
  const run = svc.startRun({ agentId: a.agentId, input: "go" });
  revokeProject();
  const { session } = await run;
  expectRevoked("(P4) run start", session.id);
  setProject(PROJECT_CONFIG, "P");
}

// ---- (S+) worker spawn: agent prompt, harness, grant-carryover check
{
  const s = scenario("s-prompt");
  const { w, ran } = await spawnDuring(s, () => db.updateAgent(s.agentId, { startupPrompt: "BRIEF-REWRITTEN" }));
  check("(S5) an agent brief rewritten during the cut is the one delivered", ran && host.opts.get(w.id).startupPrompt.includes("BRIEF-REWRITTEN"));
}
{
  const s = scenario("s-harness", { connections: [], capabilities: [], vaultWrite: false, browserTesting: false, documentConversion: false, restrictedTools: false, noCommit: false, skills: null, allowDelta: [], harness: "codex" });
  const { w, ran } = await spawnDuring(s, () => db.updateProfile(s.profileId, { harness: null }));
  check("(S6) a harness change during the cut reaches the row and the spawn", ran && db.getSession(w.id).harness !== "codex" && host.opts.get(w.id).harness !== "codex", { row: db.getSession(w.id).harness, opts: host.opts.get(w.id)?.harness });
}
{
  const s = scenario("s-carry");
  mkProfile("prof-s-carry-to", WIDE, "assistant");
  let ran = false, error = null;
  spawnHook = () => { ran = true; db.updateAgent(s.agentId, { profileId: "prof-s-carry-to" }); };
  try { await spawn(s); } catch (e) { error = e.message; }
  check("(S7) a rebind during the cut onto another role's granting profile is refused", ran && /refused after the worktree was prepared/.test(error ?? "") && /assistant/.test(error ?? ""), error);
  check("(S7) no worker row exists for the task", db.listWorkers("mgr").every((x) => x.taskId !== s.taskId));
}

// ---- (D) a refused TASKLESS spawn discards only what it can prove it just cut and left untouched
const worktrees = () => execSync("git worktree list --porcelain", { cwd: repo }).toString().split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9).trim());
const branches = () => execSync("git branch --list loom/*", { cwd: repo }).toString().split("\n").map((l) => l.replace(/^[*+ ]+/, "").trim()).filter(Boolean);
const refusedTaskless = async (tag, inCut = () => {}) => {
  const s = scenario(tag);
  mkProfile(`prof-${tag}-mgr`, WIDE, "manager");
  const before = { trees: worktrees(), branches: branches() };
  let dir = null, error = null;
  spawnHook = () => {
    dir = worktrees().find((t) => !before.trees.includes(t));
    inCut(dir);
    db.updateAgent(s.agentId, { profileId: `prof-${tag}-mgr` });
  };
  try { await svc.spawnWorker("mgr", { agentId: s.agentId, kickoffPrompt: "go" }); } catch (e) { error = e.message; }
  check(`(${tag}) precondition: a taskless spawn was refused after its worktree was cut`, !!dir && /refused after the worktree was prepared/.test(error ?? ""), error);
  return { error: error ?? "", trees: worktrees().length - before.trees.length, branches: branches().filter((b) => !before.branches.includes(b)) };
};
{
  const r = await refusedTaskless("d-clean");
  check("(D1) a clean taskless cut is removed, worktree and branch", r.trees === 0 && r.branches.length === 0, r);
  check("(D1) and the message says so", /worktree and branch this spawn created were removed/.test(r.error), r.error);
}
{
  const r = await refusedTaskless("d-dirty", (dir) => fs.writeFileSync(path.join(dir, "uncommitted.txt"), "work\n"));
  check("(D2) a dirty taskless cut is kept", r.trees === 1 && r.branches.length === 1, r);
  check("(D2) and the message names it", r.error.includes(r.branches[0]) && /dirty-retained/.test(r.error), r.error);
}
{
  const r = await refusedTaskless("d-commit", (dir) => { fs.writeFileSync(path.join(dir, "own.txt"), "own\n"); commitAll(dir, "own", "-c user.email=pg@loom -c user.name=pg"); });
  check("(D3) a taskless branch with a commit of its own is kept", r.trees === 1 && r.branches.length === 1, r);
  check("(D3) and the message names why", r.error.includes(r.branches[0]) && /commits of its own/.test(r.error), r.error);
}
{
  // A removal fails when the folder cannot be MOVED aside; deleting the moved copy no longer decides it (card 5e7ad920).
  svc.moveDirOverride = () => { throw new Error("EBUSY (stand-in for a held folder)"); };
  svc.moveRetryDelaysMs = [1, 1, 1, 1];
  const r = await refusedTaskless("d-stuck");
  svc.moveDirOverride = undefined;
  svc.moveRetryDelaysMs = undefined;
  check("(D4) a failed removal keeps the worktree and branch", r.trees === 1 && r.branches.length === 1, r);
  check("(D4) and the message names it", r.error.includes(r.branches[0]) && /removal did not happen/.test(r.error), r.error);
}

db.close();
cleanupPathSync(repo);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);

import "./_guard.mjs";
// Card 86102d1e — a new session row's mail pin is clamped to its agent's CURRENT profile at insert. A profile edit or
// an agent rebind that lands INSIDE the awaits between resolving the grant and inserting the row must reach that row:
//   (S) worker spawn — the change is made inside the `git worktree add` createWorktree awaits;
//   (R) worker recycle — the change is made inside the awaited predecessor-root verification.
// Real Db + SessionService + real git worktrees; fake pty seam. CLAUDE-FREE, NETWORK-FREE.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, cleanupPathSync, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { gitSubSubcommand } from "./_git-argv.mjs";

useOwnLoomHome("mailpinins-");
requireHermeticEnv();
process.env.LOOM_MCP_READY_TIMEOUT_MS = "25";

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { checkSendGrant } = await import("../dist/mail/sendGrant.js");
const { simpleGit: realSimpleGit } = await import("simple-git");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 400)}` : ""}`); if (!cond) failures++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const repo = path.join(os.tmpdir(), `loom-mailpinins-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# mail-pin-insert\n");
execSync(`git init -q && git config user.email mpi@loom && git config user.name mpi`, { cwd: repo });
commitAll(repo, "init", "-c user.email=mpi@loom -c user.name=mpi");

const ACC = "imap:a@b.test";
const F = (p) => ({ account: ACC, path: p });
const G = (over = {}) => checkSendGrant({ connectionId: "conn-1", mode: "send", recipients: { addresses: ["alice@example.test"], domains: ["corp.test"] }, maxPerHour: 10, maxPerHourProfile: 30, maxRecipientsPerMail: 5, ...over }).grant;
const WIDE = { folders: [F("INBOX"), F("Secret")], send: G() };
const NARROW = { folders: [F("INBOX")], send: G({ mode: "draft", maxPerHour: 4 }) };
// pinned WIDE ∩ NARROW: one folder, draft-only, the lower cap, the pinned recipient lists.
const NARROWED = { folders: [F("INBOX")], send: G({ mode: "draft", maxPerHour: 4 }) };
const WIDER = { folders: [F("INBOX"), F("Secret"), F("Extra")], send: G({ anyRecipient: true, maxPerHour: 100, maxPerHourProfile: 500 }) };

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "p", name: "P", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 30 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "p", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertSession({ id: "mgr", projectId: "p", agentId: "agentMgr", engineSessionId: "eng-mgr", title: null, cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });

let n = 0;
/** A fresh profile (+ a second one to rebind to), agent and task per scenario, so no scenario drags another along. */
const scenario = (tag, initial = WIDE) => {
  const profileId = `prof-${tag}`, agentId = `agent-${tag}`, taskId = randomUUID();
  const mk = (id, mailAccess) => db.insertProfile({ id, name: id, role: "worker", description: "", allowDelta: [], skills: null, model: null, icon: null, ...(mailAccess ? { mailAccess } : {}) });
  mk(profileId, initial);
  db.insertAgent({ id: agentId, projectId: "p", name: `Dev ${tag}`, startupPrompt: "DEV", position: ++n, profileId });
  db.insertTask({ id: taskId, projectId: "p", title: tag, body: "", columnKey: "backlog", position: n, priority: "p2", createdAt: now, updatedAt: now });
  return { profileId, agentId, taskId, mk };
};

// The seams: each runs `hook` once, INSIDE an await of the path under test.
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

const row = (id) => db.getSession(id)?.mailAccess ?? null;
const spawn = (s) => svc.spawnWorker("mgr", { agentId: s.agentId, taskId: s.taskId, kickoffPrompt: "go" });
/** Spawn with `change` applied inside the worktree-add await; reports whether the seam actually ran. */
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
  const s = scenario("s-edit");
  const { w, ran } = await spawnDuring(s, () => db.updateProfile(s.profileId, { mailAccess: NARROW }));
  check("(S1) precondition: the profile edit ran inside the worktree cut", ran);
  check("(S1) a profile edit during the cut reaches the new row: folders and send narrowed", eq(row(w.id), NARROWED), row(w.id));
  check("(S1) the returned session matches the stored row", eq(w.mailAccess, row(w.id)), w.mailAccess);
}
{
  const s = scenario("s-rebind");
  s.mk("prof-s-rebind-to", NARROW);
  const { w, ran } = await spawnDuring(s, () => db.updateAgent(s.agentId, { profileId: "prof-s-rebind-to" }));
  check("(S2) precondition: the rebind ran inside the worktree cut", ran);
  check("(S2) a rebind during the cut reaches the new row: folders and send narrowed", eq(row(w.id), NARROWED), row(w.id));
}
{
  const s = scenario("s-unbind");
  const { w, ran } = await spawnDuring(s, () => db.updateAgent(s.agentId, { profileId: null }));
  check("(S3) unbinding the agent during the cut leaves NO grant", ran && row(w.id) === null && !w.mailAccess, row(w.id));
}
{
  const s = scenario("s-dangling");
  s.mk("prof-s-doomed", WIDE);
  const { w, ran } = await spawnDuring(s, () => db.updateAgent(s.agentId, { profileId: "no-such-profile" }));
  check("(S4) a dangling profile id during the cut leaves NO grant", ran && row(w.id) === null, row(w.id));
}
{
  const s = scenario("s-nowiden");
  const { w, ran } = await spawnDuring(s, () => db.updateProfile(s.profileId, { mailAccess: WIDER }));
  check("(S5) WIDENING the profile during the cut does not widen the new row", ran && eq(row(w.id), WIDE), row(w.id));
}

{
  // (S6) the lookup THROWS: a direct insert, so nothing later in a spawn re-reads the corrupted profile.
  const s = scenario("s-throws");
  db.db.prepare("UPDATE profiles SET allow_delta = '{corrupt' WHERE id = ?").run(s.profileId);
  let threw = false;
  try { db.getProfile(s.profileId); } catch { threw = true; }
  check("(S6) precondition: getProfile throws for this agent's profile", threw);
  const passed = { id: "s6-row", projectId: "p", agentId: s.agentId, engineSessionId: null, title: null, cwd: repo, processState: "exited", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", gen: 0, mailAccess: WIDE };
  db.insertSession(passed);
  check("(S6) a throwing lookup leaves NO grant on the row", row(passed.id) === null, row(passed.id));
  check("(S6) a throwing lookup leaves NO grant on the passed Session", passed.mailAccess === null, passed.mailAccess);
}

// ---- (R) worker recycle
const predecessor = async (tag) => {
  const s = scenario(tag);
  const w = await spawn(s);
  check(`(${tag}) precondition: the predecessor pins the wide grant`, eq(row(w.id), WIDE), row(w.id));
  return { s, w };
};
{
  const { s, w } = await predecessor("r-edit");
  const { fresh, ran } = await recycleDuring(w.id, () => db.updateProfile(s.profileId, { mailAccess: NARROW }));
  check("(R1) precondition: the profile edit ran inside the recycle teardown", ran && fresh.id !== w.id);
  check("(R1) the successor gets the narrowed grant: folders and send", eq(row(fresh.id), NARROWED), row(fresh.id));
  check("(R1) the returned session matches the stored row", eq(fresh.mailAccess, row(fresh.id)), fresh.mailAccess);
}
{
  const { s, w } = await predecessor("r-rebind");
  s.mk("prof-r-rebind-to", NARROW);
  const { fresh, ran } = await recycleDuring(w.id, () => db.updateAgent(s.agentId, { profileId: "prof-r-rebind-to" }));
  check("(R2) a rebind during the teardown reaches the successor", ran && eq(row(fresh.id), NARROWED), row(fresh.id));
}
{
  const { s, w } = await predecessor("r-nowiden");
  const { fresh, ran } = await recycleDuring(w.id, () => db.updateProfile(s.profileId, { mailAccess: WIDER }));
  check("(R3) WIDENING the profile during the teardown does not widen the successor", ran && eq(row(fresh.id), WIDE), row(fresh.id));
}
{
  // Only the re-read of the predecessor's row catches this: the stale pre-await snapshot is WITHIN the final profile.
  const { s, w } = await predecessor("r-bounce");
  const { fresh, ran } = await recycleDuring(w.id, () => {
    db.updateProfile(s.profileId, { mailAccess: NARROW });
    db.updateProfile(s.profileId, { mailAccess: WIDE });
  });
  check("(R4) precondition: the predecessor's row stayed narrow after the re-widen", ran && eq(row(w.id), NARROWED), row(w.id));
  check("(R4) narrow-then-re-widen in the window: the successor gets the NARROW pin", eq(row(fresh.id), NARROWED), row(fresh.id));
}

db.close();
cleanupPathSync(repo);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);

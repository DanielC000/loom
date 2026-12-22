import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// worker_spawn's set-aside advisory, end to end through the REAL manager MCP tool: a REAL Db + SessionService behind
// the REAL router, a FAKE pty (createSeamHost), a real temp git repo whose task worktree path holds killed-add
// residue (a real worktree locked `initializing`).
//
// Proves:
//   (1) residue at the task's path is SET ASIDE: the result carries setAsideWorktree + a setAsideWorktreeNote naming the
//       aside dir, and (link neutralised) NO setAsideLinkNotNeutralised field and no WARNING in the note;
//   (2) when the aside's `.git` link cannot be neutralised, the failure message is plumbed through createWorktree ->
//       SessionService.spawnWorker -> the router: the result carries setAsideLinkNotNeutralised and the note adds the
//       "do not run git inside the aside dir" WARNING;
//   (3) an ordinary spawn carries none of these fields.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("loom-wssan-");
requireHermeticEnv();
process.env.LOOM_MCP_READY_TIMEOUT_MS = "25";

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { resolveWorktreePath, removeWorktree } = await import("../dist/git/worktrees.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const GIT_ID = "-c user.email=wssan@loom -c user.name=wssan";
const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
const repo = path.join(os.tmpdir(), `loom-wssan-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# wssan\n");
execSync(`git init -q && git config user.email wssan@loom && git config user.name wssan`, { cwd: repo });
commitAll(repo, "init", GIT_ID);

const now = new Date().toISOString();
const db = new Db();
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const host = new (createSeamHost(PtyHost))(events);
const svc = new SessionService(db, host, new OrchestrationControl());
const router = new OrchestrationMcpRouter(db, svc);
db.insertProject({ id: "pS", name: "Wssan", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 6 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pS", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pS", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
db.insertSession({ id: "mgrS", projectId: "pS", agentId: "agentMgr", engineSessionId: "eng-mgrS", title: null,
  cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });
const mkTask = (title) => { const id = randomUUID(); db.insertTask({ id, projectId: "pS", title, body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now }); return id; };

const server = router.buildServer("mgrS", "manager");
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await server.connect(serverT);
const client = new Client({ name: "wssan", version: "0" });
await client.connect(clientT);
const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args ?? {} })).content[0].text);

/** Killed-add residue at the task's own deterministic worktree path: a real worktree whose record is `locked initializing`. */
const mkResidue = (taskId) => {
  const target = resolveWorktreePath("pS", taskId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  git(repo, `worktree add -q -b res-${taskId.slice(0, 8)} "${target}"`);
  fs.writeFileSync(path.join(repo, ".git", "worktrees", path.basename(target), "locked"), "initializing");
  return target;
};

const worktrees = [];
try {
  // (3) an ordinary spawn: no set-aside fields at all
  const plain = await call("worker_spawn", { taskId: mkTask("plain"), agentId: "agentDev", kickoffPrompt: "GO" });
  worktrees.push(plain.worktreePath);
  check("(3) an ordinary spawn succeeds", typeof plain.workerSessionId === "string");
  check("(3) an ordinary spawn carries no setAside* field", !("setAsideWorktree" in plain) && !("setAsideWorktreeNote" in plain) && !("setAsideLinkNotNeutralised" in plain));

  // (1) residue is set aside; the link is neutralised
  const t1 = mkTask("residue-ok");
  mkResidue(t1);
  const r1 = await call("worker_spawn", { taskId: t1, agentId: "agentDev", kickoffPrompt: "GO" });
  worktrees.push(r1.worktreePath);
  check(`(1) the spawn succeeds (got: ${JSON.stringify(r1).slice(0, 160)})`, typeof r1.workerSessionId === "string");
  check("(1) the result names the moved-aside dir, which exists", typeof r1.setAsideWorktree === "string" && fs.existsSync(r1.setAsideWorktree));
  check("(1) the note says the dir was an interrupted add moved aside (not deleted) and names the aside dir",
    typeof r1.setAsideWorktreeNote === "string" && /interrupted git worktree add/.test(r1.setAsideWorktreeNote) && /not deleted/.test(r1.setAsideWorktreeNote) && r1.setAsideWorktreeNote.includes(r1.setAsideWorktree));
  check("(1) link neutralised: no setAsideLinkNotNeutralised field and no WARNING in the note", !("setAsideLinkNotNeutralised" in r1) && !/WARNING/.test(r1.setAsideWorktreeNote));

  // (2) the aside's `.git.stale` slot is pre-occupied by a non-empty dir, so the link rename fails (same trick as the unit test)
  const t2 = mkTask("residue-link-fails");
  mkResidue(t2);
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => { if (String(to).endsWith(`${path.sep}.git.stale`)) { fs.mkdirSync(to); fs.writeFileSync(path.join(to, "x"), "x"); } return realRename(from, to); };
  let r2;
  try { r2 = await call("worker_spawn", { taskId: t2, agentId: "agentDev", kickoffPrompt: "GO" }); } finally { fs.renameSync = realRename; }
  worktrees.push(r2.worktreePath);
  check(`(2) the spawn still succeeds and sets the residue aside (got: ${JSON.stringify(r2).slice(0, 160)})`, typeof r2.workerSessionId === "string" && typeof r2.setAsideWorktree === "string");
  check("(2) the failure message is plumbed through to the result as setAsideLinkNotNeutralised", typeof r2.setAsideLinkNotNeutralised === "string" && r2.setAsideLinkNotNeutralised.length > 0);
  check("(2) the note carries the WARNING, the failure text, and 'do not run git inside the aside dir'",
    /WARNING/.test(r2.setAsideWorktreeNote) && r2.setAsideWorktreeNote.includes(r2.setAsideLinkNotNeutralised) && /do not run git inside the aside dir/.test(r2.setAsideWorktreeNote));
} finally {
  for (const wt of [...new Set(worktrees.filter(Boolean))]) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

db.close(); // free the WAL handle before removing the temp dir (Windows)
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(failures === 0
  ? "\n✅ ALL PASS — worker_spawn surfaces a set-aside, and an unneutralised aside link, through service and router."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// The PRODUCTION wiring of the add-cleanup retry's ownership predicate, through the REAL SessionService.spawnWorker:
// spawnWorker passes `ownsWorktreePath: (p) => this.isWorktreePathOwnedForInitializingSweep(p)` into createWorktree.
// Test (P) in worktree-locked-initializing-failclosed.mjs injects its own predicate straight into createWorktree, so it
// cannot see that call-site argument being dropped. Here a REAL Db + SessionService + router drive worker_spawn with a
// pre-existing session row at the task's worktree path and a git factory that kills the add and its cleanup (a retry
// goes pending); the row's dir must survive the retry. Control: with no row at the path the retry DOES reap the dir,
// so the survival is the production predicate's doing, not a no-op retry.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { gitSubSubcommand, argsAfterConfig } from "./_git-argv.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("loom-wsor-");
requireHermeticEnv();
process.env.LOOM_MCP_READY_TIMEOUT_MS = "25";

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { resolveWorktreePath, hasPendingAddCleanupRetry } = await import("../dist/git/worktrees.js");
const { withCanonicalIndexLock } = await import("../dist/git/repo-lock.js");
const { simpleGit: realSimpleGit } = await import("simple-git");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const GIT_ID = "-c user.email=wsor@loom -c user.name=wsor";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, deadlineMs = 20_000) => { const end = Date.now() + deadlineMs; while (Date.now() < end) { if (cond()) return true; await sleep(25); } return cond(); };
const repo = path.join(os.tmpdir(), `loom-wsor-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# wsor\n");
execSync(`git init -q && git config user.email wsor@loom && git config user.name wsor`, { cwd: repo });
commitAll(repo, "init", GIT_ID);

const now = new Date().toISOString();
const db = new Db();
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
let removeFailed = false; let retryListSeen = false;
/** The add is killed AFTER git created + locked the worktree `initializing`; the first cleanup remove fails; a later `list` is the retry's own sweep. */
const factory = (repoPathArg) => {
  const real = realSimpleGit(repoPathArg);
  return {
    raw: async (args) => {
      const { sub, subSub } = gitSubSubcommand(args);
      if (sub === "worktree" && subSub === "add" && !removeFailed) {
        const p = argsAfterConfig(args)[2];
        await real.raw(args);
        fs.writeFileSync(path.join(repoPathArg, ".git", "worktrees", path.basename(p), "locked"), "initializing");
        throw new Error("git worktree add exceeded 250ms (git child killed)");
      }
      if (sub === "worktree" && subSub === "remove" && !removeFailed) { removeFailed = true; throw new Error("git worktree remove exceeded 100ms (simulated slow cleanup)"); }
      if (sub === "worktree" && subSub === "list" && removeFailed) retryListSeen = true;
      return real.raw(args);
    },
  };
};
const host = new (createSeamHost(PtyHost))(events);
const svc = new SessionService(db, host, new OrchestrationControl(), {
  spawnCreateWorktreeTestDeps: { gitFactory: factory, timeoutMs: 5000, addWorktreeTimeoutMs: 20_000, addCleanupRetryDelayMs: 400 },
});
const router = new OrchestrationMcpRouter(db, svc);
db.insertProject({ id: "pS", name: "Wsor", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 6 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pS", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pS", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
db.insertSession({ id: "mgrS", projectId: "pS", agentId: "agentMgr", engineSessionId: "eng-mgrS", title: null,
  cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });
const mkTask = (title) => { const id = randomUUID(); db.insertTask({ id, projectId: "pS", title, body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now }); return id; };

const server = router.buildServer("mgrS", "manager");
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await server.connect(serverT);
const client = new Client({ name: "wsor", version: "0" });
await client.connect(clientT);
const call = async (name, args) => { const r = await client.callTool({ name, arguments: args ?? {} }); try { return JSON.parse(r.content[0].text); } catch { return { raw: r.content?.[0]?.text }; } };

try {
  for (const rowAtPath of [true, false]) {
    const tag = rowAtPath ? "owned" : "control";
    removeFailed = false; retryListSeen = false;
    const taskId = mkTask(`wsor-${tag}`);
    const target = resolveWorktreePath("pS", taskId);
    if (rowAtPath) {
      // a pre-existing row (any state) already references the path — brought back in place later with no createWorktree entry
      db.insertSession({ id: `row-${tag}`, projectId: "pS", agentId: "agentDev", engineSessionId: null, title: null, cwd: target, processState: "exited", resumability: "unknown",
        busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: "mgrS", taskId: null, worktreePath: target, branch: `row-${tag}` });
    }
    const res = await call("worker_spawn", { taskId, agentId: "agentDev", kickoffPrompt: "GO" });
    check(`(${tag}) setup: the spawn's add and its cleanup both failed, a retry is pending, residue is on disk (got: ${JSON.stringify(res).slice(0, 120)})`,
      removeFailed && hasPendingAddCleanupRetry(target) && fs.existsSync(path.join(target, ".git")));
    const REUSER = path.join(target, "REUSER-WORK.txt");
    fs.writeFileSync(REUSER, "in-place reuser's uncommitted work"); // no createWorktree entry
    check(`(${tag}) the retry reached its in-lock list`, await until(() => retryListSeen, 10_000));
    await withCanonicalIndexLock(repo, async () => {}); // serialise behind the retry's sweep
    const survived = fs.existsSync(REUSER) && fs.existsSync(path.join(target, ".git"));
    if (rowAtPath) check("(owned) THE DATA: the row's dir survives the retry — spawnWorker wires the production ownership predicate into createWorktree", survived);
    else check("(control) with no row at the path the retry DOES reap the dir (the shape is real)", !survived);
  }
} finally {
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

db.close(); // free the WAL handle before removing the temp dir (Windows)
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(failures === 0
  ? "\n✅ ALL PASS — the spawn path's add-cleanup retry never deletes a dir a session row references."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

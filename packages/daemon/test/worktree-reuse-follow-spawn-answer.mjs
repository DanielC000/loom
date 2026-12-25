// Card a9af877c: the manager's worker_spawn answer for a reused dirty worktree, through the REAL router and service
// with a fake pty: the names that get no command are said, to be decided by the manager.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fls-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
process.env.LOOM_MCP_READY_TIMEOUT_MS = "25";
const f = await import("./_forward-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { check, put } = f;

const repo = f.initRepo();
const now = new Date().toISOString();
const db = new Db();
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const host = new (createSeamHost(PtyHost))(events);
const router = new OrchestrationMcpRouter(db, new SessionService(db, host, new OrchestrationControl(), { syncAttachBudgetMs: 600_000 }));
db.insertProject({ id: "pS", name: "Spawn", repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 6 } }, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pS", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pS", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
db.insertSession({ id: "mgrS", projectId: "pS", agentId: "agentMgr", engineSessionId: "eng-mgrS", title: null,
  cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });
db.insertTask({ id: "3c1f9a20-0000-4000-8000-000000000001", projectId: "pS", title: "t", body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now });

const server = router.buildServer("mgrS", "manager");
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await server.connect(serverT);
const client = new Client({ name: "spawn-answer", version: "0" });
await client.connect(clientT);
// A spawn on a loaded host takes long: never a pending handle, and no client timeout before the answer.
const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args ?? {} }, undefined, { timeout: 600_000 })).content[0].text);
const spawn = () => call("worker_spawn", { taskId: "3c1f9a20-0000-4000-8000-000000000001", agentId: "agentDev", kickoffPrompt: "GO" });

const first = await spawn();
put(first.worktreePath, "n\u200b.txt", "draft\n"); put(first.worktreePath, "it's.md", "draft\n");
await call("worker_stop", { workerSessionId: first.workerSessionId, mode: "hard" });
db.setProcessState(first.workerSessionId, "exited");
const second = await spawn();
check(`(spawn answer) the card starts again on the same worktree: ${JSON.stringify(second).slice(0, 200)}`, second.worktreePath === first.worktreePath && second.reusedDirtyWorktree === true);
const status = second.reusedDirtyWorktreeStatus ?? {};
check("(summary) the unseen name is counted apart, shown escaped, and last", status.noCommand?.count === 1 && status.statusSummary?.endsWith('"n\\u200b.txt"'));
const warning = second.reusedDirtyWorktreeWarning ?? "";
check("(spawn answer) it is named to the manager, with what to do next", /to be decided by you[^\n]*\(1\): "n\\u200b\.txt"/.test(warning) && /`ls -1 \| cat -v`/.test(warning));
check("(spawn answer) all shown: nothing about more", !/more are not shown/i.test(warning));
check("(files) both drafts hold their bytes", ["n\u200b.txt", "it's.md"].every((n) => fs.readFileSync(path.join(second.worktreePath, n), "utf8") === "draft\n"));

// More such names than the answer shows: the number, and no reset meanwhile.
for (let i = 10; i < 50; i++) put(first.worktreePath, `n\u200b${i}.txt`, "draft\n");
await call("worker_stop", { workerSessionId: second.workerSessionId, mode: "hard" });
db.setProcessState(second.workerSessionId, "exited");
const third = (await spawn()).reusedDirtyWorktreeWarning ?? "";
check("(spawn answer, more than shown) the number, and no reset while more are not shown", /\(41\)/.test(third) && !third.includes("n\\u200b49.txt") && /do not reset while more are not shown/i.test(third));
// Card 4c31cc0a: a re-cut names Loom's copy to the manager and the new worker, and so does every later start.
const kickoffs = [];
const realSpawn = host.spawn.bind(host);
host.spawn = (opts) => { kickoffs.push(opts.startupPrompt ?? ""); return realSpawn(opts); };
const TASK2 = "3c1f9a20-0000-4000-8000-000000000002";
db.insertTask({ id: TASK2, projectId: "pS", title: "u", body: "", columnKey: "backlog", position: 2, priority: "p2", createdAt: now, updatedAt: now });
const again = async (previous) => {
  if (previous) {
    await call("worker_stop", { workerSessionId: previous.workerSessionId, mode: "hard" });
    db.setProcessState(previous.workerSessionId, "exited");
  }
  return call("worker_spawn", { taskId: TASK2, agentId: "agentDev", kickoffPrompt: "GO" });
};
const one = await again();
put(one.worktreePath, "a.txt", "SECRET EDIT\n");
const two = await again(one);
const copy = two.discardedOnRecutStatus?.copy ?? "";
check(`(re-cut answer) the copy holds the edit: ${copy}`, !!copy && fs.readFileSync(path.join(copy, "files", "a.txt"), "utf8") === "SECRET EDIT\n");
check("(re-cut answer) the warning names the folder, never the content", (two.discardedOnRecutWarning ?? "").includes(copy) && !JSON.stringify(two).includes("SECRET EDIT"));
check("(re-cut kickoff) the worker is told the folder, never the content", kickoffs.at(-1).includes(`Loom saved what this reset discarded in \`${copy}\``) && !kickoffs.at(-1).includes("SECRET EDIT"));
const three = await again(two);
check("(later start) the answer still names the copy", three.recutCopies?.folder === path.dirname(copy) && (three.recutCopiesNote ?? "").includes(path.dirname(copy)) && three.discardedOnRecut === undefined);
check("(later start) so does the kickoff", kickoffs.at(-1).includes(`\`${path.dirname(copy)}\``));
// A note of an interrupted re-cut that names another worktree is told to the manager, and not followed.
const link = fs.readFileSync(path.join(three.worktreePath, ".git"), "utf8").replace(/^gitdir: |\s+$/g, "");
fs.writeFileSync(path.resolve(three.worktreePath, link, "loom-recut-in-progress.json"), JSON.stringify({ worktree: "elsewhere", branch: "loom/x", from: "a", to: ["b"], copy: null, at: now }));
// With an edit to discard, the re-cut's own note overwrites it: it has to have been read before.
fs.appendFileSync(path.join(three.worktreePath, "a.txt"), "edit\n");
const four = await again(three);
check(`(another worktree's note) the answer says so: ${four.recutMarkerNote}`, /named another worktree or branch/.test(four.recutMarkerNote ?? ""));
process.exit(f.failureCount() > 0 ? 1 : 0);

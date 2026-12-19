import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// worker_spawn's agentId resolution is scoped to the manager's OWN project (card e70e08ca).
// Hermetic like agent-id-prefix.mjs: temp LOOM_HOME + sandboxed HOME, real Db + SessionService over a FAKE pty,
// a real temp git repo for createWorktree. Claude-free, network-free.
//
// Proves: a manager in project A spawning with project B's EXACT agent id (full id) is refused with the
// ordinary "does not resolve" error, nothing created (no session row, no worktree), the error naming neither
// the foreign agent's name nor its id; same-project exact id / name / slug / prefix still resolve.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("loom-wsp-");
requireHermeticEnv();
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { WORKTREES_DIR } = await import("../dist/paths.js");
const { taskKey } = await import("../dist/git/worktrees.js");

const repo = mkdtempManaged("loom-wsp-repo-");
fs.writeFileSync(path.join(repo, "README.md"), "# wsp test\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=wsp@loom -c user.name=wsp");

const now = new Date().toISOString();
const db = new Db();
for (const id of ["pA", "pB"])
  db.insertProject({ id, name: id, repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 10 } }, createdAt: now, archivedAt: null });
db.insertProfile({ id: "profDev", name: "Dev", role: "worker", description: "dev rig", allowDelta: [], skills: null, model: null, icon: null });

const ID_A = "12ab34cd-0000-4000-8000-000000000001";
const ID_B = "99ee77ff-0000-4000-8000-000000000002";
db.insertAgent({ id: ID_A, projectId: "pA", name: "Local Dev", startupPrompt: "A", position: 0, profileId: "profDev" });
db.insertAgent({ id: ID_B, projectId: "pB", name: "ForeignSecretRig", startupPrompt: "B", position: 0, profileId: "profDev" });
db.insertSession({ id: "mgrA", projectId: "pA", agentId: ID_A, engineSessionId: null, title: null,
  cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });

const tasks = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
for (const id of tasks)
  db.insertTask({ id, projectId: "pA", title: "t", body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now });

class SeamHost extends createSeamHost(PtyHost) {}
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const svc = new SessionService(db, new SeamHost(events), new OrchestrationControl());

const countSessions = () => db.listAllSessionsIncludingArchived().length;
const worktrees = [];
try {
  // --- foreign exact id: refused, nothing created, no leak ---
  const before = countSessions();
  let err = null;
  try { await svc.spawnWorker("mgrA", { taskId: tasks[0], agentId: ID_B, kickoffPrompt: "GO" }); } catch (e) { err = e; }
  check("foreign exact agent id is refused with 'does not resolve to an existing agent'",
    err != null && String(err.message).includes("does not resolve to an existing agent"));
  check("the refusal names neither the foreign agent's name nor its id (no hint)",
    err != null && !/ForeignSecretRig/.test(err.message) && !err.message.replace(ID_B, "<input>").includes(ID_B.slice(0, 8)) && !err.message.includes("did you mean"));
  check("nothing created: no new session row", countSessions() === before);
  check("nothing created: the task's worktree path does not exist", !fs.existsSync(path.join(WORKTREES_DIR, "pA", taskKey(tasks[0]))));
  check("nothing created: no loom/ branch in the repo", execSync('git branch --list "loom/*"', { cwd: repo }).toString().trim() === "");

  // control: a random NONEXISTENT uuid is indistinguishable from the foreign id once the echoed input is masked
  const randomId = randomUUID();
  let errRand = null;
  try { await svc.spawnWorker("mgrA", { taskId: tasks[0], agentId: randomId, kickoffPrompt: "GO" }); } catch (e) { errRand = e; }
  const mask = (msg, id) => String(msg).split(id).join("<ID>");
  check("control: nonexistent-uuid error equals the foreign-id error once the input id is masked",
    err != null && errRand != null && mask(errRand.message, randomId) === mask(err.message, ID_B) && mask(err.message, ID_B).includes("does not resolve"));
  check("nothing created: no worker session for pB's agent", !db.listAllSessionsIncludingArchived().some((s) => s.agentId === ID_B));

  // --- same-project paths unchanged ---
  const wExact = await svc.spawnWorker("mgrA", { taskId: tasks[1], agentId: ID_A, kickoffPrompt: "GO" });
  worktrees.push(wExact.worktreePath);
  check("same-project exact id resolves", wExact.agentId === ID_A);
  const wName = await svc.spawnWorker("mgrA", { taskId: tasks[2], agentId: "local dev", kickoffPrompt: "GO" });
  worktrees.push(wName.worktreePath);
  check("same-project name resolves", wName.agentId === ID_A);
  const wPrefix = await svc.spawnWorker("mgrA", { taskId: tasks[3], agentId: "12ab34cd", kickoffPrompt: "GO" });
  worktrees.push(wPrefix.worktreePath);
  check("same-project id-prefix resolves", wPrefix.agentId === ID_A);
  const wSlug = await svc.spawnWorker("mgrA", { taskId: tasks[4], agentId: "local-dev", kickoffPrompt: "GO" }).catch((e) => e);
  if (wSlug && wSlug.worktreePath) worktrees.push(wSlug.worktreePath);
  check("same-project slug resolves (slugifyAgentName('Local Dev') matches)", wSlug && wSlug.agentId === ID_A);
} finally {
  try {
    const { removeWorktree } = await import("../dist/git/worktrees.js");
    for (const wt of worktrees.filter(Boolean)) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } }
  } catch { /* best-effort */ }
  db.close();
  // useOwnLoomHome/mkdtempManaged sweep tmpHome + repo; the derived sibling worktrees dir is cleaned here.
  try { fs.rmSync(WORKTREES_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

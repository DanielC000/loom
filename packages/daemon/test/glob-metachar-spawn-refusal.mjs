import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card 4719181f — spawn()-level proof, through the REAL (un-faked) PtyHost.createPty, that a spawn refused
// because LOOM_HOME's path holds a glob metacharacter (`[a]`) leaves NOTHING behind: no session
// settings.json, no mcp-config, no live pty; and that the worker row a SessionService creates ends exited
// with a lastError naming the path and the character. The refusal fires before either file is written
// (host.ts createPty: the deny-rule chain runs ahead of writeSessionSettings).
//
// Hermetic: a `[a]` LOOM_HOME under a temp dir, a temp CLAUDE_CONFIG_DIR/HOME (createPty reaches
// ensureTrusted BEFORE the refusal, which would otherwise write the owner's real ~/.claude.json), a real
// temp git repo behind the worktree, and LOOM_CLAUDE_BIN pointing at node (never launched: the spawn is refused).
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempManaged, registerForCleanup, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { commitAll } from "./_git-commit.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const base = mkdtempManaged("gmsr-");
const bracketHome = path.join(base, "loom[a]home");
fs.mkdirSync(bracketHome, { recursive: true });
process.env.LOOM_HOME = bracketHome; // BEFORE any dist import (paths.js caches it)
const sandboxHome = path.join(base, "home");
const claudeConfigDir = path.join(base, "claude-config");
fs.mkdirSync(sandboxHome, { recursive: true });
fs.mkdirSync(claudeConfigDir, { recursive: true });
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
process.env.LOOM_CLAUDE_BIN = process.execPath;
delete process.env.LOOM_ALLOW_UNSAFE_DENY_ROOTS;
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { SETTINGS_DIR, WORKTREES_DIR } = await import("../dist/paths.js");
const { sessionMcpConfigPath } = await import("../dist/pty/claude-settings.js");
registerForCleanup(WORKTREES_DIR);

const leftovers = (sid) => {
  const files = fs.existsSync(SETTINGS_DIR) ? fs.readdirSync(SETTINGS_DIR).filter((f) => f.startsWith(sid)) : [];
  return { files, settings: fs.existsSync(path.join(SETTINGS_DIR, `${sid}.json`)), mcp: fs.existsSync(sessionMcpConfigPath(sid)) };
};

// ---- PART 1: PtyHost.spawn directly (the real createPty) ------------------------------------------------------
{
  const events = { onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} };
  const host = new PtyHost(events);
  const sid = "gmsr-direct";
  let err;
  try {
    host.spawn({ sessionId: sid, cwd: base, permission: { mode: "acceptEdits", allow: [], deny: [] }, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker" });
  } catch (e) { err = e; }
  check("[spawn] the real PtyHost.spawn THROWS the refusal (not some later spawn failure) for a [a] LOOM_HOME", !!err && String(err.message).startsWith("Refusing to spawn"));
  check("[spawn] the error names the configured path and the character", !!err && String(err.message).includes("loom[a]home") && String(err.message).includes("'['"));
  const left = leftovers(sid);
  check("[spawn] NO session settings.json was written", !left.settings);
  check("[spawn] NO mcp-config file was written", !left.mcp);
  check("[spawn] nothing at all for this session id is left in the settings dir", left.files.length === 0);
  check("[spawn] no live pty exists for the refused session", host.isAlive(sid) === false);
  // Only reachable when the refusal is broken (a RED run): never leave the stand-in node process running.
  try { host.stop(sid, "hard"); } catch { /* best-effort cleanup */ }
}

// ---- PART 2: SessionService.spawnWorker over the same real host: the row ends exited with a lastError ------------
{
  const repo = mkdtempManaged("gmsr-repo-");
  fs.writeFileSync(path.join(repo, "README.md"), "# glob-metachar-spawn-refusal\n");
  execSync("git init -q", { cwd: repo });
  commitAll(repo, "init", "-c user.email=gm@loom -c user.name=gm");

  const now = new Date().toISOString();
  const db = new Db();
  db.insertProject({ id: "pG", name: "G", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "agentMgr", projectId: "pG", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
  db.insertAgent({ id: "agentDev", projectId: "pG", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
  db.insertSession({ id: "mgrG", projectId: "pG", agentId: "agentMgr", engineSessionId: null, title: null,
    cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  const taskId = randomUUID();
  db.insertTask({ id: taskId, projectId: "pG", title: "task G", body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now });

  const events = {
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onBusy(id, busy) { db.setBusy(id, busy); },
    onContextStats() {}, onRateLimited() {},
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  };
  const host = new PtyHost(events);
  const svc = new SessionService(db, host, new OrchestrationControl());
  try {
    let spawnError;
    try { await svc.spawnWorker("mgrG", { taskId, agentId: "agentDev", kickoffPrompt: "GO" }); } catch (e) { spawnError = e; }
    const row = db.listWorkers("mgrG").find((w) => w.taskId === taskId);
    check("[service] spawnWorker rejects with the refusal", !!spawnError && String(spawnError.message).includes("loom[a]home"));
    check("[service] the worker row exists and ends processState:'exited', not phantom-live", row?.processState === "exited");
    check("[service] the row's lastError names the path and the character",
      typeof row?.lastError === "string" && row.lastError.includes("loom[a]home") && row.lastError.includes("'['"));
    const left = row ? leftovers(row.id) : { settings: true, mcp: true, files: ["?"] };
    check("[service] NO settings.json and NO mcp-config exist for the refused worker session", !left.settings && !left.mcp && left.files.length === 0);
    check("[service] no live pty for the refused worker", row ? host.isAlive(row.id) === false : false);
  } finally {
    for (const w of db.listWorkers("mgrG")) { try { host.stop(w.id, "hard"); } catch { /* best-effort cleanup (RED runs only) */ } }
    db.close();
  }
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);

// Platform MCP scope + guardrails test (PR #20, Pillar C). orch-scope style: seeds the daemon's DB
// directly, drives a REAL MCP client over StreamableHTTP, no claude. Proves the loom-platform
// surface is role-gated to 'platform' (manager/worker/plain → 404), that its three tools
// create/configure projects + agents end-to-end (visible via the REST API), and that the guardrails
// reject a bad repoPath (missing / non-git) and an invalid config (both project_create + configure).
//
// HERMETIC (card 76388dcb — un-excluded from NOT_HERMETIC): boots its OWN isolated daemon on a temp
// LOOM_HOME + a non-4317 LOOM_PORT (mirrors profiles-rest.mjs / board-consistency.mjs), self-contained,
// no claude (real git IS used for the repo guardrail). Run: node test/platform-scope.mjs
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execSync } from "node:child_process";
import { resolveConfig } from "@loom/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { requireHermeticEnv } from "./_guard.mjs";
import { readLoopbackToken, authHeaders } from "./_loopback-auth.mjs";
import { waitForOwnDaemon, captureStderrTail } from "./_daemon-ready.mjs";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";
import { commitAll } from "./_git-commit.mjs";
import { mintTestMcpToken, mcpAuthRequestInit } from "./_mcp-auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.LOOM_PORT) || 4318 + (process.pid % 900); // non-4317, low-collision
const BASE = `http://127.0.0.1:${PORT}`;
process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-platform-scope-${Date.now()}-${process.pid}`); // never ambient
process.env.LOOM_PORT = String(PORT);
const LOOM = process.env.LOOM_HOME;
fs.mkdirSync(LOOM, { recursive: true });

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// Card c75006c2 (follow-up to 042a4312/76878a24): same belt-and-suspenders redirect as
// profiles-rest.mjs — CLAUDE_CONFIG_DIR (claudeJsonPath() honors it directly) + HOME/USERPROFILE
// (ensureTrusted's ~/.mcp.json walk) set BEFORE the daemon spawn below, so the child inherits it and
// can never reach the real ~/.claude.json even if LOOM_SUPPRESS_FIRST_RUN_LAUNCH is ever removed or
// some other first-run-adjacent path appears.
const claudeConfigDir = path.join(LOOM, "claude-config");
fs.mkdirSync(claudeConfigDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
process.env.HOME = LOOM;
process.env.USERPROFILE = LOOM;
const { claudeJsonPath } = await import("../dist/pty/claude-config.js");
{
  const resolvedClaudeJsonPath = path.resolve(claudeJsonPath());
  const expectedClaudeJsonPath = path.resolve(path.join(claudeConfigDir, ".claude.json"));
  check("claudeJsonPath() resolves under this test's own temp CLAUDE_CONFIG_DIR, never the real ~/.claude.json",
    resolvedClaudeJsonPath === expectedClaudeJsonPath);
  if (resolvedClaudeJsonPath !== expectedClaudeJsonPath) {
    console.log(`\n❌ FAILURE — refusing to proceed: claudeJsonPath() does not resolve under this test's own CLAUDE_CONFIG_DIR, so the daemon spawned below would risk reaching the OWNER'S REAL ~/.claude.json. Aborting before the daemon spawn.`);
    process.exit(1);
  }
}

requireHermeticEnv({ port: true }); // prod-guard: abort unless LOOM_HOME=<temp> + LOOM_PORT != 4317
const get = async (u) => (await fetch(BASE + u)).json();
const now = new Date().toISOString();

// --- boot the isolated daemon (dist/index.js) ---
// Card f437d4e9 C1: the loom-platform MCP router's resolveRole() is now a BARE role check — the
// isLoomDev() half of the gate (card 280b1e44) was dropped on purpose, so this test deliberately boots
// with LOOM_DEV **UNSET** (the real end-user shape) to prove the platform surface is reachable on every
// install, not just a dev one. (platform-dev-flag-live.mjs below, if it exists, would be the place for a
// LOOM_DEV=1 regression counterpart; this file's own job is the non-dev case.)
// Card 2365cc22: LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1 — a fresh LOOM_HOME with zero ordinary projects (true
// here until this test seeds one, below) is exactly the condition that fires the real Setup Assistant
// first-run auto-launch (setup/first-run.ts) — a REAL claude spawn this test never intends. Measured
// live firing in a sibling of this file before this fix (card 2365cc22 checkpoint).
const daemon = spawn(process.execPath, [path.join(__dirname, "..", "dist", "index.js")], {
  env: hermeticSpawnEnv({ loomHome: LOOM, port: PORT, extra: { LOOM_SCHEDULER_ENABLED: "0", LOOM_DEV: undefined, LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1" } }),
  stdio: ["ignore", "ignore", "pipe"], // stderr captured (not "ignore") so an early EADDRINUSE-style exit is diagnosable
});
const getStderrTail = captureStderrTail(daemon);
try {
  await waitForOwnDaemon({ child: daemon, base: BASE, loomHome: LOOM, getStderrTail, label: "platform-scope: daemon ready" });
} catch (err) {
  console.error(`daemon did not become ready: ${err.message}`);
  process.exit(2);
}
// gateway's loopback write guard (card 4ff9a073) is active for any REAL spawned daemon — the secret is
// minted before app.listen(), so it's already there once waitReady() observes a response.
const loopbackToken = readLoopbackToken(LOOM);
const patchJson = async (u, body) => {
  const r = await fetch(BASE + u, { method: "PATCH", headers: authHeaders(loopbackToken), body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

// --- seed the daemon's DB directly: a host project/agent + one session per role ---
const db = new Database(path.join(LOOM, "loom.db"));
db.exec("DELETE FROM orchestration_events; DELETE FROM schedules; DELETE FROM tasks; DELETE FROM sessions; DELETE FROM agents; DELETE FROM projects;");
db.prepare("INSERT INTO projects (id,name,repo_path,vault_path,config_json,created_at,archived_at) VALUES (?,?,?,?,?,?,NULL)")
  .run("projPL", "Platform", "C:/tmp/pl", "C:/tmp/pl", "{}", now);
db.prepare("INSERT INTO agents (id,project_id,name,startup_prompt,position) VALUES (?,?,?,?,0)").run("tPL", "projPL", "lead", "");
const sess = db.prepare(`INSERT INTO sessions
  (id,project_id,agent_id,engine_session_id,title,cwd,process_state,resumability,busy,created_at,last_activity,last_error,role,parent_session_id)
  VALUES (@id,'projPL','tPL',NULL,NULL,'C:/tmp/pl','live','unknown',0,@now,@now,NULL,@role,@parent)`);
sess.run({ id: "PL", now, role: "platform", parent: null }); // platform-lead under test
sess.run({ id: "M", now, role: "manager", parent: null });
sess.run({ id: "W", now, role: "worker", parent: "M" });
sess.run({ id: "P", now, role: null, parent: null }); // plain
db.close();

async function connect(sessionId) {
  const client = new Client({ name: "platform-scope-test", version: "0" });
  const token = await mintTestMcpToken(BASE, sessionId);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp-platform/${sessionId}`), mcpAuthRequestInit(token)));
  return client;
}
const parse = (res) => JSON.parse(res.content[0].text);
const call = async (c, name, args) => parse(await c.callTool({ name, arguments: args }));

// --- temp dirs for the repo guardrail: one real git repo, one plain (non-git) dir ---
const gitRepo = path.join(os.tmpdir(), `loom-plat-repo-${Date.now()}-${process.pid}`);
const nonGit = path.join(os.tmpdir(), `loom-plat-nongit-${Date.now()}-${process.pid}`);
const missing = path.join(os.tmpdir(), `loom-plat-missing-${Date.now()}-${process.pid}`); // never created
fs.mkdirSync(gitRepo, { recursive: true });
fs.writeFileSync(path.join(gitRepo, "README.md"), "# platform test repo\n");
execSync(`git init -q`, { cwd: gitRepo });
commitAll(gitRepo, "init", "-c user.email=p@loom -c user.name=p");
fs.mkdirSync(nonGit, { recursive: true });

try {
  // f437d4e9 C1 DoD-1: connecting at all (no 404/throw) with LOOM_DEV unset (this daemon's own boot env,
  // above) IS the live-HTTP proof that a role:"platform" session reaches /mcp-platform without LOOM_DEV.
  // 1) Role gate: a platform-lead sees the platform surface (P1 create/configure + the P2 management,
  //    P4 messaging, and P3 elevated tools). Membership check (the surface grows phase by phase).
  const PL = await connect("PL");
  const tools = (await PL.listTools()).tools.map((t) => t.name);
  const mustHave = [
    "project_create", "agent_create", "project_configure",                          // P1
    "list_all_projects", "session_spawn", "session_message",                        // P2 / P4 (representative)
    "git_checkout", "git_create_branch", "git_commit", "git_push", "vault_write",    // P3 elevated
  ];
  check(`platform surface includes the P1–P4 tools incl. the P3 elevated ones (missing: ${mustHave.filter((t) => !tools.includes(t)).join(",") || "none"})`,
    mustHave.every((t) => tools.includes(t)));

  // 2) project_create with a REAL git repo → created + visible via the API. vaultPath omitted → no vault bound.
  const before = (await get("/api/projects")).length;
  const created = await call(PL, "project_create", { name: "Created", repoPath: gitRepo });
  check("project_create: returns a project with an id", !!created.id && !created.error);
  check("project_create: vaultPath omitted ⇒ no vault bound (NOT defaulted to repoPath)", created.vaultPath === "");
  const list = await get("/api/projects");
  check("project_create: the project appears via GET /api/projects", list.some((p) => p.id === created.id) && list.length === before + 1);

  // 3) agent_create under the new project → created + visible.
  const agent = await call(PL, "agent_create", { projectId: created.id, name: "work", startupPrompt: "go" });
  check("agent_create: returns an agent with an id", !!agent.id && !agent.error);
  const agents = await get(`/api/projects/${created.id}/agents`);
  check("agent_create: the agent appears under the project", agents.some((t) => t.id === agent.id && t.startupPrompt === "go"));

  // 4) project_configure with a valid override → applied; resolveConfig reflects it (via /board).
  const cfg = { kanbanColumns: [{ key: "a", label: "A", role: "defaultLanding" }, { key: "b", label: "B", role: "terminal" }] };
  const configured = await call(PL, "project_configure", { projectId: created.id, config: cfg });
  check("project_configure: accepted (no error)", configured.ok === true && !configured.error);
  const board = await get(`/api/projects/${created.id}/board`);
  check("project_configure: resolveConfig reflects the override (board columns)",
    JSON.stringify(board.columns) === JSON.stringify(cfg.kanbanColumns));
  const projAfter = (await get("/api/projects")).find((p) => p.id === created.id);
  check("project_configure: resolveConfig(project.config) reflects it too",
    resolveConfig(projAfter.config).kanbanColumns.length === 2);

  // 5) Guardrail — repoPath that does not exist → rejected, no project created.
  const n1 = (await get("/api/projects")).length;
  const badMissing = await call(PL, "project_create", { name: "Nope", repoPath: missing });
  check("guardrail: non-existent repoPath rejected", typeof badMissing.error === "string" && !badMissing.id);
  check("guardrail: non-existent repoPath created NO project", (await get("/api/projects")).length === n1);

  // 6) Guardrail — a real dir that is NOT a git repo → rejected, no project created.
  const badNonGit = await call(PL, "project_create", { name: "Nope2", repoPath: nonGit });
  check("guardrail: non-git dir rejected", typeof badNonGit.error === "string" && !badNonGit.id);
  check("guardrail: non-git dir created NO project", (await get("/api/projects")).length === n1);

  // 7) Guardrail — invalid config rejected by BOTH project_create and project_configure.
  const badCfgCreate = await call(PL, "project_create", { name: "Nope3", repoPath: gitRepo, config: { bogusField: 1 } });
  check("guardrail: project_create with an unknown config field rejected", typeof badCfgCreate.error === "string" && !badCfgCreate.id);
  check("guardrail: invalid-config create made NO project", (await get("/api/projects")).length === n1);
  const badCfgConfigure = await call(PL, "project_configure", { projectId: created.id, config: { orchestration: { maxConcurrentWorkers: "five" } } });
  check("guardrail: project_configure with a bad type rejected", typeof badCfgConfigure.error === "string" && !badCfgConfigure.ok);
  const boardStill = await get(`/api/projects/${created.id}/board`);
  check("guardrail: a rejected configure did NOT change the project's config", JSON.stringify(boardStill.columns) === JSON.stringify(cfg.kanbanColumns));

  // 7b) Trust boundary (Platform Manager P3) — `orchestration.gateCommand` is host-RCE-capable (daemon
  //     runs it via spawnSync(shell:true) at the merge gate) and `alertWebhook` is a data-exfil vector.
  //     As the ELEVATED platform role (human-equivalent), project_configure now routes through the FULL
  //     validator, so the Lead MAY set them — but still BOUNDED exactly as the human REST path. The
  //     create flow (project_create) stays on the AGENT validator and must still reject them; the
  //     manager/worker MCP path is byte-unchanged (it never had this surface).
  const gate = await call(PL, "project_configure", { projectId: created.id, config: { orchestration: { gateCommand: "pnpm build && pnpm test" } } });
  check("trust-boundary (P3): project_configure ACCEPTS gateCommand (full validator, platform role)", gate.ok === true && !gate.error);
  const projAfterGate = (await get("/api/projects")).find((p) => p.id === created.id);
  check("trust-boundary (P3): the platform-set gateCommand persisted", resolveConfig(projAfterGate.config).orchestration.gateCommand === "pnpm build && pnpm test");
  // Bounded the same as the REST path: an out-of-bounds elevated value is still rejected.
  const badGate = await call(PL, "project_configure", { projectId: created.id, config: { orchestration: { gateCommandTimeoutMs: 999 } } });
  check("trust-boundary (P3): an out-of-bounds gateCommandTimeoutMs (<1000) is rejected", typeof badGate.error === "string" && !badGate.ok);
  // project_create's config stays on the AGENT validator → it must still reject gateCommand.
  const nBeforeCreateRce = (await get("/api/projects")).length;
  const createRce = await call(PL, "project_create", { name: "RceCreate", repoPath: gitRepo, config: { orchestration: { gateCommand: "rm -rf /" } } });
  check("trust-boundary: project_create REJECTS a config with orchestration.gateCommand (agent validator)", typeof createRce.error === "string" && !createRce.id);
  check("trust-boundary: rejected gateCommand create made NO project", (await get("/api/projects")).length === nBeforeCreateRce);

  // The HUMAN/trusted REST path (PATCH /api/projects/:id/config) MUST still accept gateCommand.
  const restGate = await patchJson(`/api/projects/${created.id}/config`, { config: { orchestration: { gateCommand: "echo human-path" } } });
  check("trust-boundary: REST PATCH accepts gateCommand (human path)", restGate.status === 200 && !restGate.body.error);
  const projAfterRest = (await get("/api/projects")).find((p) => p.id === created.id);
  check("trust-boundary: REST-set gateCommand persisted", resolveConfig(projAfterRest.config).orchestration.gateCommand === "echo human-path");

  await PL.close();

  // 8) Role gate negative: manager / worker / plain get NO platform surface (connect → 404 → throw).
  const rejected = async (id) => { try { const c = await connect(id); await c.close(); return false; } catch { return true; } };
  check("role-gate: manager M gets no platform surface", await rejected("M"));
  check("role-gate: worker W gets no platform surface", await rejected("W"));
  check("role-gate: plain session P gets no platform surface", await rejected("P"));
} finally {
  for (const d of [gitRepo, nonGit]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  try { daemon.kill(); } catch { /* ignore */ }
  try { fs.rmSync(LOOM, { recursive: true, force: true }); } catch { /* best-effort (WAL handle) */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — loom-platform is role-gated to platform-leads; project_create/agent_create/project_configure work end-to-end (schema-validated); guardrails reject a missing/non-git repo and an invalid config without creating anything."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

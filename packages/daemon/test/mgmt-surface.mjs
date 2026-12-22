// Manager self-service management surface test (Task 3de74275, Option B). Mirrors orch-scope.mjs /
// platform-scope.mjs: seeds the daemon's DB directly, drives a REAL MCP client over StreamableHTTP,
// NO claude. Proves the six new MANAGER-ONLY tools work end-to-end (visible via REST), that the
// trust-boundary guardrails hold (gateCommand rejected on the agent path; a profile can only be
// ASSIGNED if a human already minted it — a non-existent profileId is rejected; profile CREATE/edit
// is NOT on the surface), and that a WORKER never sees any of them (role gate at the surface).
//
// HERMETIC (card 76388dcb — un-excluded from NOT_HERMETIC): boots its OWN isolated daemon on a temp
// LOOM_HOME + a non-4317 LOOM_PORT (mirrors profiles-rest.mjs / board-consistency.mjs), self-contained,
// no claude. Run: node test/mgmt-surface.mjs
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { resolveConfig } from "@loom/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { requireHermeticEnv } from "./_guard.mjs";
import { readLoopbackToken, authHeaders } from "./_loopback-auth.mjs";
import { waitForOwnDaemon, captureStderrTail } from "./_daemon-ready.mjs";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";
import { mintTestMcpToken, mcpAuthRequestInit } from "./_mcp-auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.LOOM_PORT) || 4318 + (process.pid % 900); // non-4317, low-collision
const BASE = `http://127.0.0.1:${PORT}`;
process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-mgmt-surface-${Date.now()}-${process.pid}`); // never ambient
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
const now = new Date().toISOString();
const get = async (u) => (await fetch(BASE + u)).json();

// --- boot the isolated daemon (dist/index.js) ---
// Card 280b1e44: LOOM_DEV=1 — this test's own item 8 drives /mcp-platform (a LOOM_DEV-only surface since
// mcp/platform.ts's resolveRole gate), mirroring platform-scope.mjs's own identical fix.
// Card 2365cc22: LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1 — a fresh LOOM_HOME with zero ordinary projects (true
// here until this test seeds one, below) is exactly the condition that fires the real Setup Assistant
// first-run auto-launch (setup/first-run.ts) — a REAL claude spawn this test never intends. Measured
// live firing in a sibling of this file before this fix (card 2365cc22 checkpoint).
const daemon = spawn(process.execPath, [path.join(__dirname, "..", "dist", "index.js")], {
  env: hermeticSpawnEnv({ loomHome: LOOM, port: PORT, extra: { LOOM_SCHEDULER_ENABLED: "0", LOOM_DEV: "1", LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1" } }),
  stdio: ["ignore", "ignore", "pipe"], // stderr captured (not "ignore") so an early EADDRINUSE-style exit is diagnosable
});
const getStderrTail = captureStderrTail(daemon);
try {
  await waitForOwnDaemon({ child: daemon, base: BASE, loomHome: LOOM, getStderrTail, label: "mgmt-surface: daemon ready" });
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

try {

// --- seed the daemon's DB directly: a project + agent, a human-authored profile, and one session per role ---
const db = new Database(path.join(LOOM, "loom.db"));
db.exec("DELETE FROM orchestration_events; DELETE FROM schedules; DELETE FROM tasks; DELETE FROM sessions; DELETE FROM agents; DELETE FROM profiles; DELETE FROM projects;");
db.prepare("INSERT INTO projects (id,name,repo_path,vault_path,config_json,created_at,archived_at) VALUES (?,?,?,?,?,?,NULL)")
  .run("projM", "Mgmt", "C:/tmp/m", "C:/tmp/m", "{}", now);
db.prepare("INSERT INTO projects (id,name,repo_path,vault_path,config_json,created_at,archived_at) VALUES (?,?,?,?,?,?,NULL)")
  .run("projArch", "ToArchive", "C:/tmp/a", "C:/tmp/a", "{}", now);
db.prepare("INSERT INTO agents (id,project_id,name,startup_prompt,position,profile_id) VALUES (?,?,?,?,0,NULL)")
  .run("tM", "projM", "lead", "do the thing");
// A human-authored profile (the only kind that exists — profile CREATE is human-only). Assignable.
db.prepare("INSERT INTO profiles (id,name,role,description,allow_delta,skills,model,icon,browser_testing) VALUES (?,?,?,?,?,?,?,?,?)")
  .run("profQA", "QA Tester", "worker", "browser rig", "[]", null, null, null, 1);
const sess = db.prepare(`INSERT INTO sessions
  (id,project_id,agent_id,engine_session_id,title,cwd,process_state,resumability,busy,created_at,last_activity,last_error,role,parent_session_id)
  VALUES (@id,'projM','tM',NULL,NULL,'C:/tmp/m','live','unknown',0,@now,@now,NULL,@role,@parent)`);
sess.run({ id: "M", now, role: "manager", parent: null }); // manager under test
sess.run({ id: "W", now, role: "worker", parent: "M" });   // its worker
sess.run({ id: "P", now, role: null, parent: null });      // plain
db.close();

async function connect(base, sessionId) {
  const client = new Client({ name: "mgmt-surface-test", version: "0" });
  const token = await mintTestMcpToken(BASE, sessionId);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/${base}/${sessionId}`), mcpAuthRequestInit(token)));
  return client;
}
const parse = (res) => JSON.parse(res.content[0].text);
const call = async (c, name, args) => parse(await c.callTool({ name, arguments: args }));

const M = await connect("mcp-orch", "M");

// 0) Surface: the manager sees the six new management tools alongside the existing surface.
const mTools = (await M.listTools()).tools.map((t) => t.name);
const six = ["agent_assign_profile", "agent_update", "project_update", "project_archive", "schedule_create", "schedule_update"];
check(`manager surface includes all six management tools (missing: ${six.filter((t) => !mTools.includes(t)).join(",") || "none"})`,
  six.every((t) => mTools.includes(t)));

// 1) agent_assign_profile — ASSIGN an existing human-authored profile (the core QA-rig fix).
const assigned = await call(M, "agent_assign_profile", { agentId: "tM", profileId: "profQA" });
check("agent_assign_profile: assigns an existing profile (no error)", assigned.profileId === "profQA" && !assigned.error);
const agentsAfter = await get("/api/projects/projM/agents");
check("agent_assign_profile: REST reflects the assignment", agentsAfter.find((a) => a.id === "tM")?.profileId === "profQA");

// 1a) GUARDRAIL (no-capability-minting): a non-existent profileId is REJECTED (can't conjure a rig).
const badProfile = await call(M, "agent_assign_profile", { agentId: "tM", profileId: "does-not-exist" });
check("agent_assign_profile: non-existent profileId rejected (no minting)", badProfile.error === "profile not found");
check("agent_assign_profile: a rejected assign left the prior assignment intact",
  (await get("/api/projects/projM/agents")).find((a) => a.id === "tM")?.profileId === "profQA");

// 1b) profileId: null clears the assignment.
const cleared = await call(M, "agent_assign_profile", { agentId: "tM", profileId: null });
check("agent_assign_profile: null clears the assignment", cleared.profileId === null && !cleared.error);

// 2) agent_update — name (title) + startupPrompt; reflected via REST. Structural only.
const updated = await call(M, "agent_update", { agentId: "tM", name: "lead-2", startupPrompt: "new brief" });
check("agent_update: updates name + startupPrompt", updated.name === "lead-2" && updated.startupPrompt === "new brief" && !updated.error);
const agentRest = (await get("/api/projects/projM/agents")).find((a) => a.id === "tM");
check("agent_update: REST reflects the edit", agentRest.name === "lead-2" && agentRest.startupPrompt === "new brief");
check("agent_update: a missing agent is rejected", (await call(M, "agent_update", { agentId: "nope", name: "x" })).error?.includes("does not resolve to an existing agent"));

// 3) project_update — structural (name/vaultPath) + a VALID config override.
const newVaultPath = path.join(os.tmpdir(), "m2");
const pu = await call(M, "project_update", { projectId: "projM", name: "Mgmt-2", vaultPath: newVaultPath });
check("project_update: updates name + vaultPath", pu.name === "Mgmt-2" && pu.vaultPath === newVaultPath && !pu.error);
const okCfg = await call(M, "project_update", { projectId: "projM", config: { kanbanColumns: [{ key: "a", label: "A", role: "defaultLanding" }, { key: "b", label: "B", role: "terminal" }] } });
check("project_update: a valid config override is accepted", !okCfg.error);
const board = await get("/api/projects/projM/board");
check("project_update: resolveConfig reflects the config override (board columns)", board.columns.length === 2);

// 3a) TRUST BOUNDARY — orchestration.gateCommand (host-RCE) is REJECTED on the agent path.
const rce = await call(M, "project_update", { projectId: "projM", config: { orchestration: { gateCommand: "calc.exe" } } });
check("project_update: REJECTS orchestration.gateCommand (agent path)", typeof rce.error === "string" && rce.error.includes("invalid config"));
const projAfterRce = (await get("/api/projects")).find((p) => p.id === "projM");
check("project_update: rejected gateCommand left stored config UNCHANGED (default gateCommand)",
  resolveConfig(projAfterRce.config).orchestration.gateCommand === "" &&
  JSON.stringify((await get("/api/projects/projM/board")).columns) === JSON.stringify(board.columns));
// 3b) An unknown config key is rejected too (strict schema — same reject-set posture).
const badKey = await call(M, "project_update", { projectId: "projM", config: { alertWebhook: "http://evil" } });
check("project_update: REJECTS an unknown config key (e.g. alertWebhook)", typeof badKey.error === "string");
// 3c) The HUMAN REST path keeps full power — it still accepts gateCommand.
const restGate = await patchJson("/api/projects/projM/config", { config: { orchestration: { gateCommand: "pnpm build && pnpm test" } } });
check("trust-boundary: REST PATCH still accepts gateCommand (human path)", restGate.status === 200 && !restGate.body.error);

// 4) schedule_create — valid cron schedule appears via REST; invalid cron + missing agent rejected.
const sched = await call(M, "schedule_create", { agentId: "tM", cron: "0 9 * * *" });
check("schedule_create: returns a schedule with an id + computed nextFireAt", !!sched.id && !!sched.nextFireAt && !sched.error);
check("schedule_create: the schedule appears via GET /api/schedules", (await get("/api/schedules")).some((s) => s.id === sched.id));
check("schedule_create: an invalid cron expression is rejected", (await call(M, "schedule_create", { agentId: "tM", cron: "not a cron" })).error === "invalid cron expression");
check("schedule_create: a missing agent is rejected", (await call(M, "schedule_create", { agentId: "nope", cron: "0 9 * * *" })).error === "agent not found");

// 5) schedule_update — toggle enabled + change cron (recomputes nextFireAt); invalid cron rejected.
const su = await call(M, "schedule_update", { scheduleId: sched.id, enabled: false, cron: "30 8 * * *" });
check("schedule_update: applies enabled=false + new cron", su.enabled === false && su.cron === "30 8 * * *" && !su.error);
check("schedule_update: an invalid cron is rejected", (await call(M, "schedule_update", { scheduleId: sched.id, cron: "bogus" })).error === "invalid cron expression");
check("schedule_update: a missing (well-formed-length) schedule is rejected", (await call(M, "schedule_update", { scheduleId: "nopenopenope", enabled: true })).error === "schedule not found");
// card 52b812c6 DoD-3: a ref shorter than the 8-char prefix floor gets its OWN "too short" error,
// distinct from a genuinely-unresolvable one ("nope" above is 4 chars — this used to collapse into the
// same bare "schedule not found" the missing-schedule case gets, silently conflating "malformed" with
// "deleted").
check("schedule_update: a ref shorter than the 8-char prefix floor gets its own 'too short' error",
  /too short/.test((await call(M, "schedule_update", { scheduleId: "nope", enabled: true })).error ?? ""));

// 5a) card 52b812c6 — schedule_update was exact-id-only (db.getSchedule), so a well-formed 8-char
// id-prefix naming a LIVE, ENABLED schedule returned the same "schedule not found" as a genuinely
// deleted one. Now resolves like every sibling *_get/*_update tool.
const suPrefix = await call(M, "schedule_update", { scheduleId: sched.id.slice(0, 8), enabled: true });
check("schedule_update: an 8-char id-prefix resolves the same schedule (not 'schedule not found')",
  suPrefix.id === sched.id && suPrefix.enabled === true && !suPrefix.error);

// 5b) schedule_get / schedule_list — card 52b812c6's read half: a manager previously had
// schedule_create/schedule_update (both WRITES) and no read at all.
check("manager surface also includes schedule_get + schedule_list (the read half)",
  ["schedule_get", "schedule_list"].every((t) => mTools.includes(t)));
const sg = await call(M, "schedule_get", { scheduleId: sched.id });
check("schedule_get: returns the full record by full id, incl. nextFireAtLocal",
  sg.id === sched.id && sg.cron === "30 8 * * *" && typeof sg.nextFireAtLocal === "string" && !sg.error);
const sgPrefix = await call(M, "schedule_get", { scheduleId: sched.id.slice(0, 8) });
check("schedule_get: resolves the same record by an 8-char id-prefix", sgPrefix.id === sched.id && !sgPrefix.error);
check("schedule_get: a missing (well-formed-length) schedule is rejected", (await call(M, "schedule_get", { scheduleId: "deadbeef" })).error === "schedule not found");
// card 52b812c6 DoD-3: a ref shorter than the 8-char prefix floor gets its OWN error, distinct from a
// genuinely-unresolvable one.
check("schedule_get: a ref shorter than the 8-char prefix floor gets its own 'too short' error",
  /too short/.test((await call(M, "schedule_get", { scheduleId: "short1" })).error ?? ""));
const sl = await call(M, "schedule_list", {});
check("schedule_list: an array including the created/updated schedule", Array.isArray(sl) && sl.some((s) => s.id === sched.id));
check("schedule_list: each row carries nextFireAtLocal (the local-time cross-check)", sl.every((s) => typeof s.nextFireAtLocal === "string"));

// 5c) own-project scoping (never leaks a foreign project's schedule, by full id OR by prefix). Insert
// one directly for projArch's own agent — there's no manager session there to call schedule_create.
const dbFgn = new Database(path.join(LOOM, "loom.db"));
dbFgn.prepare("INSERT INTO agents (id,project_id,name,startup_prompt,position,profile_id) VALUES (?,?,?,?,0,NULL)")
  .run("tA", "projArch", "lead-a", "do the other thing");
const foreignId = "ffffffff-0000-4000-8000-000000000001";
dbFgn.prepare(`INSERT INTO schedules (id,name,agent_id,cron,enabled,next_fire_at,last_fired_at,created_at,kind,prompt)
  VALUES (?,?,?,?,1,?,NULL,?,'manager',NULL)`).run(foreignId, "foreign", "tA", "0 9 * * *", now, now);
dbFgn.close();
// schedule_get is a READ — it must NOT be a cross-project existence oracle. A foreign schedule's FULL
// id reads the SAME plain "schedule not found" as a genuinely nonexistent one (never "outside your
// project", which would reveal that a schedule with that exact id exists somewhere).
const foreignFull = await call(M, "schedule_get", { scheduleId: foreignId });
check("schedule_get: a foreign schedule's FULL id reads a plain 'schedule not found' (no cross-project existence oracle)",
  foreignFull.error === "schedule not found");
// schedule_update is a WRITE — the sibling agent_assign_profile/agent_update convention (a real
// cross-project id falls through to the clearer, content-free "outside your project" rejection) is
// intentionally UNCHANGED here.
const foreignUpdate = await call(M, "schedule_update", { scheduleId: foreignId, enabled: true });
check("schedule_update: a foreign schedule's FULL id still gets the clearer own-project boundary error (WRITE convention, unchanged)",
  typeof foreignUpdate.error === "string" && /outside your project/.test(foreignUpdate.error));
const foreignPrefix = await call(M, "schedule_get", { scheduleId: foreignId.slice(0, 8) });
check("schedule_get: a foreign schedule's id-PREFIX never resolves (own-project-scoped candidate set)",
  foreignPrefix.error === "schedule not found");
const listAfterForeign = await call(M, "schedule_list", {});
check("schedule_list: never includes a foreign project's schedule", !listAfterForeign.some((s) => s.id === foreignId));

// 5d) an AMBIGUOUS id-prefix (two of M's OWN schedules sharing the same first 8 hex chars) names both
// candidate ids rather than silently picking one.
const dbDup = new Database(path.join(LOOM, "loom.db"));
const dupPrefix = "abcdabcd";
const dupId1 = `${dupPrefix}-1111-4000-8000-000000000001`;
const dupId2 = `${dupPrefix}-2222-4000-8000-000000000002`;
for (const id of [dupId1, dupId2]) {
  dbDup.prepare(`INSERT INTO schedules (id,name,agent_id,cron,enabled,next_fire_at,last_fired_at,created_at,kind,prompt)
    VALUES (?,?,?,?,1,?,NULL,?,'manager',NULL)`).run(id, `dup-${id}`, "tM", "0 9 * * *", now, now);
}
dbDup.close();
const ambiguous = await call(M, "schedule_get", { scheduleId: dupPrefix });
check("schedule_get: an ambiguous id-prefix names both candidate ids (never silently picks one)",
  typeof ambiguous.error === "string" && ambiguous.error.includes("ambiguous") &&
  ambiguous.error.includes(dupId1) && ambiguous.error.includes(dupId2));

// 6) project_archive — own-project-scope trust boundary (commit 6008062, business-rule coverage lives
//    in mgr-own-project-scope.mjs, which calls the service directly). This proves the SAME boundary
//    holds over the REAL wire — the MCP tool actually returns an {error} shape instead of throwing raw
//    — plus the end-to-end success path. Runs LAST for M: archiving M's own project (projM) would break
//    every earlier check above that references projM/tM, so this can't run any earlier.
check("project_archive: projArch (a DIFFERENT project) is present before the rejected attempt", (await get("/api/projects")).some((p) => p.id === "projArch"));
const archForeign = await call(M, "project_archive", { projectId: "projArch" });
check("project_archive: a projectId outside M's own project is REJECTED (trust boundary)",
  typeof archForeign.error === "string" && /outside your project/.test(archForeign.error));
check("project_archive: the rejected attempt left projArch un-archived", (await get("/api/projects")).some((p) => p.id === "projArch"));
const archOwn = await call(M, "project_archive", { projectId: "projM" });
check("project_archive: M's OWN project succeeds", archOwn.archived === true && !archOwn.error);
check("project_archive: projM no longer in the active list", !(await get("/api/projects")).some((p) => p.id === "projM"));

await M.close();

// 7) ROLE GATE — a WORKER connects but sees ONLY {gate_cancel, gate_queue, gate_status, my_context,
//    run_gate, worker_report}; NONE of the management tools. (This assertion was already stale before card 7f96aa09
//    — it never accounted for my_context, added to the worker branch by 5561afb8 — fixed as a drive-by
//    while updating it for run_gate, the same worker-surface-enumeration assertion category. gate_status,
//    card fc243a43's read-only own-op-scoped complement to run_gate, and gate_queue, card d04f9c76's
//    read-only project-scoped daemon-wide queue snapshot, and directive_status, card 35c96aa6's read-only
//    own-lineage-scoped delivery-history complement, and gate_cancel, card a0d912f5's own-op-scoped write
//    (cancel only your own run_gate self-check), are the latest additions.)
const W = await connect("mcp-orch", "W");
const wTools = (await W.listTools()).tools.map((t) => t.name).sort();
check(`role-gate: worker sees ONLY [directive_status, gate_cancel, gate_queue, gate_status, job_cancel, job_list, job_result, job_run, my_context, park_me, run_gate, worker_report] (got ${wTools.join(",")})`, wTools.join(",") === "directive_status,gate_cancel,gate_queue,gate_status,job_cancel,job_list,job_result,job_run,my_context,park_me,run_gate,worker_report");
check("role-gate: worker sees NONE of the six management tools", six.every((t) => !wTools.includes(t)));
await W.close();
// A plain session gets no orchestration surface at all (404 → throw).
const rejected = async (id) => { try { const c = await connect("mcp-orch", id); await c.close(); return false; } catch { return true; } };
check("role-gate: plain session rejected (no orchestration surface)", await rejected("P"));

// 8) agent_create profileId (platform surface, Task item 2): the platform-lead path may ASSIGN an
//    existing profile at create time (stops the inert profileId:null hardcode) but cannot mint one.
//    Seed a platform session and exercise it directly.
const db2 = new Database(path.join(LOOM, "loom.db"));
db2.prepare(`INSERT INTO sessions
  (id,project_id,agent_id,engine_session_id,title,cwd,process_state,resumability,busy,created_at,last_activity,last_error,role,parent_session_id)
  VALUES (@id,'projM','tM',NULL,NULL,'C:/tmp/m','live','unknown',0,@now,@now,NULL,'platform',NULL)`).run({ id: "PL", now });
db2.close();
const PL = await connect("mcp-platform", "PL");
const ac = await call(PL, "agent_create", { projectId: "projM", name: "qa", startupPrompt: "test", profileId: "profQA" });
check("agent_create: assigns an existing profileId (no inert profileId:null)", ac.profileId === "profQA" && !ac.error);
const acBad = await call(PL, "agent_create", { projectId: "projM", name: "qa2", profileId: "ghost" });
check("agent_create: a non-existent profileId is rejected (no minting)", acBad.error === "profile not found" && !acBad.id);
await PL.close();

console.log(failures === 0
  ? "\n✅ ALL PASS — the manager self-service management surface works end-to-end (assign profile / update agent / update+archive project / create+update schedule / list+get schedules), the trust-boundary guardrails hold (gateCommand rejected on the agent path; profiles can only be ASSIGNED, never minted; schedule_get never leaks a foreign schedule's existence, unlike schedule_update's own-project rejection), and workers/plain sessions never see any of it."
  : `\n❌ ${failures} FAILURE(S).`);
} finally {
  try { daemon.kill(); } catch { /* ignore */ }
  try { fs.rmSync(LOOM, { recursive: true, force: true }); } catch { /* best-effort (WAL handle) */ }
}
process.exit(failures === 0 ? 0 : 1);

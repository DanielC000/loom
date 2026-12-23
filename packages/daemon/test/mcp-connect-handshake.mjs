import { requireHermeticEnv } from "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 80c113f7 — the daemon side of the MCP connect check, against the REAL gateway (buildServer + a real
// ephemeral TCP port + a real MCP SDK client) and the REAL PtyHost state machine (fake pty seam, no claude):
//  (A) a handshake the engine ABANDONED (its connect timeout, scaled down) is NOT recorded as completed even
//      though the daemon eventually dispatches it, while a prompt handshake on the same route IS — the
//      difference `mcpRouterSeenAt` cannot see;
//  (B) the handshake itself (initialize + tools/list on /mcp and /mcp-orch) spawns NO child process at all
//      (git or otherwise) and answers in well under the engine's connect timeout, even with every process
//      spawn made to hang — the handshake is independent of git and slow I/O;
//  (C) PtyHost records exactly the first-party routers `buildMcpServers` mounted, starts the connect-check
//      clock at the first SessionStart / first hook (never at spawn, never at a fallback markReady), resets
//      all of it on a respawn, and a stale old-pty exit never deletes a respawn's record.
import fs from "node:fs";
import path from "node:path";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempManaged } from "./_tmp-fixture.mjs";
import { mcpAuthStub, mcpAuthRequestInit } from "./_mcp-auth.mjs";

const TMP = mkdtempManaged("loom-mcpconn-");
process.env.LOOM_HOME = TMP;
process.env.LOOM_PORT = String(45219 + (process.pid % 900)); // cosmetic — the gateway below binds an ephemeral port
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
requireHermeticEnv();

// Spawn tracer, installed BEFORE any dist import so every `import { spawn } from "node:child_process"` in the
// daemon binds the traced version. Every traced spawn is recorded; a "hung" child is the strongest stand-in
// for a git call stalled on a starved host (the call never returns). Only armed inside window (B).
const spawned = [];
let hangSpawns = false;
for (const name of ["spawn", "execFile", "exec", "fork", "spawnSync", "execFileSync", "execSync"]) {
  const real = cp[name];
  cp[name] = function traced(...args) {
    spawned.push(`${name}:${String(args[0]).slice(0, 60)}`);
    if (hangSpawns) throw new Error(`test: child process ${name} attempted during the handshake window`);
    return real.apply(this, args);
  };
}
syncBuiltinESMExports();

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { TaskMcpRouter } = await import("../dist/mcp/server.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { PtyHost, buildMcpServers } = await import("../dist/pty/host.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------- (A) + (B): the real gateway ----------------------------------------
const now = new Date().toISOString();
const db = new Db(path.join(TMP, "loom.db"));
db.insertProject({ id: "p", name: "P", repoPath: "/x", vaultPath: "/x", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "a", startupPrompt: "x", position: 0 });
for (const [id, role] of [["S", "worker"], ["M", "manager"]]) {
  db.insertSession({ id, projectId: "p", agentId: "a", engineSessionId: null, title: null, cwd: "/x", processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role });
}
const ptyAuth = mcpAuthStub();
const tokenS = ptyAuth.registerTestMcpSession("S");
const tokenM = ptyAuth.registerTestMcpSession("M");
const completed = []; // `${sessionId}:${router}`
const stub = {};
const realTask = new TaskMcpRouter(db, {});
// The tasks router with a STALLED initialize for session S (a starved event loop / a stuck sync step): it
// answers only after `stallMs`. `delayedDone` resolves when that late handler has finished, so the assertion
// below anchors on an observable event instead of a fixed wait.
let stallMs = 0;
let resolveDelayed;
const delayedDone = new Promise((r) => { resolveDelayed = r; });
const taskRouter = {
  resolveProject: (sid) => realTask.resolveProject(sid),
  dispose: () => {},
  async handle(req, res, sid, body, attributions) {
    if (stallMs > 0 && body?.method === "initialize") {
      await sleep(stallMs);
      try { await realTask.handle(req, res, sid, body, attributions); } finally { resolveDelayed(); }
      return;
    }
    return realTask.handle(req, res, sid, body, attributions);
  },
};
const app = await buildServer({
  db,
  pty: { markMcpSeen: () => false, recordMcpRouterSeen: () => {}, recordMcpInitializeCompleted: (sid, router) => completed.push(`${sid}:${router}`), ...ptyAuth },
  sessions: stub, mcp: taskRouter, orchMcp: new OrchestrationMcpRouter(db, {}),
  platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, operatorMcp: stub, runMcp: stub,
  control: stub, usageStatus: stub, requestShutdown: () => {},
});
await app.listen({ port: 0, host: "127.0.0.1" });
const { port } = app.server.address();
const BASE = `http://127.0.0.1:${port}`;

// (B) first, with every spawn forbidden: the full handshake on both routers is fast and spawns nothing.
{
  hangSpawns = true;
  const t0 = Date.now();
  const c1 = new Client({ name: "hs-task", version: "0" });
  await c1.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/S`), mcpAuthRequestInit(tokenS)));
  const tools1 = await c1.listTools();
  const c2 = new Client({ name: "hs-orch", version: "0" });
  await c2.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp-orch/M`), mcpAuthRequestInit(tokenM)));
  const tools2 = await c2.listTools();
  const elapsed = Date.now() - t0;
  hangSpawns = false;
  await c1.close(); await c2.close();
  check(`(B) initialize + tools/list on /mcp and /mcp-orch answered (${tools1.tools.length} + ${tools2.tools.length} tools)`, tools1.tools.length > 0 && tools2.tools.length > 0);
  check(`(B) the whole handshake spawned NO child process (spawned=${JSON.stringify(spawned)})`, spawned.length === 0);
  check(`(B) and took ${elapsed}ms, far under the engine's 30000ms connect timeout (and under 3s)`, elapsed < 3000);
  check("(B) both routers recorded a COMPLETED initialize for their own session", completed.includes("S:task") && completed.includes("M:orchestration"));
  // Positive control: the tracer sees a real spawn, so the zero above could have been non-zero.
  const before = spawned.length;
  cp.spawnSync(process.execPath, ["-e", "0"]);
  check("(B) positive control: the spawn tracer records a real child process", spawned.length === before + 1);
}

// (A) the abandoned handshake.
{
  completed.length = 0;
  stallMs = 900;
  const ENGINE_CONNECT_TIMEOUT_MS = 250; // scaled-down stand-in for the engine's 30000ms
  const abandoned = await new Promise((resolve) => {
    const req = http.request(`${BASE}/mcp/S`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tokenS}` } });
    req.setTimeout(ENGINE_CONNECT_TIMEOUT_MS, () => { req.destroy(); resolve(true); }); // the engine gives up
    req.on("response", () => resolve(false));
    req.on("error", () => {});
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "late", version: "0" } } }));
  });
  check("(A) the engine's connect timed out before any answer (the abandoned-handshake setup)", abandoned === true);
  await delayedDone; // the daemon DID eventually dispatch the request (what mcpRouterSeenAt would count as 'seen')
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  check("(A) the late dispatch of an ABANDONED initialize is NOT recorded as a completed handshake", !completed.includes("S:task"));
  stallMs = 0;
  const c = new Client({ name: "hs-ok", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/S`), mcpAuthRequestInit(tokenS)));
  await c.close();
  check("(A) control: a prompt initialize on the same route IS recorded", completed.includes("S:task"));
}
await app.close();

// ---------------------------------------- (C) PtyHost bookkeeping ----------------------------------------
{
  process.env.LOOM_READY_FALLBACK_MS = "20000";
  const fakePtys = [];
  const makeFakePty = () => {
    let exitCb = null;
    const fake = { pid: 4242, write: () => {}, onData: () => ({ dispose() {} }), onExit: (cb) => { exitCb = cb; return { dispose() {} }; }, kill: () => {}, resize: () => {}, exit: (code = 0) => { if (exitCb) exitCb({ exitCode: code }); } };
    fakePtys.push(fake);
    return fake;
  };
  class TestPtyHost extends PtyHost {
    sweepOrphanedDescendants() {}
    reapExitedDescendants() {}
    async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
    async captureRootCreationRow() { return null; }
    // The real createPty's ONE new line, applied to a real buildMcpServers map (the seam replaces createPty wholesale).
    createPty(opts) {
      this.noteMcpMounts(opts.sessionId, buildMcpServers({ sessionId: opts.sessionId, port: 1, role: opts.role, browserTesting: opts.browserTesting }));
      return makeFakePty();
    }
  }
  const host = new TestPtyHost({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
  const so = (id, role, extra = {}) => ({ sessionId: id, cwd: TMP, resumeId: `eng-${id}`, role, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, ...extra });

  host.spawn(so("W", "worker"));
  const c0 = host.getMcpConnectCheck("W");
  check(`(C) a worker's check names exactly the mounted routers (task + orchestration): ${JSON.stringify(c0?.mountedRouters)}`, c0?.judgeable === true && JSON.stringify(c0.mountedRouters) === JSON.stringify(["task", "orchestration"]));
  check("(C) the connect-check clock has NOT started at spawn (anchorAt null)", c0?.anchorAt === null && typeof c0.generation === "number");
  host.markReady("W"); // the readiness FALLBACK shape: ready with no SessionStart and no hook ever seen
  const cFallback = host.getMcpConnectCheck("W");
  check("(C) a fallback markReady with no SessionStart and no hook never starts the clock (never judged)", cFallback?.anchorAt === null);
  host.deliverHook("W", { hook_event_name: "SessionStart", session_id: "eng-W" });
  const c1 = host.getMcpConnectCheck("W");
  check("(C) the first real SessionStart starts the clock", typeof c1?.anchorAt === "number");
  const anchor = c1.anchorAt;
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000; // a minute later, on a controlled clock — no wall-clock wait
  try { host.stampMcpConnectAnchor("W"); host.deliverHook("W", { hook_event_name: "SessionStart", session_id: "eng-W" }); } finally { Date.now = realNow; } // a re-fired SessionStart
  check("(C) the clock is stamped once (a later SessionStart never moves it)", host.getMcpConnectCheck("W").anchorAt === anchor);
  check("(C) nothing completed yet", host.getMcpConnectCheck("W").initCompletedRouters.length === 0);
  host.recordMcpInitializeCompleted("W", "task");
  host.recordMcpInitializeCompleted("W", "task");
  check("(C) a completed initialize is recorded once per router", JSON.stringify(host.getMcpConnectCheck("W").initCompletedRouters) === JSON.stringify(["task"]));
  host.recordMcpInitializeCompleted("nobody", "task"); // unknown session: harmless
  host.spawn(so("W", "worker", { resumeId: "eng-W2" })); // a respawn (resume/recycle shape): a fresh judgement
  const c2 = host.getMcpConnectCheck("W");
  check("(C) a respawn resets the clock, the completed set and the generation", c2.anchorAt === null && c2.initCompletedRouters.length === 0 && c2.generation !== c0.generation);
  // A non-SessionStart FIRST hook (SessionStart missed) also proves the engine is past boot and starts the clock.
  host.spawn(so("H", "worker"));
  host.markReady("H");
  check("(C) a fresh spawn made ready by the fallback alone has no anchor", host.getMcpConnectCheck("H").anchorAt === null);
  host.deliverHook("H", { hook_event_name: "UserPromptSubmit", session_id: "eng-H" });
  check("(C) the first hook of any kind (SessionStart missed) starts the clock", typeof host.getMcpConnectCheck("H").anchorAt === "number");
  // B2 stamp layer, on a controlled clock: fallback markReady at t=20s, SessionStart at t=100s, judged at t=110s.
  // The clock must start at the SessionStart (t=100s), so at t=110s only 10s have passed — nowhere near the window.
  {
    const { MCP_CONNECT_FAILED_AFTER_MS } = await import("../dist/orchestration/idle-watcher.js");
    host.spawn(so("T", "worker"));
    const t0 = Date.now();
    const realNowT = Date.now;
    try {
      Date.now = () => t0 + 20_000; host.markReady("T");
      Date.now = () => t0 + 100_000; host.deliverHook("T", { hook_event_name: "SessionStart", session_id: "eng-T" });
    } finally { Date.now = realNowT; }
    const cT = host.getMcpConnectCheck("T");
    check(`(C) the clock starts at the SessionStart (t=100s), not at the t=20s fallback markReady (anchorAt - t0 = ${cT.anchorAt - t0})`, cT.anchorAt === t0 + 100_000);
    check("(C) at t=110s that is 10s since the anchor — far inside the judging window, so NOT judged", (t0 + 110_000) - cT.anchorAt < MCP_CONNECT_FAILED_AFTER_MS);
  }
  // B2 gate layer: even if some path stamped the anchor early, a session not yet past boot is never judgeable.
  host.spawn(so("G", "worker"));
  host.mcpConnectInfo.get("G").anchorAt = Date.now() - 10 * 60_000; // simulate a stray stamp
  check("(C) a session that is not past boot reports no anchor even if one was stamped", host.getMcpConnectCheck("G").anchorAt === null);
  // generations are strictly increasing, so two spawns in the same millisecond never share a durable marker key
  const realNowG = Date.now; Date.now = () => 1_700_000_000_000;
  let g1, g2;
  try { host.spawn(so("S1", "worker")); host.spawn(so("S2", "worker")); g1 = host.getMcpConnectCheck("S1").generation; g2 = host.getMcpConnectCheck("S2").generation; } finally { Date.now = realNowG; }
  check("(C) two spawns in the same millisecond get distinct generations", g1 !== g2);
  // Stale-exit guard: an OLD pty's exit after a same-id respawn must not delete the NEW spawn's record.
  host.spawn(so("X", "worker"));
  const oldFake = fakePtys[fakePtys.length - 1];
  host.spawn(so("X", "worker", { resumeId: "eng-X2" }));
  const genNew = host.getMcpConnectCheck("X")?.generation;
  oldFake.exit(0);
  const afterStale = host.getMcpConnectCheck("X");
  check("(C) a stale old-pty exit after a same-id respawn does not delete the new spawn's connect record", !!afterStale && afterStale.generation === genNew && afterStale.mountedRouters.length === 2);
  host.spawn(so("R", "run"));
  check(`(C) a role that mounts only loom-run is judged on that alone: ${JSON.stringify(host.getMcpConnectCheck("R")?.mountedRouters)}`, JSON.stringify(host.getMcpConnectCheck("R")?.mountedRouters) === JSON.stringify(["run"]));
  host.spawn(so("B", "worker", { browserTesting: true }));
  check("(C) a stdio server (playwright via browserTesting) is never among the judged routers", !host.getMcpConnectCheck("B").mountedRouters.includes("playwright") && host.getMcpConnectCheck("B").mountedRouters.length === 2);
  check("(C) an unknown/dead session has no check", host.getMcpConnectCheck("nope") === null);
}

if (failures > 0) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log("\nall mcp-connect-handshake checks passed");
process.exit(0);

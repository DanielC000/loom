import { requireHermeticEnv } from "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card c62544fa (amends 80c113f7) — a Loom MCP router counts as connected only on proof the CLIENT got the
// `initialize` answer: its `notifications/initialized` (or a tools/list / tools/call). A daemon whose event loop
// stood still answers an abandoned initialize afterwards, in full, so "answered" proved nothing. Real gateway, real
// MCP SDK client, real PtyHost state (fake pty, no engine). NOT covered: what a real claude or codex sends.
import fs from "node:fs";
import path from "node:path";
import cp from "node:child_process";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempManaged } from "./_tmp-fixture.mjs";
import { mcpAuthStub, mcpAuthRequestInit } from "./_mcp-auth.mjs";

const TMP = mkdtempManaged("loom-mcpproof-");
Object.assign(process.env, { LOOM_HOME: TMP, LOOM_PORT: String(45219 + (process.pid % 900)), HOME: TMP, USERPROFILE: TMP });
fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
requireHermeticEnv();
const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { TaskMcpRouter } = await import("../dist/mcp/server.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { PtyHost, buildMcpServers } = await import("../dist/pty/host.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Host extends PtyHost {
  sweepOrphanedDescendants() {}
  reapExitedDescendants() {}
  async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow() { return null; }
  createPty(o) {
    this.noteMcpMounts(o.sessionId, buildMcpServers({ sessionId: o.sessionId, port: 1, role: o.role }));
    let exitCb = null;
    return { pid: 4242, write() {}, onData: () => ({ dispose() {} }), onExit: (cb) => { exitCb = cb; return { dispose() {} }; }, kill() {}, resize() {}, exit: (code = 0) => exitCb?.({ exitCode: code }) };
  }
}
const host = new Host({ onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} });
const spawn = (id, role) => host.spawn({ sessionId: id, cwd: TMP, resumeId: `eng-${id}`, role, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
const connected = (id) => { const c = host.getMcpConnectCheck(id); return [...c.connectedRouters].sort(); };

const now = new Date().toISOString();
const db = new Db(path.join(TMP, "loom.db"));
db.insertProject({ id: "p", name: "P", repoPath: "/x", vaultPath: "/x", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "a", startupPrompt: "x", position: 0 });
const auth = mcpAuthStub();
const token = {};
for (const id of ["LATE", "SLOW", "RE", "IDLE", "USE", "CALL", "BATCH", "RUNM", "MAILM"]) {
  db.insertSession({ id, projectId: "p", agentId: "a", engineSessionId: null, title: null, cwd: "/x", processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  spawn(id, "manager");
  token[id] = auth.registerTestMcpSession(id);
}
let initializeDelayMs = 0;
let answered = () => {};
const realTask = new TaskMcpRouter(db, {});
const taskRouter = {
  resolveProject: (sid) => realTask.resolveProject(sid),
  dispose: () => {},
  async handle(req, res, sid, body, attributions) {
    if (body?.method === "initialize" && initializeDelayMs > 0) await sleep(initializeDelayMs);
    res.once("finish", () => answered(sid, body?.method));
    return realTask.handle(req, res, sid, body, attributions);
  },
};
const stub = {};
const ends = { handle: async (_req, res) => { res.statusCode = 200; res.end(); } };
const app = await buildServer({
  db,
  pty: { markMcpSeen: () => false, recordMcpRouterSeen: () => {}, recordMcpConnected: (sid, router) => host.recordMcpConnected(sid, router), ...auth },
  sessions: stub, mcp: taskRouter, orchMcp: new OrchestrationMcpRouter(db, {}),
  platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, operatorMcp: stub, runMcp: ends, mailMcp: ends,
  control: stub, usageStatus: stub, requestShutdown: () => {},
});
await app.listen({ port: 0, host: "127.0.0.1" });
const BASE = `http://127.0.0.1:${app.server.address().port}`;
const client = async (id, route) => {
  const c = new Client({ name: "engine", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/${route}/${id}`), mcpAuthRequestInit(token[id])));
  return c;
};

// (1) the late answer: the client sends initialize and gives up while this process's event loop is blocked.
{
  const flag = path.join(TMP, "gave-up");
  const childSrc = `const http=require("http"),fs=require("fs");const [url,token,flag]=process.argv.slice(1);
const req=http.request(url,{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream",authorization:"Bearer "+token}});
req.on("error",()=>{});req.end(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"late",version:"0"}}}),()=>setTimeout(()=>{req.destroy();fs.writeFileSync(flag,"x");process.exit(0)},200));`;
  const handled = new Promise((r) => { answered = (sid, method) => { if (sid === "LATE" && method === "initialize") r(); }; });
  cp.spawn(process.execPath, ["-e", childSrc, `${BASE}/mcp/LATE`, token.LATE, flag], { stdio: "ignore" });
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(flag) && Date.now() < deadline) Atomics.wait(cell, 0, 0, 20); // the stall
  check("(1) setup: the client gave up while the loop was blocked", fs.existsSync(flag));
  await handled; // the daemon answered it afterwards, in full
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  answered = () => {};
  check(`(1) an answer the client never got does not count as connected (${JSON.stringify(connected("LATE"))})`, connected("LATE").length === 0);
}

// (2) slow but healthy: the answer is slow, the client is still waiting.
{
  initializeDelayMs = 400;
  const c = await client("SLOW", "mcp");
  initializeDelayMs = 0;
  check("(2) a slow but healthy client is connected", connected("SLOW").includes("task"));
  await c.close();
}

// (3) mounted but unused: the handshake alone, no tool call.
{
  const c1 = await client("IDLE", "mcp");
  const c2 = await client("IDLE", "mcp-orch");
  check(`(3) both mounted routers are connected on the handshake alone (${JSON.stringify(connected("IDLE"))})`, JSON.stringify(connected("IDLE")) === JSON.stringify(["orchestration", "task"]));
  await c1.close(); await c2.close();
}

// (4) reconnect after a daemon restart: the resume is a new spawn, judged on its own handshake.
{
  const c = await client("RE", "mcp");
  await c.close();
  spawn("RE", "manager");
  check("(4) a resume starts from nothing", connected("RE").length === 0);
  const again = await client("RE", "mcp");
  check("(4) and its own handshake connects it", connected("RE").includes("task"));
  await again.close();
}

// (5) a client that sends no `notifications/initialized` but goes on to use the server is connected.
{
  const post = (body) => new Promise((resolve, reject) => {
    const req = http.request(`${BASE}/mcp/USE`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token.USE}` } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
  await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "quiet", version: "0" } } });
  check("(5) an answered initialize alone is not proof", connected("USE").length === 0);
  await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  check("(5) its tools/list is", connected("USE").includes("task"));
}

// (6) the other shapes that count: a tools/call, a batch body, and the run and mail routes.
{
  const post = (route, id, body) => new Promise((resolve, reject) => {
    const req = http.request(`${BASE}/${route}/${id}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token[id]}` } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
  await post("mcp-orch", "CALL", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "no_such_tool", arguments: {} } });
  check("(6) a tools/call is proof", connected("CALL").includes("orchestration"));
  await post("mcp", "BATCH", [{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 2, method: "ping" }]);
  check("(6) so is one inside a batch body", connected("BATCH").includes("task"));
  await post("mcp-run", "RUNM", { jsonrpc: "2.0", method: "notifications/initialized" });
  check("(6) the run route is recorded", connected("RUNM").includes("run"));
  await post("mcp-mail", "MAILM", { jsonrpc: "2.0", method: "notifications/initialized" });
  check("(6) the mail route is recorded", connected("MAILM").includes("mail"));
}

await app.close();
if (failures > 0) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log("\nall mcp-connect-proof checks passed");
process.exit(0);

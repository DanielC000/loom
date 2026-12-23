import { requireHermeticEnv } from "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 80c113f7 — the deferred first-seen hook on /mcp-orch, against the REAL gateway (real ephemeral TCP port,
// real HTTP requests): `onOrchestrationMcpFirstSeen` must run (a) exactly once per request even though both
// `finish` and `close` fire, (b) promptly after the response is done (NOT only via the 2s backstop), and
// (c) when the request ends without a finish (the client aborts). Dropping the finish/close listeners leaves only
// the 2s backstop, which the 1s deadline below rejects.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { mkdtempManaged } from "./_tmp-fixture.mjs";
import { mcpAuthStub } from "./_mcp-auth.mjs";

const TMP = mkdtempManaged("loom-firstseen-");
process.env.LOOM_HOME = TMP;
process.env.LOOM_PORT = String(45219 + (process.pid % 900));
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, deadlineMs) {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) { if (pred()) return true; await new Promise((r) => setTimeout(r, 10)); }
  return pred();
}

const now = new Date().toISOString();
const db = new Db(path.join(TMP, "loom.db"));
db.insertProject({ id: "p", name: "P", repoPath: "/x", vaultPath: "/x", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "a", startupPrompt: "x", position: 0 });
db.insertSession({ id: "M", projectId: "p", agentId: "a", engineSessionId: null, title: null, cwd: "/x", processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
const ptyAuth = mcpAuthStub();
const token = ptyAuth.registerTestMcpSession("M");

let firstSeen = 0;
let hang = false; // the orchestration handler never answers (a request that ends only by the client aborting)
let handlerEntered = 0;
let serverClosed = 0; // observed AFTER the gateway's own listeners (registered earlier), so it anchors "close already ran"
const stub = {};
const orchMcp = {
  resolveProject: () => null,
  dispose: () => {},
  async handle(req, res) {
    handlerEntered++;
    res.once("close", () => { serverClosed++; });
    if (hang) return; // never responds
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  },
};
const app = await buildServer({
  db,
  pty: { markMcpSeen: () => true, recordMcpRouterSeen: () => {}, recordMcpInitializeCompleted: () => {}, ...ptyAuth },
  sessions: { onOrchestrationMcpFirstSeen: () => { firstSeen++; } },
  mcp: stub, orchMcp,
  platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, operatorMcp: stub, runMcp: stub,
  control: stub, usageStatus: stub, requestShutdown: () => {},
});
await app.listen({ port: 0, host: "127.0.0.1" });
const { port } = app.server.address();
const URL_ORCH = `http://127.0.0.1:${port}/mcp-orch/M`;
const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` };

// (1) a completed request: finish THEN close (the keep-alive socket is destroyed afterwards) -> exactly once, promptly.
{
  const agent = new http.Agent({ keepAlive: false });
  const done = new Promise((resolve, reject) => {
    const req = http.request(URL_ORCH, { method: "POST", headers, agent }, (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", reject);
    req.end(body);
  });
  await done;
  const prompt = await until(() => firstSeen >= 1, 1_000);
  check("(1) the hook ran promptly after the response (well under the 2s backstop)", prompt);
  const closed = await until(() => serverClosed >= 1, 3_000); // the server-side close that follows the finish
  await tick(); await tick();
  check("(1) both finish and close have fired for the request, and the hook still ran exactly ONCE (once-guard)", closed && firstSeen === 1);
  agent.destroy();
}

// (2) a request that never finishes: the client aborts -> close alone triggers the hook, once, before the backstop.
{
  firstSeen = 0; serverClosed = 0; handlerEntered = 0; hang = true;
  const req = http.request(URL_ORCH, { method: "POST", headers });
  req.on("error", () => {});
  req.end(body);
  check("(2) the request reached the (hanging) handler", await until(() => handlerEntered >= 1, 3_000));
  req.destroy(); // the client gives up
  const closedSeen = await until(() => serverClosed >= 1, 3_000);
  const prompt = await until(() => firstSeen >= 1, 1_000);
  await tick(); await tick();
  check("(2) the server saw the request end without a finish", closedSeen);
  check("(2) the hook ran via close, promptly (not only via the 2s backstop), exactly once", prompt && firstSeen === 1);
}

await app.close();
if (failures > 0) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log("\nall mcp-first-seen-deferred checks passed");
process.exit(0);

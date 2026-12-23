// Card dfc50ed2: a per-request MCP router skips building its tool surface for a request that cannot read
// it (a single JSON object whose method is `initialize`, `ping` or `notifications/*`). HERMETIC: temp
// LOOM_HOME + temp DB, imports dist/*, drives each router's REAL handle() over an ephemeral loopback http
// server — no daemon, no claude, no pty. Covers, for every first-party router (tasks with and without
// session connections, orchestration manager/worker/assistant, platform, setup, audit, user-audit, run,
// mail):
//   (E) initialize through the FAST path answers byte-identically (protocolVersion, capabilities,
//       serverInfo, instructions) to the FULL build, compared two ways: the full path forced by a
//       one-element batch body through the same handle(), and a direct buildServer() driven by an
//       in-memory MCP client. The fast path calls buildServer 0 times; the full path exactly once.
//   (F) ping and notifications/initialized take the fast path (0 builds) and answer correctly.
//   (S) tools/list is unchanged: it builds, and returns exactly the tool names a direct buildServer registers.
//   (W) the whitelist is fail-safe: a batch, an unknown method, a missing method, a near-miss method
//       spelling and a non-object body all take the full build (1 build each).
//   (A) the session/role resolution before the build still runs: an unknown session (or one with the wrong
//       role) gets 404 on initialize, with 0 builds.
import http from "node:http";
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("lhfp-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { isSurfaceFreeBody } = await import("../dist/mcp/handshake-fast-path.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { TaskMcpRouter } = await import("../dist/mcp/server.js");
const { PlatformMcpRouter } = await import("../dist/mcp/platform.js");
const { SetupMcpRouter } = await import("../dist/mcp/setup.js");
const { AuditMcpRouter } = await import("../dist/mcp/audit.js");
const { WorkspaceAuditMcpRouter } = await import("../dist/mcp/user-audit.js");
const { RunMcpRouter } = await import("../dist/mcp/run.js");
const { MailMcpRouter } = await import("../dist/mcp/mail.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const J = (x) => JSON.stringify(x);

const db = new Db(`${process.env.LOOM_HOME}/t.db`);
const now = new Date().toISOString();
db.insertProject({ id: "pA", name: "A", repoPath: "/x", vaultPath: "/x", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "aA", projectId: "pA", name: "a", startupPrompt: "x", position: 0 });
const mk = (id, role, extra = {}) => db.insertSession({
  id, projectId: "pA", agentId: "aA", engineSessionId: null, title: null, cwd: "/x", processState: "live",
  resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role, ...extra,
});
mk("s-mgr", "manager"); mk("s-wkr", "worker"); mk("s-ast", "assistant"); mk("s-plat", "platform");
mk("s-setup", "setup"); mk("s-aud", "auditor"); mk("s-uaud", "workspace-auditor"); mk("s-run", "run");
mk("s-task", "plain"); mk("s-conn", "plain", { connections: ["c1"] }); mk("s-mail", "plain");

// ---- (W0) the predicate itself, a pure table ----
for (const [label, body, want] of [
  ["initialize", { jsonrpc: "2.0", id: 1, method: "initialize" }, true],
  ["ping", { jsonrpc: "2.0", id: 1, method: "ping" }, true],
  ["notifications/initialized", { jsonrpc: "2.0", method: "notifications/initialized" }, true],
  ["notifications/cancelled", { jsonrpc: "2.0", method: "notifications/cancelled" }, true],
  ["tools/list", { jsonrpc: "2.0", id: 1, method: "tools/list" }, false],
  ["tools/call", { jsonrpc: "2.0", id: 1, method: "tools/call" }, false],
  ["batch [initialize]", [{ jsonrpc: "2.0", id: 1, method: "initialize" }], false],
  ["empty batch", [], false],
  ["no method", { jsonrpc: "2.0", id: 1 }, false],
  ["non-string method", { method: 7 }, false],
  ["Initialize (case)", { method: "Initialize" }, false],
  ["initialize (trailing space)", { method: "initialize " }, false],
  ["ping2", { method: "ping2" }, false],
  ["notificationsX", { method: "notificationsX" }, false],
  ["notifications (no slash)", { method: "notifications" }, false],
  ["string body", "initialize", false],
  ["null body", null, false],
  ["undefined body", undefined, false],
]) check(`(W0) isSurfaceFreeBody(${label}) === ${want}`, isSurfaceFreeBody(body) === want);

// ---- harness: one ephemeral loopback http server per router, real handle() ----
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
async function serve(router) {
  const calls = { builds: 0 };
  const orig = router.buildServer.bind(router);
  router.buildServer = (...a) => { calls.builds++; return orig(...a); };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body; try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
      const sid = decodeURIComponent((req.url ?? "/").slice(1));
      void router.handle(req, res, sid, body);
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const post = async (sid, body) => {
    calls.builds = 0;
    const r = await fetch(`http://127.0.0.1:${port}/${encodeURIComponent(sid)}`, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body),
    });
    const text = await r.text();
    let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: r.status, json, builds: calls.builds };
  };
  return { post, close: () => new Promise((r) => srv.close(r)), calls };
}
const handshakeOf = (j) => { const r = Array.isArray(j) ? j[0]?.result : j?.result; return r ? J({ protocolVersion: r.protocolVersion, capabilities: r.capabilities, serverInfo: r.serverInfo, instructions: r.instructions ?? null }) : null; };
async function directInit(server) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "t", version: "0" });
  await server.connect(st); await c.connect(ct);
  const out = J({ capabilities: c.getServerCapabilities(), serverInfo: c.getServerVersion(), instructions: c.getInstructions() ?? null });
  await c.close(); await server.close();
  return out;
}

const mailOk = () => ({ folders: [{ account: "a", path: "p" }] });
const cases = [
  ["orchestration/manager", () => new OrchestrationMcpRouter(db, {}), "s-mgr", (r) => r.buildServer("s-mgr", "manager"), "wrongRole:s-task"],
  ["orchestration/worker", () => new OrchestrationMcpRouter(db, {}), "s-wkr", (r) => r.buildServer("s-wkr", "worker"), "wrongRole:s-task"],
  ["orchestration/assistant", () => new OrchestrationMcpRouter(db, {}), "s-ast", (r) => r.buildServer("s-ast", "assistant"), "wrongRole:s-task"],
  ["tasks/no-connections", () => new TaskMcpRouter(db, {}), "s-task", (r) => r.buildServer("pA", "s-task"), "wrongRole:s-run"],
  ["tasks/with-connections", () => new TaskMcpRouter(db, {}), "s-conn", (r) => r.buildServer("pA", "s-conn"), "wrongRole:s-run"],
  ["platform", () => new PlatformMcpRouter(db, {}), "s-plat", (r) => r.buildServer("s-plat"), "wrongRole:s-task"],
  ["setup", () => new SetupMcpRouter(db, {}), "s-setup", (r) => r.buildServer("s-setup"), "wrongRole:s-task"],
  ["audit", () => new AuditMcpRouter(db, {}), "s-aud", (r) => r.buildServer("s-aud"), "wrongRole:s-task"],
  ["user-audit", () => new WorkspaceAuditMcpRouter(db, {}), "s-uaud", (r) => r.buildServer("s-uaud"), "wrongRole:s-task"],
  ["run", () => new RunMcpRouter(db, {}), "s-run", (r) => r.buildServer("s-run"), "wrongRole:s-task"],
  ["mail", () => new MailMcpRouter({}, (sid) => (sid === "s-mail" ? mailOk() : null)), "s-mail", (r) => r.buildServer("s-mail"), "wrongRole:s-task"],
];

for (const [name, mkRouter, sid, direct, wrong] of cases) {
  const router = mkRouter();
  const h = await serve(router);
  try {
    // (E) equivalence
    const fast = await h.post(sid, INIT);
    const full = await h.post(sid, [INIT]); // one-element batch: forces the FULL build through the same handle()
    check(`(E) ${name}: initialize answers 200 on both paths`, fast.status === 200 && full.status === 200);
    check(`(E) ${name}: fast path built 0 surfaces, full path built exactly 1`, fast.builds === 0 && full.builds === 1);
    const fh = handshakeOf(fast.json), uh = handshakeOf(full.json);
    check(`(E) ${name}: fast initialize === full initialize (protocolVersion/capabilities/serverInfo/instructions)`, fh !== null && fh === uh);
    check(`(E) ${name}: capabilities advertise tools.listChanged (guards against comparing two empties)`, J(JSON.parse(fh ?? "{}").capabilities) === J({ tools: { listChanged: true } }));
    const d = JSON.parse(await directInit(direct(router)));
    const f = JSON.parse(fh ?? "{}");
    check(`(E) ${name}: fast initialize matches a directly built server driven by an in-memory client`, J(d.capabilities) === J(f.capabilities) && d.serverInfo?.name === f.serverInfo?.name && d.serverInfo?.version === f.serverInfo?.version && (d.instructions ?? null) === f.instructions);

    // (F) ping + notification
    const ping = await h.post(sid, { jsonrpc: "2.0", id: 2, method: "ping" });
    check(`(F) ${name}: ping 200, {} result, 0 builds`, ping.status === 200 && J(ping.json?.result) === "{}" && ping.builds === 0);
    const note = await h.post(sid, { jsonrpc: "2.0", method: "notifications/initialized" });
    check(`(F) ${name}: notifications/initialized 202, 0 builds`, note.status === 202 && note.builds === 0);

    // (S) tools/list unchanged, after an initialize
    await h.post(sid, INIT);
    const tl = await h.post(sid, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    const got = (tl.json?.result?.tools ?? []).map((t) => t.name).sort();
    const want = Object.keys(direct(router)._registeredTools).sort();
    check(`(S) ${name}: tools/list builds the surface (1 build) and lists exactly the registered tools (${want.length})`, tl.builds === 1 && want.length > 0 && J(got) === J(want));

    // (W) fail-safe whitelist: everything else takes the full build
    for (const [label, body] of [
      ["unknown method", { jsonrpc: "2.0", id: 4, method: "foo/bar" }],
      ["missing method", { jsonrpc: "2.0", id: 5 }],
      ["near-miss method", { jsonrpc: "2.0", id: 6, method: "pingx" }],
      ["batch of ping", [{ jsonrpc: "2.0", id: 7, method: "ping" }]],
      ["non-object body", "initialize"],
    ]) {
      const r = await h.post(sid, body);
      check(`(W) ${name}: ${label} takes the full build (1 build)`, r.builds === 1);
    }

    // (A) session/role resolution still runs before the build decision
    const unknown = await h.post("no-such-session", INIT);
    check(`(A) ${name}: unknown session initialize -> 404, 0 builds`, unknown.status === 404 && unknown.builds === 0);
    const wrongSid = wrong.split(":")[1];
    const wr = await h.post(wrongSid, INIT);
    if (name === "tasks/no-connections" || name === "tasks/with-connections") {
      check(`(A) ${name}: run-role session initialize -> 404 (loom-tasks is not mounted for run), 0 builds`, wr.status === 404 && wr.builds === 0);
    } else if (name === "mail") {
      check(`(A) ${name}: session with no mail grant initialize -> 404, 0 builds`, wr.status === 404 && wr.builds === 0);
    } else {
      check(`(A) ${name}: wrong-role session initialize -> 404, 0 builds`, wr.status === 404 && wr.builds === 0);
    }
  } finally {
    await h.close();
  }
}

db.close();
await finishAndExit(failures === 0 ? 0 : 1);

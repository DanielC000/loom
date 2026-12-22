import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 4377cb62 — the /internal/test/* routes and the test /mcp credential seam mount ONLY on the explicit
// `LOOM_TEST=1` opt-in, never on an ambient `NODE_ENV=test` alone. HERMETIC + CLAUDE-FREE (Db + a REAL
// PtyHost, no spawn; buildServer via app.inject).
//   (a) NODE_ENV=test, LOOM_TEST unset -> every test-only route is 404 (never registered) and the pty seam
//       refuses (registerTestMcpSession -> null);
//   (b) LOOM_TEST=1 -> the same routes are present (loopback caller never 404s) and the seam mints a token.
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { hermeticPort } from "./_hermetic-port.mjs";

const TMP = mkdtempManaged("loom-test-routes-");
process.env.LOOM_HOME = TMP;
process.env.LOOM_PORT = String(hermeticPort());
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { PtyHost } = await import("../dist/pty/host.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const stub = {};
const db = new Db(path.join(TMP, "loom.db"));
const pty = new PtyHost({
  onEngineSessionId: () => {}, onBusy: () => {}, onContextStats: () => {},
  onRateLimited: () => {}, onExit: () => {},
});
const baseDeps = {
  db, pty, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub,
  userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub,
  requestShutdown: () => {},
};

const ROUTES = [
  ["POST", "/internal/test/seed"],
  ["POST", "/internal/test/sweep-dead-sessions"],
  ["GET", "/internal/test/projects/nope/raw-config"],
  ["POST", "/internal/test/mcp-session/nope"],
];

async function statusesFor(app) {
  const out = {};
  for (const [method, url] of ROUTES) {
    const res = await app.inject({ method, url, remoteAddress: "127.0.0.1", payload: method === "POST" ? {} : undefined });
    out[`${method} ${url}`] = res.statusCode;
    out[`body ${method} ${url}`] = res.body;
  }
  return out;
}

const savedLoomTest = process.env.LOOM_TEST;
const savedNodeEnv = process.env.NODE_ENV;
try {
  // (a) ambient NODE_ENV=test ONLY.
  delete process.env.LOOM_TEST;
  process.env.NODE_ENV = "test";
  const nodeEnvApp = await buildServer(baseDeps);
  try {
    const st = await statusesFor(nodeEnvApp);
    for (const [route, code] of Object.entries(st).filter(([k]) => !k.startsWith("body "))) check(`(a) NODE_ENV=test only: ${route} -> 404 (not mounted)`, code === 404);
    check("(a) NODE_ENV=test only: raw-config 404 is route-absent (no handler 'project not found' body)",
      !String(st["body GET /internal/test/projects/nope/raw-config"]).includes("project not found"));
  } finally { await nodeEnvApp.close(); }
  check("(a) NODE_ENV=test only: registerTestMcpSession refuses (null)", pty.registerTestMcpSession("s-a") === null);

  // (b) explicit LOOM_TEST=1.
  process.env.LOOM_TEST = "1";
  const loomTestApp = await buildServer(baseDeps);
  try {
    const st = await statusesFor(loomTestApp);
    // raw-config/mcp-session legitimately 404 on a missing project/session (a JSON error body, unlike the
    // route-absent 404), so only the seed + sweep are asserted by status here; the pty seam is asserted below.
    check("(b) LOOM_TEST=1: POST /internal/test/seed mounted (not 404)", st["POST /internal/test/seed"] !== 404);
    check("(b) LOOM_TEST=1: POST /internal/test/sweep-dead-sessions -> 200", st["POST /internal/test/sweep-dead-sessions"] === 200);
    check("(b) LOOM_TEST=1: raw-config is mounted (handler's own 'project not found', not a route-absent 404)",
      st["GET /internal/test/projects/nope/raw-config"] === 404 && String(st["body GET /internal/test/projects/nope/raw-config"]).includes("project not found"));
    check("(b) LOOM_TEST=1: mcp-session is mounted (handler's own refusal body, not a route-absent 404)",
      String(st["body POST /internal/test/mcp-session/nope"]).includes("could not register a test mcp session") || st["POST /internal/test/mcp-session/nope"] === 200);
  } finally { await loomTestApp.close(); }
  const tok = pty.registerTestMcpSession("s-b");
  check("(b) LOOM_TEST=1: registerTestMcpSession mints a token", typeof tok === "string" && tok.length > 0);
  check("(b) LOOM_TEST=1: the minted token verifies", pty.verifyMcpToken("s-b", tok) === true);
  // Back to NODE_ENV-only: the previously minted token must no longer verify / be reachable.
  delete process.env.LOOM_TEST;
  check("(a) NODE_ENV=test only: a test-minted token does not verify", pty.verifyMcpToken("s-b", tok) === false);
  check("(a) NODE_ENV=test only: isMcpReachable false for the test session", pty.isMcpReachable("s-b") === false);
} finally {
  if (savedLoomTest === undefined) delete process.env.LOOM_TEST; else process.env.LOOM_TEST = savedLoomTest;
  if (savedNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedNodeEnv;
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
try { db.close(); } catch { /* best effort so the temp dir can be removed */ }
await finishAndExit(failures === 0 ? 0 : 1);

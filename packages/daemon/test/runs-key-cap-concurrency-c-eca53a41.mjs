import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Per-key run concurrency cap under CONCURRENT POST /api/runs. HERMETIC + CLAUDE-FREE + NETWORK-FREE, same
// shape as agent-runs-caps.mjs (real buildServer via app.inject, sessions stubbed).
//
// The route counts in-flight runs (db.countInFlightRunsForKey), then `await`s sessions.startRun, and the run
// row is only inserted INSIDE startRun after its own `await createRunSnapshot(...)` (sessions/service.ts).
// The stub below reproduces that window faithfully: it awaits before inserting its `starting` row. With a cap
// of 1 and N requests fired at once, exactly ONE must be admitted and the rest get the existing 429
// { error: "concurrency cap reached" } with startRun NOT called for them.
// Run: 1) build, 2) node test/runs-key-cap-concurrency-c-eca53a41.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupPathSync } from "./_tmp-fixture.mjs";
import { hermeticPort } from "./_hermetic-port.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-rcap-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_PORT = String(hermeticPort());
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");

const now = new Date().toISOString();
const N = 6;

try {
  const db = new Db(path.join(tmpHome, "rcap.db"));
  db.insertProject({ id: "pMain", name: "Main", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "aEndpoint", projectId: "pMain", name: "Analyst", startupPrompt: "doctrine", position: 0, profileId: null, endpoint: true, ioSchema: null });
  const CAP1 = db.createApiKey({ projectId: "pMain", name: "k", endpointAgentIds: ["aEndpoint"], caps: { maxConcurrentRuns: 1, dailyTokenCap: null, dailySpendCap: null } });

  const startCalls = [];
  let seq = 0;
  let throwNext = false; // the failed-snapshot shape: startRun rejects without inserting an in-flight row
  const fakeSessions = {
    startRun: async (opts) => {
      startCalls.push(opts);
      const id = `run-${++seq}`;
      // The real startRun awaits createRunSnapshot (async fs/git work) BEFORE insertRun.
      await new Promise((r) => setTimeout(r, 25));
      if (throwNext) { throwNext = false; throw new Error("could not create run snapshot: boom"); }
      db.insertRun({
        id, projectId: "pMain", agentId: opts.agentId, sessionId: `sess-${seq}`, keyId: opts.keyId ?? null,
        status: "starting", input: opts.input, schema: null, result: null, usage: null,
        transcriptRef: null, error: null, webhookUrl: null, idempotencyKey: opts.idempotencyKey ?? null,
        createdAt: new Date().toISOString(), startedAt: now, endedAt: null,
      });
      return { run: db.getRun(id), session: { id: `sess-${seq}` } };
    },
    cancelRun: () => ({ status: "cancelled" }),
  };
  const stub = {};
  const app = await buildServer({ db, pty: stub, sessions: fakeSessions, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
  const post = () => app.inject({ method: "POST", url: "/api/runs", headers: { authorization: `Bearer ${CAP1.plaintext}` }, payload: { agent: "aEndpoint", input: {} } });

  const results = await Promise.all(Array.from({ length: N }, post));
  const admitted = results.filter((r) => r.statusCode === 202);
  const rejected = results.filter((r) => r.statusCode === 429);
  console.log(`statuses: ${results.map((r) => r.statusCode).join(",")}; startRun calls: ${startCalls.length}; in-flight rows: ${db.countInFlightRunsForKey(CAP1.key.id)}`);
  check(`cap=1, ${N} concurrent requests: exactly ONE admitted (202)`, admitted.length === 1);
  check(`the other ${N - 1} get the existing 429 { concurrency cap reached }`, rejected.length === N - 1 && rejected.every((r) => r.json().error === "concurrency cap reached"));
  check("startRun was called exactly once", startCalls.length === 1);
  check("exactly one run row in flight for the key", db.countInFlightRunsForKey(CAP1.key.id) === 1);

  // --- release-on-throw: a failed start must free its reservation (next request admitted, not 429).
  const mkCap1 = () => db.createApiKey({ projectId: "pMain", name: "k", endpointAgentIds: ["aEndpoint"], caps: { maxConcurrentRuns: 1, dailyTokenCap: null, dailySpendCap: null } });
  const postAs = (k, payload = {}) => app.inject({ method: "POST", url: "/api/runs", headers: { authorization: `Bearer ${k.plaintext}` }, payload: { agent: "aEndpoint", input: {}, ...payload } });
  const T = mkCap1();
  throwNext = true;
  const thrown = await postAs(T);
  check("throwing startRun → 500 (not a cap reject)", thrown.statusCode === 500);
  const afterThrow = await postAs(T);
  check("release-on-throw: the next request on the same key is admitted (202, not 429)", afterThrow.statusCode === 202);

  // --- idempotency: two concurrent requests, SAME key, cap=1 → exactly one run row; no leaked reservation.
  const I = mkCap1();
  const idem = await Promise.all([postAs(I, { idempotencyKey: "same" }), postAs(I, { idempotencyKey: "same" })]);
  const idemRows = db.listRuns("pMain").filter((r) => r.keyId === I.key.id);
  console.log(`idempotent concurrent statuses: ${idem.map((r) => r.statusCode).join(",")}; rows: ${idemRows.length}`);
  check("same-idempotency-key concurrent pair: exactly one run row", idemRows.length === 1);
  check("the pair is one 202 + one 202-replay or 429 (never a second start)", idem.every((r) => r.statusCode === 202 || r.statusCode === 429) && idem.some((r) => r.statusCode === 202));
  const replay = await postAs(I, { idempotencyKey: "same" });
  check("an idempotent REPLAY returns the existing run and takes no slot", replay.statusCode === 202 && replay.json().runId === idemRows[0].id);
  db.failRun(idemRows[0].id, "freed", "cancelled");
  const afterIdem = await postAs(I, { idempotencyKey: "other" });
  check("reservation map ended empty: a fresh request is admitted once the run is freed", afterIdem.statusCode === 202);

  await app.close();
  db.close();
} finally {
  cleanupPathSync(tmpHome);
}

console.log(failures === 0 ? "\n✅ ALL PASS — per-key concurrency cap holds under concurrent starts." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

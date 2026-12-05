import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 3a21b728 — POST /api/sessions/:id/recycle: the human-only recycle of a CONTEXT-EXHAUSTED manager or
// Platform Lead. Hermetic like companion-recycle-rest.mjs: temp LOOM_HOME + a REAL Db + the REAL buildServer
// (app.inject), with `sessions` stubbed by recording fakes of recycleManager / recyclePlatformLead (no spawn,
// no claude, no daemon). Proves:
//   1. a live exhausted manager / platform session reaches the right recycle method with the FIXED handoff.
//   2. refusals (409, recycle method never called): not exhausted, a worker, a companion, a plain session,
//      a non-live session, an already-superseded session; 404 for an unknown id.
//   3. a manager recycle that halted (recycle_ownership_transfer_failed on the successor) comes back
//      halted:true with failedSteps; a clean one halted:false.
//   4. a thrown refusal from the recycle method is a 409 carrying its message.
// Run: 1) build (turbo builds shared first), 2) node test/human-recycle-exhausted-rest.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-hrx-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

import { requireHermeticEnv } from "./_guard.mjs";
import { cleanupPathSync } from "./_tmp-fixture.mjs";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { buildServer, humanRecycleHandoff } = await import("../dist/gateway/server.js");

const db = new Db(path.join(tmpHome, "loom.db"));
const now = new Date().toISOString();
const projId = randomUUID();
db.insertProject({ id: projId, name: "Human recycle", repoPath: projId, vaultPath: projId, config: {}, createdAt: now, archivedAt: null });
const agentId = randomUUID();
db.insertAgent({ id: agentId, projectId: projId, name: "A", startupPrompt: "", position: 0, profileId: null, endpoint: false, ioSchema: null });

function seed(role, { exhausted = true, processState = "live", recycledFrom = null } = {}) {
  const id = randomUUID();
  db.insertSession({
    id, projectId: projId, agentId, engineSessionId: `eng-${id.slice(0, 6)}`, title: null, cwd: projId,
    processState, resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role, recycledFrom,
  });
  if (exhausted) db.setContextExhausted(id, now, "Context exhausted (test).");
  return id;
}

const calls = [];
let managerOutcome = () => ({});
const stub = {};
const sessions = {
  recycleManager: async (id, prompt) => {
    calls.push({ fn: "recycleManager", id, prompt });
    const o = managerOutcome();
    if (o.error) throw new Error(o.error);
    return o.fresh ?? { id: randomUUID(), gen: 1 };
  },
  recyclePlatformLead: async (id, prompt) => { calls.push({ fn: "recyclePlatformLead", id, prompt }); return { id: randomUUID(), gen: 1 }; },
};
const app = await buildServer({ db, pty: stub, sessions, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
const post = (id) => app.inject({ method: "POST", url: `/api/sessions/${id}/recycle` });

try {
  // ---- 1. success dispatch with the fixed handoff ----
  {
    const mgr = seed("manager");
    const res = await post(mgr);
    const body = JSON.parse(res.payload);
    check("(1) exhausted manager: 200", res.statusCode === 200);
    check("(1) exhausted manager: recycleManager called once with the fixed manager handoff",
      calls.length === 1 && calls[0].fn === "recycleManager" && calls[0].id === mgr && calls[0].prompt === humanRecycleHandoff("manager"));
    check("(1) clean recycle: halted:false, no failedSteps, successor returned", body.halted === false && body.failedSteps.length === 0 && !!body.session?.id);
    const hand = calls[0].prompt;
    check("(1) the handoff states no session state and points at the resume doc + board",
      /NO handoff/.test(hand) && /resume doc/.test(hand) && /worker_list/.test(hand) && /newest entry predates this recycle, record that it may be stale/.test(hand));

    calls.length = 0;
    const lead = seed("platform");
    const r2 = await post(lead);
    check("(1) exhausted platform lead: 200 via recyclePlatformLead with the platform handoff",
      r2.statusCode === 200 && calls.length === 1 && calls[0].fn === "recyclePlatformLead" && calls[0].prompt === humanRecycleHandoff("platform"));
    check("(1) the two handoffs differ (no worker_list on the Lead's)", humanRecycleHandoff("manager") !== humanRecycleHandoff("platform") && !/worker_list/.test(humanRecycleHandoff("platform")));
  }

  // ---- 2. refusals: 409 and the recycle method is never called ----
  {
    calls.length = 0;
    const cases = {
      "not exhausted (manager)": seed("manager", { exhausted: false }),
      "worker (exhausted)": seed("worker"),
      "companion (exhausted)": seed("assistant"),
      "plain session (exhausted)": seed(null),
      "not live (exited manager)": seed("manager", { processState: "exited" }),
    };
    const superseded = seed("manager");
    seed("manager", { exhausted: false, recycledFrom: superseded }); // a successor row now exists for `superseded`
    cases["already superseded"] = superseded;
    for (const [label, id] of Object.entries(cases)) {
      const res = await post(id);
      check(`(2) ${label}: 409 with an error`, res.statusCode === 409 && typeof JSON.parse(res.payload).error === "string");
    }
    check("(2) the recycle methods were never called for any refused session", calls.length === 0);
    const nf = await post(randomUUID());
    check("(2) unknown session: 404", nf.statusCode === 404);
    const worker = JSON.parse((await post(cases["worker (exhausted)"])).payload).error;
    check("(2) the worker refusal names its manager as the recycler", /manager/.test(worker));
  }

  // ---- 3. halted manager recycle surfaces failedSteps ----
  {
    calls.length = 0;
    const mgr = seed("manager");
    const succId = randomUUID();
    db.insertSession({
      id: succId, projectId: projId, agentId, engineSessionId: "eng-succ", title: null, cwd: projId,
      processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager",
    });
    db.appendEvent({
      id: randomUUID(), ts: now, managerSessionId: succId, kind: "recycle_ownership_transfer_failed",
      detail: { failedSteps: ["workers", "pendingQueueCarry"] },
    });
    managerOutcome = () => ({ fresh: { id: succId, gen: 1 } });
    const res = await post(mgr);
    const body = JSON.parse(res.payload);
    check("(3) halted recycle: 200 with halted:true and the named failedSteps",
      res.statusCode === 200 && body.halted === true && body.failedSteps.join(",") === "workers,pendingQueueCarry");
  }

  // ---- 4. a refusal thrown by the recycle method is a 409 carrying its message ----
  {
    managerOutcome = () => ({ error: "cannot recycle: barred project" });
    const mgr = seed("manager");
    const res = await post(mgr);
    check("(4) thrown refusal: 409 with the message verbatim", res.statusCode === 409 && JSON.parse(res.payload).error === "cannot recycle: barred project");
  }
} finally {
  try { await app.close(); } catch { /* ignore */ }
}

db.close();
cleanupPathSync(tmpHome);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Opt-in per-project "current plan" file (orchestration.kickoffPlanFile) — WEBHOOK-SPAWN wiring.
// A spawn-mode webhook endpoint starts a session through `sessions.startNewWithPrefetch`, the one async spawn
// entry that prefetches (ahead of the synchronous spawn) the plan block AND the manager deploy-staleness
// notice, exactly like the REST/MCP/scheduler entry points. Real Db + the REAL SessionService wrapper over a
// real tmp git repo, the real ingress route (registerWebhookIngress), with the sync core `startNew` recorded.
//
//   (1) a manager-profile agent's webhook spawn is handed `currentPlanBlock` (stamped, with the plan content)
//   (2) a worker-profile agent's webhook spawn is handed it too
//   (3) a role-less agent gets neither value (nothing prefetched)
//   (4) key UNSET: no plan block on any spawn
//   (a) DELIBERATE DELTA: a manager-profile webhook spawn is now handed the deploy staleness (it used to be
//       dropped on this path only); a worker-profile one is not (no read for a non-manager)
//   (6) a staleness read that THROWS never blocks the spawn (degrades to no notice); the plan still lands
//
// NOT COVERED: delivery of the block into the prompt (current-plan-delivery.mjs).
// Run: 1) build, 2) node test/webhook-current-plan.mjs
import fs from "node:fs";
import path from "node:path";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { MISMATCH_STALENESS } from "./_deploy-staleness-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("whcp-");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWebhookEndpoint } = await import("../dist/webhooks/store.js");
const { registerWebhookIngress } = await import("../dist/webhooks/ingress.js");

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmpHome, "nogitconfig") };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" }).toString();

const FIXED_NOW_MS = 1_750_000_000_000;
const sign = (secret, rawBodyStr, deliveryId) => {
  const tsSec = Math.floor(FIXED_NOW_MS / 1000);
  const sig = "sha256=" + createHmac("sha256", secret).update(Buffer.concat([Buffer.from(`v1.${deliveryId}.${tsSec}.`, "utf8"), Buffer.from(rawBodyStr, "utf8")])).digest("hex");
  return { payload: rawBodyStr, headers: { "content-type": "application/json", "x-loom-signature": sig, "x-loom-timestamp": String(tsSec), "x-loom-delivery-id": deliveryId } };
};
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

const now = new Date().toISOString();
const dbs = [];
async function scenario(label, { planKey, sessionsOverride }) {
  const db = new Db(path.join(tmpHome, `${label}.db`));
  dbs.push(db);
  const repo = path.join(tmpHome, `repo-${label}`);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, "PLAN.md"), `PLAN-FOR-${label}\n`);
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "init");
  db.insertProject({ id: "p", name: "p", repoPath: repo, vaultPath: repo, config: planKey ? { orchestration: { kickoffPlanFile: planKey } } : {}, createdAt: now, archivedAt: null });
  for (const [id, role] of [["pm", "manager"], ["pw", "worker"]]) db.insertProfile({ id, name: id, role, description: "", allowDelta: [], skills: null, model: null, icon: null });
  db.insertAgent({ id: "a-mgr", projectId: "p", name: "mgr", startupPrompt: "", position: 0, profileId: "pm" });
  db.insertAgent({ id: "a-wrk", projectId: "p", name: "wrk", startupPrompt: "", position: 1, profileId: "pw" });
  db.insertAgent({ id: "a-plain", projectId: "p", name: "plain", startupPrompt: "", position: 2 });
  const real = new SessionService(db, { stop() {}, isAlive() { return false; }, enqueueStdin() {} }, new OrchestrationControl());
  const calls = [];
  // The REAL async wrapper (`startNewWithPrefetch`) over a RECORDING sync core: the core is replaced on the
  // instance, so the wrapper's own prefetches and its hand-off of them are what is under test.
  real.startNew = (agentId, opts) => { calls.push({ agentId, opts }); return { id: `s${calls.length}` }; };
  const sessions = sessionsOverride
    ? sessionsOverride(calls, real)
    : { startNewWithPrefetch: (agentId, opts) => real.startNewWithPrefetch(agentId, opts), resume: () => ({}), enqueueDurableNudge() {} };
  const app = Fastify();
  registerWebhookIngress(app, { db, sessions, pty: { isAlive: () => false, enqueueStdin: () => ({ delivered: true }) }, now: () => FIXED_NOW_MS });
  await app.ready();
  const fire = async (agentId, n) => {
    const secret = `secret-${label}-${agentId}`;
    const ep = createWebhookEndpoint(db, { name: `ep-${agentId}`, sourceType: "generic", secret, mode: "spawn", targetSessionId: null, agentId });
    const s = sign(secret, `{"n":${n}}`, `d-${agentId}-${n}`);
    const before = calls.length;
    const r = await app.inject({ method: "POST", url: `/hooks/${ep.path}`, payload: s.payload, headers: s.headers });
    // The fire is async (the plan pre-read does real fs/git I/O): wait on the OBSERVABLE event — the spawn call —
    // bounded, rather than a fixed sleep.
    const deadline = Date.now() + 15_000;
    while (calls.length === before && Date.now() < deadline) await new Promise((r2) => setTimeout(r2, 10));
    await settle();
    return r.statusCode;
  };
  return { db, calls, fire, app, real };
}

try {
  {
    const s = await scenario("set", { planKey: "PLAN.md" });
    check("(1) manager-profile webhook spawn: 200", (await s.fire("a-mgr", 1)) === 200);
    const m = s.calls.find((c) => c.agentId === "a-mgr");
    check("(1) it is handed the stamped plan block with the content", !!m && typeof m.opts.currentPlanBlock === "string" && /^\[loom:current-plan PLAN\.md · mtime /.test(m.opts.currentPlanBlock) && m.opts.currentPlanBlock.includes("PLAN-FOR-set"));
    check("(1) the kickoff prompt is still passed alongside it", !!m && m.opts.kickoffPrompt.includes("[loom:webhook]"));
    check("(2) worker-profile webhook spawn: 200", (await s.fire("a-wrk", 2)) === 200);
    const w = s.calls.find((c) => c.agentId === "a-wrk");
    check("(2) it is handed the plan block too", !!w && typeof w.opts.currentPlanBlock === "string" && w.opts.currentPlanBlock.includes("PLAN-FOR-set"));
    check("(3) role-less agent: spawns, with NO plan block and NO staleness (nothing prefetched)", (await s.fire("a-plain", 3)) === 200 && (() => { const p = s.calls.find((c) => c.agentId === "a-plain"); return !!p && !p.opts.currentPlanBlock && p.opts.deployStaleness === undefined && p.opts.kickoffPrompt.includes("[loom:webhook]"); })());
    await s.app.close();
  }
  {
    const s = await scenario("unset", { planKey: null });
    await s.fire("a-mgr", 1);
    check("(4) key UNSET: the manager spawn carries no plan block", s.calls.length === 1 && !s.calls[0].opts.currentPlanBlock);
    await s.app.close();
  }
  {
    // Deliberate delta (a): this ingress path used to prefetch ONLY the plan block, so a manager-profile webhook
    // spawn silently lost the deploy-staleness notice every other async entry point delivers.
    const s = await scenario("stale", { planKey: "PLAN.md" });
    s.real.setDeployStalenessOverrideForTest(MISMATCH_STALENESS);
    check("(a) manager-profile webhook spawn: 200", (await s.fire("a-mgr", 1)) === 200);
    const m = s.calls.find((c) => c.agentId === "a-mgr");
    check("(a) it is handed the deploy staleness read", !!m && m.opts.deployStaleness === MISMATCH_STALENESS);
    check("(a) a worker-profile webhook spawn is NOT handed one (no read for a non-manager)", (await s.fire("a-wrk", 2)) === 200 && s.calls.find((c) => c.agentId === "a-wrk").opts.deployStaleness === undefined);
    await s.app.close();
  }
  {
    // A throwing staleness read degrades to "no notice" and NEVER blocks the spawn (the wrapper's catch).
    const s = await scenario("throws", { planKey: "PLAN.md" });
    s.real.resolveDeployStalenessAsync = async () => { throw new Error("boom"); };
    check("(6) a throwing staleness read never blocks the spawn; the plan block still lands", (await s.fire("a-mgr", 1)) === 200 && s.calls.length === 1 && s.calls[0].opts.deployStaleness === undefined && typeof s.calls[0].opts.currentPlanBlock === "string");
    await s.app.close();
  }
} finally {
  for (const d of dbs) { try { d.close(); } catch { /* best-effort */ } }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS — a webhook-spawned manager/worker-profile session is handed the current-plan block; role-less/unset/absent-method/throwing cases are unchanged." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

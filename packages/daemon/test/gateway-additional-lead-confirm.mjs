import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// POST /api/agents/:id/sessions {role:"platform"} while a Lead is already live must carry an explicit
// `confirmAdditional:true`; the server is the gate, the web UI's confirm dialog is only the visible half.
// A REAL listening gateway + the REAL SessionService; only the pty is faked (createPty seam).
//   (1) first Lead (none live): 200 without any confirm
//   (2) second Lead without confirm: 409 {code:"additional_lead_requires_confirm", liveLeads:1}, no new row
//   (3) second Lead with confirmAdditional:true + origin "ui": 200, and its session_spawned event says ui/human
//   (4) GET /api/platform/live-leads reports the verified live count and ids
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { commitAll } from "./_git-commit.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = mkdtempManaged("loom-gw-addlead-");
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_PORT = "0";
process.env.LOOM_DEV = "1"; // dev install: concurrent Leads are allowed, which is what makes a confirm meaningful
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

import { requireHermeticEnv } from "./_guard.mjs";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");

const repo = path.join(os.tmpdir(), `loom-gw-addlead-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# additional lead confirm test\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=gal@loom -c user.name=gal");

const now = new Date().toISOString();
const db = new Db();

class SeamHost extends createSeamHost(PtyHost) {
  aliveIds = new Set();
  createPty(opts, hookToken, mcpToken) { this.aliveIds.add(opts.sessionId); return super.createPty(opts, hookToken, mcpToken); }
  stop(id) { this.aliveIds.delete(id); }
  isAlive(id) { return this.aliveIds.has(id); }
}
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const host = new SeamHost(events);
const svc = new SessionService(db, host, new OrchestrationControl());

db.insertProject({ id: "pHome", name: "Loom Platform", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: true });
db.insertAgent({ id: "agentLead", projectId: "pHome", name: "Lead", startupPrompt: "LEAD", position: 0, profileId: null });
db.insertProject({ id: "pOrd", name: "Ordinary", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertAgent({ id: "agentMgr", projectId: "pOrd", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentAud", projectId: "pOrd", name: "Aud", startupPrompt: "AUD", position: 1, profileId: null });
db.insertAgent({ id: "agentPlain", projectId: "pOrd", name: "Plain", startupPrompt: "PLAIN", position: 2, profileId: null });
db.insertAgent({ id: "agentWsAud", projectId: "pOrd", name: "WsAud", startupPrompt: "WSAUD", position: 3, profileId: null });
db.insertAgent({ id: "agentSetup", projectId: "pOrd", name: "Setup", startupPrompt: "SETUP", position: 4, profileId: null });

const stub = { hasLiveGateForProject: () => false };
const app = await buildServer({ db, pty: host, sessions: svc, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
await app.listen({ port: 0, host: "127.0.0.1" });
const BASE = `http://127.0.0.1:${app.server.address().port}`;
const start = (body) => fetch(`${BASE}/api/agents/agentLead/sessions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const platformRows = () => db.listSessions("agentLead").filter((s) => s.role === "platform");

try {
  const r1 = await start({ role: "platform" });
  const b1 = await r1.json();
  check("(1) first Lead (none live) starts with no confirm", r1.status === 200 && b1.role === "platform");

  const r2 = await start({ role: "platform" });
  const b2 = await r2.json();
  check("(2) a second Lead without confirm is a 409", r2.status === 409);
  check("(2) the 409 carries the machine code and the live count", b2.code === "additional_lead_requires_confirm" && b2.liveLeads === 1);
  check("(2) no row was minted by the refused request", platformRows().length === 1);
  const r2b = await start({ role: "platform", confirmAdditional: "yes" });
  check("(2) a non-boolean confirm is NOT a confirm (still 409)", r2b.status === 409 && platformRows().length === 1);

  const r3 = await start({ role: "platform", confirmAdditional: true, origin: "ui" });
  const b3 = await r3.json();
  check("(3) the confirmed additional Lead starts", r3.status === 200 && platformRows().length === 2);
  const ev = db.db.prepare("SELECT detail_json AS d FROM orchestration_events WHERE kind = 'session_spawned' AND worker_session_id = ?").all(b3.id).map((r) => JSON.parse(r.d));
  check("(3) its session_spawned event records origin 'ui', the human caller and liveLeadsBefore 1",
    ev.length === 1 && ev[0].origin === "ui" && ev[0].caller.kind === "human" && ev[0].liveLeadsBefore === 1);

  const lr = await (await fetch(`${BASE}/api/platform/live-leads`)).json();
  check("(4) /api/platform/live-leads reports both live Leads", lr.count === 2 && lr.sessionIds.includes(b1.id) && lr.sessionIds.includes(b3.id));
  host.aliveIds.delete(b1.id);
  const lr2 = await (await fetch(`${BASE}/api/platform/live-leads`)).json();
  check("(4) a Lead whose pty is gone no longer counts", lr2.count === 1 && !lr2.sessionIds.includes(b1.id));

  // (5) the REST start route records origin + the human caller for EVERY role it can start, not just the Lead.
  const spawnedDetail = (sid) => db.db.prepare("SELECT detail_json AS d FROM orchestration_events WHERE kind = 'session_spawned' AND worker_session_id = ?").all(sid).map((r) => JSON.parse(r.d));
  const startOn = (agent, body) => fetch(`${BASE}/api/agents/${agent}/sessions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  for (const [agent, body, role] of [
    ["agentMgr", { role: "manager" }, "manager"], ["agentAud", { role: "auditor", origin: "ui" }, "auditor"],
    ["agentWsAud", { role: "workspace-auditor" }, "workspace-auditor"], ["agentSetup", { role: "setup" }, "setup"],
    ["agentPlain", { role: "plain" }, null],
  ]) {
    const r = await startOn(agent, body);
    const b = await r.json();
    const ev = r.status === 200 ? spawnedDetail(b.id) : [];
    check(`(5) REST start of ${role ?? "plain"} records session_spawned origin ${body.origin ?? "rest"} / human caller`,
      r.status === 200 && ev.length === 1 && ev[0].origin === (body.origin ?? "rest") && ev[0].caller.kind === "human" && ev[0].role === role);
  }
  const mgrRow = db.listSessions("agentMgr")[0];
  // fork: needs a resumable source (engine id + transcript) — a plain session's fork is recorded with its source id.
  const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
  const tdir = path.join(sandboxHome, ".claude", "projects", encodeProjectDir(repo));
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(tdir, "eng-fork-src.jsonl"), `{"type":"user","message":{"content":"hi"}}\n`);
  const plainRow = db.listSessions("agentPlain")[0];
  db.setEngineSessionId(plainRow.id, "eng-fork-src");
  db.setBusy(plainRow.id, false); // a fork of a busy session is refused; the startup prompt left it busy
  const fr = await fetch(`${BASE}/api/sessions/${plainRow.id}/fork`, { method: "POST" });
  const fb = await fr.json();
  const fev = fr.status === 200 ? spawnedDetail(fb.id) : [];
  check("(5) REST fork records session_spawned origin rest / human caller / forkedFrom", fr.status === 200 && fev.length === 1 && fev[0].origin === "rest" && fev[0].caller.kind === "human" && fev[0].forkedFrom === plainRow.id);
  void mgrRow;

  // (6) NON-dev install: the 409 confirm does not exist there — startPlatformLead's own singleton/sanctioned-agent
  // refusal is the only answer, exactly as before. LOOM_DEV is read live, so flip it both ways (CLAUDE.md isLoomDev rule).
  const liveSeed = "live-platform-seed";
  db.insertSession({ id: liveSeed, projectId: "pHome", agentId: "agentLead", engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "platform", parentSessionId: null });
  host.aliveIds.add(liveSeed);
  const rowsBefore = platformRows().length;
  const savedDev = process.env.LOOM_DEV;
  delete process.env.LOOM_DEV;
  try {
    const rn = await start({ role: "platform" });
    const bn = await rn.json().catch(() => ({}));
    check("(6) non-dev with a live Lead: NOT the 409 confirm (the original refusal path answers)", rn.status !== 409 && bn.code !== "additional_lead_requires_confirm");
    check("(6) non-dev with a live Lead: refused by startPlatformLead's own guard, no row minted", rn.status >= 400 && platformRows().length === rowsBefore);
    process.env.LOOM_DEV = "1";
    const rd = await start({ role: "platform" });
    const bd = await rd.json().catch(() => ({}));
    check("(6) dev with the same live Lead: the 409 confirm applies", rd.status === 409 && bd.code === "additional_lead_requires_confirm");
  } finally {
    if (savedDev === undefined) delete process.env.LOOM_DEV; else process.env.LOOM_DEV = savedDev;
  }
} finally {
  await app.close();
  db.close();
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS — additional Platform Lead needs an explicit confirm server-side; origin recorded" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);

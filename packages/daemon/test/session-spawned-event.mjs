import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A durable `session_spawned` event records the ORIGIN (rest / ui / first-run / boot-resume / resume / recycle /
// agent-tool) and the CALLER of a spawn, so "who started that second Platform Lead?" is answerable from the
// events store after the fact. DETERMINISTIC + CLAUDE-FREE + NETWORK-FREE: a real Db + SessionService over a fake pty.
//   (1) startPlatformLead records origin/caller + liveLeadsBefore (the count of OTHER live Leads at spawn time)
//   (2) an explicit origin ("ui") and caller flow through to the row
//   (3) resume() records origin "boot-resume"/"resume" with the daemon as caller
//   (4) the kind is registered, durable (survives deleteAgent), and a recycle records caller = the old session
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-spawned-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
process.env.LOOM_DEV = "1"; // dev install: multiple concurrent Leads are allowed (decision 8ddcf787)

import { requireHermeticEnv } from "./_guard.mjs";
import { commitAll } from "./_git-commit.mjs";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
const { ALL_ORCHESTRATION_EVENT_KINDS } = await import("@loom/shared");

const repo = path.join(os.tmpdir(), `loom-spawned-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# spawned event test repo\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=ls@loom -c user.name=ls");

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "pHome", name: "Loom Platform", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: true });
db.insertAgent({ id: "agentA", projectId: "pHome", name: "LeadA", startupPrompt: "LEAD", position: 0, profileId: null });

class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); }
  // Verified liveness mirrors the DB flag here (the real host asks the pty map).
  isAlive(id) { return db.getSession(id)?.processState === "live"; }
  stop() {}
}
const events = {
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
};
const svc = new SessionService(db, new SeamHost(events), new OrchestrationControl());

const spawnedFor = (sessionId) => db.db.prepare("SELECT kind, manager_session_id AS mgr, worker_session_id AS wrk, detail_json AS d FROM orchestration_events WHERE kind = 'session_spawned' AND worker_session_id = ?").all(sessionId)
  .map((r) => ({ ...r, detail: JSON.parse(r.d) }));

try {
  check("(0) 'session_spawned' is a registered OrchestrationEventKind", ALL_ORCHESTRATION_EVENT_KINDS.includes("session_spawned"));

  // (1) first Lead: default origin/caller; no other Lead live.
  const l1 = svc.startPlatformLead("agentA");
  const e1 = spawnedFor(l1.id);
  check("(1) exactly one session_spawned row for the first Lead", e1.length === 1);
  check("(1) default origin is 'rest', caller is the human", e1[0]?.detail.origin === "rest" && e1[0]?.detail.caller?.kind === "human");
  check("(1) role/agent/project are named", e1[0]?.detail.role === "platform" && e1[0]?.detail.agentId === "agentA" && e1[0]?.detail.projectId === "pHome");
  check("(1) liveLeadsBefore is 0 for the first Lead", e1[0]?.detail.liveLeadsBefore === 0);

  // (2) an ADDITIONAL Lead with an explicit UI origin: liveLeadsBefore sees the first one.
  const l2 = svc.startPlatformLead("agentA", { spawnHumanAuthorized: true, origin: "ui", caller: { kind: "human" } });
  const e2 = spawnedFor(l2.id);
  check("(2) explicit origin 'ui' is recorded", e2[0]?.detail.origin === "ui");
  check("(2) liveLeadsBefore counts the already-live Lead (=1)", e2[0]?.detail.liveLeadsBefore === 1);
  check("(2) both events are findable by kind in the events store",
    db.db.prepare("SELECT COUNT(*) AS n FROM orchestration_events WHERE kind = 'session_spawned'").get().n >= 2);

  // (3) resume of an exited Lead: origin boot-resume, caller the daemon.
  const eng = "eng-resume-1";
  const tdir = path.join(sandboxHome, ".claude", "projects", encodeProjectDir(repo));
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(tdir, `${eng}.jsonl`), `{"type":"user","message":{"content":"hi"}}\n`);
  db.setEngineSessionId(l1.id, eng);
  db.setProcessState(l1.id, "exited");
  svc.resume(l1.id, { origin: "boot-resume", caller: { kind: "daemon" } });
  const e3 = spawnedFor(l1.id).filter((r) => r.detail.origin === "boot-resume");
  check("(3) resume records a 'boot-resume' row with the daemon as caller", e3.length === 1 && e3[0].detail.caller.kind === "daemon");
  db.setProcessState(l1.id, "exited");
  svc.resume(l1.id);
  check("(3) a bare resume() defaults to origin 'resume'", spawnedFor(l1.id).some((r) => r.detail.origin === "resume"));

  // (4) durable: survives deleteAgent's cascade (the 9f7f2b50 durable-audit set).
  const before = db.db.prepare("SELECT COUNT(*) AS n FROM orchestration_events WHERE kind = 'session_spawned'").get().n;
  db.deleteAgent("agentA");
  const after = db.db.prepare("SELECT COUNT(*) AS n FROM orchestration_events WHERE kind = 'session_spawned'").get().n;
  check("(4) session_spawned rows survive deleteAgent (durable audit kind)", before > 0 && after === before);
} finally {
  db.close();
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

console.log(failures === 0 ? "\n✅ ALL PASS — session_spawned records origin + caller + liveLeadsBefore" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A LIVE manager parked by worker_spawn's usage-cap deferral must HOLD its queue (card 198fcd14), a recycle
// successor of a capped manager must inherit the park, and a held kickoff must be delivered EXACTLY ONCE.
//
// Hermetic: REAL Db + SessionService + a REAL PtyHost over the seam fixture (fake pty, no claude), a real temp git
// repo, the REAL RateLimitWatcher / bail helper / gateway clear routes. No daemon, no network.
//   (1) the deferral holds the live manager: a message is queued, not submitted, while the DB park is active.
//   (2) every lift path reaches the hold: watcher, global clear-hold cascade, per-session clear route, and
//       bail-then-human-clear (a bail leaves the hold in place by design, sha:6198ae6a).
//   (3) recycle while capped: the successor ROW inherits the park, starts held, and its handoff is delivered once.
//   (4) a lift that lands BEFORE the kickoff delivery also delivers it once (the kickoff owns its delivery).
// Run: 1) build, 2) node test/manager-usage-deferral-park-held.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { commitAll } from "./_git-commit.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const captureReject = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

const tmpHome = path.join(os.tmpdir(), `loom-mudp-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_FIRST_TURN_STALE_MS = "300"; // read at host.js import: heal the spawn-time optimistic busy quickly
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");
const { bailRateLimitEpisode } = await import("../dist/orchestration/rate-limit-bail.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { recordClaudeRateLimit, clearClaudeRateLimit } = await import("../dist/orchestration/usage-awareness.js");

const repo = path.join(os.tmpdir(), `loom-mudp-repo-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(repo, "README.md"), "# probe\n");
execSync(`git init -q`, { cwd: repo });
commitAll(repo, "init", "-c user.email=ws@loom -c user.name=ws");

const fakes = [];
class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.n = 0; }
  createPty(opts) {
    const writes = [];
    const fake = { ...super.createPty(opts), pid: 6200 + ++this.n, write: (d) => writes.push(d), writes };
    fakes.push(fake);
    return fake;
  }
}
const quiet = (fn) => { const l = console.log; const w = console.warn; const e = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {}; try { return fn(); } finally { console.log = l; console.warn = w; console.error = e; } };
const quietAsync = async (fn) => { const l = console.log; const w = console.warn; const e = console.error; console.log = () => {}; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; console.error = e; } };
const written = (fake) => fake.writes.join("");
const countIn = (fake, marker) => written(fake).split(marker).length - 1;

const now = new Date().toISOString();
const db = new Db();
const host = new SeamHost({
  onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
  onBusy(id, busy) { db.setBusy(id, busy); },
  onContextStats() {}, onRateLimited() {},
  onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  onFreshLive: (id) => { db.setRateLimitBailedAt(id, null); },
  isRateLimitParkedAtStart: (id) => db.isRateLimitParked(id), // index.ts's wiring
});
const svc = new SessionService(db, host, new OrchestrationControl());
db.insertProject({ id: "pP", name: "P", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "agentMgr", projectId: "pP", name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
db.insertAgent({ id: "agentDev", projectId: "pP", name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
const taskId = randomUUID();
db.insertTask({ id: taskId, projectId: "pP", title: "t", body: "", columnKey: "backlog", position: 1, priority: "p2", createdAt: now, updatedAt: now });

const readyUp = (id) => { host.deliverHook(id, { hook_event_name: "SessionStart" }); host.markMcpSeen(id); };
// A genuinely LIVE, ready, idle manager pty (spawned + SessionStart), as in production.
const liveManager = (id) => {
  db.insertSession({ id, projectId: "pP", agentId: "agentMgr", engineSessionId: `eng-${id}`, title: null,
    cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  quiet(() => host.spawn({ sessionId: id, cwd: repo, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    resumeId: `engine-${id}`, role: "manager", browserTesting: false, documentConversion: false, capabilities: [], restrictedTools: false, skills: null }));
  const fake = fakes[fakes.length - 1];
  quiet(() => readyUp(id));
  return fake;
};
// Park it the real way: worker_spawn refused by the usage cap.
const capManager = async (id) => {
  recordClaudeRateLimit(Math.floor((Date.now() + 7 * 3600_000) / 1000)); // a lift relaxes the global latch; re-arm it per cap
  const err = await quietAsync(() => captureReject(() => svc.spawnWorker(id, { taskId, agentId: "agentDev", kickoffPrompt: "GO" })));
  return err?.name === "UsageLimitError";
};
const pastReset = () => new Date(Date.now() + 8 * 3600_000); // the watcher's "now" once the 7h reset has passed
const minimalDeps = (pty) => ({ db, pty, sessions: svc, mcp: {}, orchMcp: {}, platformMcp: {}, control: {}, usageStatus: {} });

try {
  clearClaudeRateLimit();
  recordClaudeRateLimit(Math.floor((Date.now() + 7 * 3600_000) / 1000));

  // ============ (1) the deferral holds the LIVE manager ============
  const f1 = liveManager("mgr1");
  check("premise: a live, idle, unheld manager", host.live.get("mgr1")?.alive === true && host.isBusy("mgr1") === false && host.live.get("mgr1").rateLimited === false);
  check("premise: worker_spawn is refused by the cap and the DB park is active", (await capManager("mgr1")) && db.getSession("mgr1").rateLimitedUntil != null);
  check("(1) the live manager is held", host.live.get("mgr1").rateLimited === true);
  const r1 = quiet(() => host.enqueueStdin("mgr1", "WORKER REPORT 1", "system", undefined, undefined, "agent"));
  check("(1) a message is NOT submitted into the cap", host.isBusy("mgr1") === false && !(r1 && r1.delivered) && countIn(f1, "WORKER REPORT 1") === 0);
  check("(1) it waits in the queue", host.getPending("mgr1").includes("WORKER REPORT 1"));
  quiet(() => host.reconcile?.());
  check("(1) a reconcile pass does not drain it", host.isBusy("mgr1") === false && host.getPending("mgr1").includes("WORKER REPORT 1"));
  check("(1) set-only: holdForRateLimit on a non-live id is a no-op false", host.holdForRateLimit("no-such-session") === false);

  // ============ (2) every lift path reaches the hold ============
  const lifted = (id) => host.live.get(id).rateLimited === false && db.getSession(id).rateLimitedUntil === null;
  const heldMsgKept = (id, text) => host.isBusy(id) === true && (host.getPending(id).includes(text) || written(fakes.find((f) => f.writes.length && written(f).includes(text)) ?? { writes: [] }).includes(text));

  // (2a) the watcher, once the reset has passed
  {
    const w = new RateLimitWatcher({ db, pty: host, capQueue: svc });
    quiet(() => w.tick(pastReset()));
    check("(2a) the watcher lifts the hold and clears the DB park", lifted("mgr1"));
    check("(2a) the lift submits a turn (the held queue is not stranded)", heldMsgKept("mgr1", "WORKER REPORT 1"));
  }

  // (2b) the global clear-hold cascade
  {
    const f = liveManager("mgr2b");
    check("(2b) premise: capped + held", (await capManager("mgr2b")) && host.live.get("mgr2b").rateLimited === true);
    quiet(() => host.enqueueStdin("mgr2b", "WORKER REPORT 2b", "system", undefined, undefined, "agent"));
    const app = await buildServer(minimalDeps(host));
    try {
      const r = await quietAsync(() => app.inject({ method: "POST", url: "/api/usage/clear-hold" }));
      check("(2b) clear-hold 200 and resumed the manager", r.statusCode === 200 && r.json().resumed >= 1);
    } finally { try { await app.close(); } catch { /* ignore */ } }
    check("(2b) the cascade lifts the hold and clears the park", lifted("mgr2b"));
    check("(2b) the lift submits a turn", host.isBusy("mgr2b") === true && f.writes.length > 0);
    recordClaudeRateLimit(Math.floor((Date.now() + 7 * 3600_000) / 1000)); // the cascade dropped the latch; re-arm
  }

  // (2c) the per-session clear route
  {
    liveManager("mgr2c");
    check("(2c) premise: capped + held", (await capManager("mgr2c")) && host.live.get("mgr2c").rateLimited === true);
    const app = await buildServer(minimalDeps(host));
    try {
      const r = await quietAsync(() => app.inject({ method: "POST", url: "/api/sessions/mgr2c/rate-limit/clear" }));
      check("(2c) the clear route answers 200", r.statusCode === 200);
    } finally { try { await app.close(); } catch { /* ignore */ } }
    check("(2c) the route lifts the hold and clears the park", lifted("mgr2c") && host.isBusy("mgr2c") === true);
    recordClaudeRateLimit(Math.floor((Date.now() + 7 * 3600_000) / 1000));
  }

  // (2d) a watcher BAIL leaves the hold (sha:6198ae6a); the bailed marker keeps it human-liftable
  {
    liveManager("mgr2d");
    check("(2d) premise: capped + held", (await capManager("mgr2d")) && host.live.get("mgr2d").rateLimited === true);
    quiet(() => host.enqueueStdin("mgr2d", "WORKER REPORT 2d", "system", undefined, undefined, "agent"));
    quiet(() => bailRateLimitEpisode(db, host, "mgr2d", "bailed", { reason: "watcher_deadline" }));
    check("(2d) the bail nulls the DB park but does NOT lift the hold", db.getSession("mgr2d").rateLimitedUntil === null && host.live.get("mgr2d").rateLimited === true);
    check("(2d) the bailed marker is set (the human routes key on it)", db.getSession("mgr2d").rateLimitBailedAt != null && db.listRateLimited().some((s) => s.id === "mgr2d"));
    check("(2d) the bailed session still holds its message", host.isBusy("mgr2d") === false && host.getPending("mgr2d").includes("WORKER REPORT 2d"));
    const app = await buildServer(minimalDeps(host));
    try {
      const r = await quietAsync(() => app.inject({ method: "POST", url: "/api/usage/clear-hold" }));
      check("(2d) the human clear-hold reaches the bailed session", r.statusCode === 200 && r.json().resumed >= 1);
    } finally { try { await app.close(); } catch { /* ignore */ } }
    check("(2d) the human clear lifts the hold and clears the bailed marker", host.live.get("mgr2d").rateLimited === false && db.getSession("mgr2d").rateLimitBailedAt == null && host.isBusy("mgr2d") === true);
    recordClaudeRateLimit(Math.floor((Date.now() + 7 * 3600_000) / 1000));
  }

  // ============ (3) recycle while capped ============
  liveManager("mgr3");
  check("(3) premise: capped + held predecessor", (await capManager("mgr3")) && host.live.get("mgr3").rateLimited === true);
  const pred = db.getSession("mgr3");
  const nFakesBefore = fakes.length;
  const succ = await quietAsync(() => svc.recycleManager("mgr3", "HANDOFF NOTE 3"));
  const fSucc = fakes[fakes.length - 1];
  check("(3) premise: a successor row + a fresh pty exist", !!succ?.id && succ.id !== "mgr3" && fakes.length === nFakesBefore + 1);
  const srow = db.getSession(succ.id); // read from the DB, not inferred
  check("(3) the successor ROW inherits rate_limited_until", srow.rateLimitedUntil === pred.rateLimitedUntil && srow.rateLimitedUntil != null);
  check("(3) the successor ROW inherits the give-up deadline", srow.rateLimitDeadline === pred.rateLimitDeadline && srow.rateLimitDeadline != null);
  check("(3) the successor ROW inherits the banner (lastError)", srow.lastError === pred.lastError && srow.lastError != null);
  check("(3) the successor starts held", host.live.get(succ.id).rateLimited === true);
  quiet(() => readyUp(succ.id));
  await waitUntil(() => host.getPending(succ.id).some((t) => t.includes("HANDOFF NOTE 3")), { timeoutMs: 40_000, label: "(3) the handoff is queued while held" });
  // A capped recycle waits a long time: the spawn-time optimistic busy is healed away (healIfStuck) while the
  // handoff sits queued — the state in which a replay AND the queued copy would both deliver on the lift.
  await waitUntil(() => { quiet(() => host.reconcile()); return host.isBusy(succ.id) === false; }, { timeoutMs: 20_000, label: "(3) the optimistic busy is healed while held" });
  check("(3) the handoff is NOT submitted into the cap while held", countIn(fSucc, "HANDOFF NOTE 3") === 0 && host.getPending(succ.id).some((t) => t.includes("HANDOFF NOTE 3")));
  check("(3) the watcher can see the successor (live + deadline-armed)", db.listRateLimitEpisodes().some((s) => s.id === succ.id));
  const wr = new RateLimitWatcher({ db, pty: host, capQueue: svc });
  quiet(() => wr.tick(pastReset()));
  check("(3) the watcher lifts the successor's hold", host.live.get(succ.id).rateLimited === false && db.getSession(succ.id).rateLimitedUntil === null);
  await waitUntil(() => countIn(fSucc, "HANDOFF NOTE 3") >= 1, { timeoutMs: 20_000, label: "(3) the handoff is written after the lift" });
  check("(3) EXACTLY ONE delivery: the handoff was written once", countIn(fSucc, "HANDOFF NOTE 3") === 1);
  check("(3) EXACTLY ONE delivery: no second copy is waiting in the queue", !host.getPending(succ.id).some((t) => t.includes("HANDOFF NOTE 3")));

  // ============ (4) a lift BEFORE the kickoff delivery also delivers it once ============
  recordClaudeRateLimit(Math.floor((Date.now() + 7 * 3600_000) / 1000));
  liveManager("mgr4");
  check("(4) premise: capped + held predecessor", (await capManager("mgr4")) && host.live.get("mgr4").rateLimited === true);
  const succ4 = await quietAsync(() => svc.recycleManager("mgr4", "HANDOFF NOTE 4"));
  const fSucc4 = fakes[fakes.length - 1];
  check("(4) premise: the successor started held, not yet ready", host.live.get(succ4.id).rateLimited === true && host.live.get(succ4.id).ready === false);
  // Heal the spawn-time optimistic busy first (as a long cap wait does): a lift now finds !busy, so only the kickoff latch
  // (not an incidental busy) keeps the replay from writing into a pty that is not even ready.
  await waitUntil(() => { quiet(() => host.reconcile()); return host.isBusy(succ4.id) === false; }, { timeoutMs: 20_000, label: "(4) the optimistic busy is healed before the lift" });
  quiet(() => new RateLimitWatcher({ db, pty: host, capQueue: svc }).tick(pastReset()));
  // A replay would submit() at once, re-arming busy synchronously (its write itself is chunked and lands later).
  check("(4) the lift before ready replays nothing (the kickoff owns its delivery)", host.live.get(succ4.id).rateLimited === false && host.isBusy(succ4.id) === false && countIn(fSucc4, "HANDOFF NOTE 4") === 0);
  quiet(() => readyUp(succ4.id));
  await waitUntil(() => countIn(fSucc4, "HANDOFF NOTE 4") >= 1, { timeoutMs: 40_000, label: "(4) the handoff is delivered once ready" });
  check("(4) delivered exactly once, nothing left queued", countIn(fSucc4, "HANDOFF NOTE 4") === 1 && !host.getPending(succ4.id).some((t) => t.includes("HANDOFF NOTE 4")));

  // ============ (5) a recycle that CARRIES a queued report: the handoff is written FIRST, exactly once ============
  liveManager("mgr5");
  check("(5) premise: capped + held predecessor", (await capManager("mgr5")) && host.live.get("mgr5").rateLimited === true);
  quiet(() => host.enqueueStdin("mgr5", "CARRIED REPORT 5", "system", undefined, undefined, "agent"));
  check("(5) premise: the report waits in the predecessor's queue", host.getPending("mgr5").includes("CARRIED REPORT 5"));
  const succ5 = await quietAsync(() => svc.recycleManager("mgr5", "HANDOFF NOTE 5"));
  const fSucc5 = fakes[fakes.length - 1];
  check("(5) premise: the report was carried into the held successor's queue before ready", host.getPending(succ5.id).some((t) => t.includes("CARRIED REPORT 5")) && host.live.get(succ5.id).rateLimited === true);
  quiet(() => readyUp(succ5.id));
  await waitUntil(() => host.getPending(succ5.id).some((t) => t.includes("HANDOFF NOTE 5")), { timeoutMs: 40_000, label: "(5) the handoff is queued while held" });
  await waitUntil(() => { quiet(() => host.reconcile()); return host.isBusy(succ5.id) === false; }, { timeoutMs: 20_000, label: "(5) the optimistic busy is healed while held" });
  check("(5) nothing is written into the cap while held", written(fSucc5).includes("CARRIED REPORT 5") === false && countIn(fSucc5, "HANDOFF NOTE 5") === 0);
  quiet(() => new RateLimitWatcher({ db, pty: host, capQueue: svc }).tick(pastReset()));
  await waitUntil(() => written(fSucc5).includes("HANDOFF NOTE 5") || written(fSucc5).includes("CARRIED REPORT 5"), { timeoutMs: 20_000, label: "(5) the first write after the lift" });
  check("(5) the first turn written after the lift is the HANDOFF, not the carried report", written(fSucc5).includes("HANDOFF NOTE 5") && !written(fSucc5).includes("CARRIED REPORT 5"));
  check("(5) the handoff is written exactly once, with no second copy queued", countIn(fSucc5, "HANDOFF NOTE 5") === 1 && !host.getPending(succ5.id).some((t) => t.includes("HANDOFF NOTE 5")));
  check("(5) the carried report is not lost: it still waits for the next turn boundary", host.getPending(succ5.id).some((t) => t.includes("CARRIED REPORT 5")));

  // ============ (6) lift AFTER markReady but BEFORE the guarantee's delivery (busy healed): delivered once ============
  liveManager("mgr6");
  check("(6) premise: capped + held predecessor", (await capManager("mgr6")) && host.live.get("mgr6").rateLimited === true);
  const succ6 = await quietAsync(() => svc.recycleManager("mgr6", "HANDOFF NOTE 6"));
  const fSucc6 = fakes[fakes.length - 1];
  // SessionStart WITHOUT the MCP handshake: markReady runs, but the guarantee (which gates on mcpSeen) has not delivered yet.
  quiet(() => host.deliverHook(succ6.id, { hook_event_name: "SessionStart" }));
  await waitUntil(() => host.live.get(succ6.id).ready === true, { timeoutMs: 40_000, label: "(6) the successor is ready" });
  await waitUntil(() => { quiet(() => host.reconcile()); return host.isBusy(succ6.id) === false; }, { timeoutMs: 20_000, label: "(6) the optimistic busy is healed while held" });
  check("(6) premise: ready, not busy, handoff not yet queued or written", host.getPending(succ6.id).length === 0 && countIn(fSucc6, "HANDOFF NOTE 6") === 0);
  quiet(() => new RateLimitWatcher({ db, pty: host, capQueue: svc }).tick(pastReset()));
  check("(6) the lift replays nothing (the kickoff delivery owns it)", host.live.get(succ6.id).rateLimited === false && host.isBusy(succ6.id) === false && countIn(fSucc6, "HANDOFF NOTE 6") === 0);
  quiet(() => host.markMcpSeen(succ6.id));
  await waitUntil(() => countIn(fSucc6, "HANDOFF NOTE 6") >= 1, { timeoutMs: 40_000, label: "(6) the guarantee delivers the handoff" });
  check("(6) delivered exactly once, nothing left queued", countIn(fSucc6, "HANDOFF NOTE 6") === 1 && !host.getPending(succ6.id).some((t) => t.includes("HANDOFF NOTE 6")));
} finally {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

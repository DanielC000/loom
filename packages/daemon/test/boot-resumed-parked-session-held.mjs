import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A session that was RATE-LIMIT-PARKED when the daemon restarted is resumed by resumeFleetOnBoot with a FRESH Live
// (`rateLimited=false`), while the DB park (rate_limited_until) survives. Any message reaching it before the park
// clears must be HELD, not submitted into the capped account.
//
// Hermetic: the REAL SessionService.resumeFleetOnBoot, a REAL PtyHost over the seam fixture (fake pty, no claude), a
// REAL Db. No daemon, no network.
// Run: 1) build, 2) node test/boot-resumed-parked-session-held.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-bph-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { handleRateLimitedCap } = await import("../dist/orchestration/rate-limit-cap.js");
const { clearClaudeRateLimit } = await import("../dist/orchestration/usage-awareness.js");
const { CLEAN_STALENESS } = await import("./_deploy-staleness-fixture.mjs");
const { resolveConfig } = await import("@loom/shared");

class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.capture = []; }
  createPty(opts) {
    this.capture.push(opts);
    return { ...super.createPty(opts), pid: 5200 + this.capture.length };
  }
}
const quiet = (fn) => { const l = console.log; const w = console.warn; console.log = () => {}; console.warn = () => {}; try { return fn(); } finally { console.log = l; console.warn = w; } };
const cwd = path.join(tmpHome, "cwd");
fs.mkdirSync(cwd, { recursive: true });
const now = new Date().toISOString();

const db = new Db();
const host = new SeamHost({
  onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {},
  // Same shape as index.ts's wiring: the park state is read from the real Db at the start chokepoint.
  onFreshLive: (id) => { db.setRateLimitBailedAt(id, null); },
  isRateLimitParkedAtStart: (id) => {
    if (failRead.on) throw new Error("simulated park-row read failure");
    return db.isRateLimitParked(id); // the very function index.ts wires
  },
});
const failRead = { on: false };
const pty = {
  isAlive: () => false,
  isComposerDirty: () => false,
  waitForMcpSeen: () => Promise.resolve(true),
  enqueueStdin: (id, ...a) => host.enqueueStdin(id, ...a),
  getPending: (id) => host.getPending(id),
  stashParkedRestartPending: (id, entries) => host.stashParkedRestartPending(id, entries),
};
const sessions = new SessionService(db, pty, new OrchestrationControl());

const P = "bph-proj"; const AG = "bph-agent";
db.insertProject({ id: P, name: P, repoPath: "/tmp/bph", vaultPath: "/tmp/bph", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: AG, projectId: P, name: "t", startupPrompt: "", position: 0 });
const rl = resolveConfig(undefined, undefined).platform.rateLimit;
const resetSec = Math.floor(Date.now() / 1000) + 7200;
const mkSession = (label, { parked } = {}) => {
  const id = `${label}-${randomUUID()}`;
  db.insertSession({
    id, projectId: P, agentId: AG, engineSessionId: `eng-${id}`, title: null, cwd: os.tmpdir(), processState: "live",
    resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: null, parentSessionId: null,
  });
  if (parked) quiet(() => { clearClaudeRateLimit(); handleRateLimitedCap({ db, pty: host, usageStatus: { getStatus: () => undefined } }, id, { detector: "stop_failure", resetsAtSeconds: resetSec }, rl, new Date()); });
  return id;
};
const spawnResumed = (id) => {
  host.spawn({
    sessionId: id, cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    resumeId: `engine-${id}`, role: undefined, browserTesting: false, documentConversion: false,
    capabilities: [], restrictedTools: false, skills: null,
  });
  return true;
};
const ready = (id) => host.deliverHook(id, { hook_event_name: "SessionStart" });
const boot = (intent) => quiet(() => sessions.resumeFleetOnBoot(intent, { resumeOne: spawnResumed, deployStaleness: CLEAN_STALENESS }));

try {
  const req = mkSession("req");
  const p1 = mkSession("parked1", { parked: true });
  const ctl = mkSession("control");
  const intent = {
    reason: "deploy", managerSessionId: req, requestedAt: now,
    resume: [req, p1, ctl].map((sessionId) => ({ sessionId, role: null, parentSessionId: null })),
  };
  const result = boot(intent);
  check("premise: the parked session was resumed and reported skippedParked", result.resumed.includes(p1) && result.skippedParked.includes(p1));
  check("premise: the DB park is active", db.getSession(p1).rateLimitedUntil != null);
  ready(p1); ready(ctl);

  // A new message (worker_message / composer / companion all land in enqueueStdin).
  const r = quiet(() => host.enqueueStdin(p1, "NEW MESSAGE", "system", undefined, undefined, "agent"));
  check("(1) a message to the boot-resumed parked session is NOT submitted into the cap", host.isBusy(p1) === false && host.live.get(p1).lastPrompt == null && !(r && r.delivered));
  check("(1) it is held in the queue instead", host.getPending(p1).includes("NEW MESSAGE"));
  // The reconcile drain (the ~10s timer) must not release it either.
  quiet(() => host.reconcile?.());
  check("(1) a reconcile pass does not drain it", host.isBusy(p1) === false && host.getPending(p1).includes("NEW MESSAGE"));

  // Control: an unparked boot-resumed session still delivers.
  const rc = quiet(() => host.enqueueStdin(ctl, "CTL MESSAGE", "system", undefined, undefined, "agent"));
  check("(control) an unparked boot-resumed session submits normally", host.isBusy(ctl) === true && !!(rc && rc.delivered));

  // ===================== (2) the lift: the existing paths still lift the seeded hold =====================
  // The human clear routes' state change (server.ts per-session route / global cascade) = row cleared, THEN resumeAfterRateLimit.
  const clearRow = (id) => { db.setRateLimitedUntil(id, null, null); db.clearRateLimitDeadline(id); db.setRateLimitBailedAt(id, null); };
  quiet(() => { clearRow(p1); host.resumeAfterRateLimit(p1); });
  check("(2) a clear + resumeAfterRateLimit lifts the hold", host.live.get(p1).rateLimited === false);
  check("(2) the held message is then submitted (nothing stays stranded)", host.isBusy(p1) === true && host.live.get(p1).lastPrompt != null);

  // ===================== (3) strand window (a): the row is cleared immediately BEFORE spawn =====================
  const sa = mkSession("clear-before", { parked: true });
  clearRow(sa);
  spawnResumed(sa); ready(sa);
  check("(3a) a row cleared right before spawn starts UNHELD", host.live.get(sa).rateLimited === false);
  const ra = quiet(() => host.enqueueStdin(sa, "after clear", "system", undefined, undefined, "agent"));
  check("(3a) and its message submits at once", host.isBusy(sa) === true && !!(ra && ra.delivered));

  // ===================== (3b) per-session clear route path runs right AFTER spawn returns =====================
  const sb = mkSession("clear-after", { parked: true });
  spawnResumed(sb); ready(sb);
  quiet(() => host.enqueueStdin(sb, "queued during hold", "system", undefined, undefined, "agent"));
  check("(3b) premise: started held with the message queued", host.live.get(sb).rateLimited === true && host.getPending(sb).includes("queued during hold"));
  quiet(() => { clearRow(sb); host.resumeAfterRateLimit(sb); });
  check("(3b) the clear right after spawn lifts the hold and the queued message submits", host.live.get(sb).rateLimited === false && host.isBusy(sb) === true);

  // ===================== (3c) the global clear cascade (server.ts clear-hold) right AFTER spawn =====================
  const sc = mkSession("cascade", { parked: true });
  spawnResumed(sc); ready(sc);
  quiet(() => host.enqueueStdin(sc, "cascade queued", "system", undefined, undefined, "agent"));
  quiet(() => {
    for (const s of db.listRateLimited()) {
      db.setRateLimitedUntil(s.id, null, null); db.clearRateLimitDeadline(s.id); db.setRateLimitBailedAt(s.id, null);
      if (s.processState === "live") host.resumeAfterRateLimit(s.id);
    }
  });
  check("(3c) the cascade lifts a session that started held and its queued message submits", host.live.get(sc).rateLimited === false && host.isBusy(sc) === true);

  // ===================== (4) a PAST rate_limited_until still holds (the watcher, not the clock, lifts it) =====================
  const sp = mkSession("past", { parked: true });
  db.setRateLimitedUntil(sp, new Date(Date.now() - 60_000).toISOString(), "past");
  spawnResumed(sp);
  check("(4) a past park timestamp still starts held", host.live.get(sp).rateLimited === true);

  // ===================== (5) a failing row read refuses the spawn BEFORE any pty exists =====================
  const sf = mkSession("failread", { parked: true });
  const capturedBefore = host.capture.length;
  failRead.on = true;
  let threw = false;
  try { quiet(() => spawnResumed(sf)); } catch { threw = true; }
  failRead.on = false;
  check("(5) a failed park-row read throws out of spawn", threw);
  check("(5) no pty was created and no Live registered", host.capture.length === capturedBefore && !host.live.has(sf));
  // A bad row does not stop the rest of the boot fleet resume.
  const okOne = mkSession("okone");
  const failTwo = mkSession("failtwo");
  const reqTwo = mkSession("reqtwo");
  const resTwo = quiet(() => sessions.resumeFleetOnBoot({
    reason: "deploy", managerSessionId: reqTwo, requestedAt: now,
    resume: [reqTwo, failTwo, okOne].map((sessionId) => ({ sessionId, role: null, parentSessionId: null })),
  }, { resumeOne: (id) => { failRead.on = id === failTwo; try { return spawnResumed(id); } finally { failRead.on = false; } }, deployStaleness: CLEAN_STALENESS }));
  check("(5) one failing row lands in `failed` and the others still resume", resTwo.failed.includes(failTwo) && resTwo.resumed.includes(okOne));
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

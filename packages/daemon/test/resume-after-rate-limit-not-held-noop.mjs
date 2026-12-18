import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// resumeAfterRateLimit is a no-op for a session that is not held: a second lift on an already-lifted Live (a
// route retry, a watcher re-resume) must not enqueue a second RATE_LIMIT_LIFTED_WAKE_NOTE nor report success
// (callers record a resume + rate_limit_resumed only on `true`).
//
// Hermetic: a REAL PtyHost over the shared seam fixture (fake pty), no daemon, no real claude.
//   1. held, idle, no killed turn: the FIRST lift returns true and wakes the session with the fixed note.
//   2. after that note's turn ends, a SECOND lift returns false, writes nothing (submitGeneration, pending, lastPrompt unchanged).
//   3. a never-held idle session: lift returns false and writes nothing; 3b. a never-held BUSY session likewise (no second turn).
//   5. the watcher records rate_limit_resumed only on a real lift, but usage_latch_cleared whenever the latch cleared.
//   4. a held session is unparked by the lift (rateLimited false), and the not-held branch keeps queued entries intact.
//
// Run: node test/resume-after-rate-limit-not-held-noop.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-rl-notheld-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

const { PtyHost, RATE_LIMIT_LIFTED_WAKE_NOTE } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");
const { handleRateLimitedCap } = await import("../dist/orchestration/rate-limit-cap.js");
const { clearClaudeRateLimit, recordClaudeRateLimit } = await import("../dist/orchestration/usage-awareness.js");
const { resolveConfig } = await import("@loom/shared");

class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.capture = []; }
  createPty(opts) {
    this.capture.push(opts);
    return { ...super.createPty(opts), pid: 4242 + this.capture.length };
  }
}
const events = { onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} };
const cwd = path.join(tmpHome, "cwd");
fs.mkdirSync(cwd, { recursive: true });
const quiet = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };

/** A live worker that ran one turn to completion: idle, lastPrompt set, no killed turn. */
function makeIdleSession(host, label) {
  const sessionId = `${label}-${randomUUID()}`;
  host.spawn({
    sessionId, cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    resumeId: null, role: "worker", browserTesting: false, documentConversion: false,
    capabilities: [], restrictedTools: false, skills: null,
  });
  host.deliverHook(sessionId, { hook_event_name: "SessionStart" });
  if (!host.enqueueStdin(sessionId, "PRIMER_TURN", "system").delivered) throw new Error("primer did not submit");
  quiet(() => host.deliverHook(sessionId, { hook_event_name: "Stop" }));
  return sessionId;
}

try {
  {
    const host = new SeamHost(events);
    const id = makeIdleSession(host, "held");
    const live = host.live.get(id);
    check("setup: idle, lastPrompt set, not killed", host.isBusy(id) === false && live.lastPrompt === "PRIMER_TURN" && live.rateLimitKilledTurn === false);
    check("setup: hold set", host.holdForRateLimit(id) === true && live.rateLimited === true);

    const first = quiet(() => host.resumeAfterRateLimit(id));
    check("(1) first lift reports true", first === true);
    check("(1) first lift unparks", live.rateLimited === false);
    check("(1) first lift wakes with the fixed note", live.lastPrompt === RATE_LIMIT_LIFTED_WAKE_NOTE && host.isBusy(id) === true);

    quiet(() => host.deliverHook(id, { hook_event_name: "Stop" })); // the note's turn ends
    check("(2) setup: idle again after the note's turn", host.isBusy(id) === false);
    const gen = live.submitGeneration;
    const pending = host.getPending(id).length;
    const prompt = live.lastPrompt;
    const second = quiet(() => host.resumeAfterRateLimit(id));
    check("(2) second lift reports false", second === false);
    check("(2) second lift submits nothing (submitGeneration unchanged)", live.submitGeneration === gen);
    check("(2) second lift queues nothing", host.getPending(id).length === pending);
    check("(2) second lift leaves lastPrompt alone, session idle", live.lastPrompt === prompt && host.isBusy(id) === false);
  }
  {
    const host = new SeamHost(events);
    const id = makeIdleSession(host, "never");
    const live = host.live.get(id);
    const gen = live.submitGeneration;
    check("(3) setup: never held", live.rateLimited === false);
    const r = quiet(() => host.resumeAfterRateLimit(id));
    check("(3) never-held lift reports false", r === false);
    check("(3) never-held lift writes nothing", live.submitGeneration === gen && host.getPending(id).length === 0 && host.isBusy(id) === false);
  }
  {
    // (3b) never held AND busy: an ordinary in-flight turn must not get a second turn on top of it.
    const host = new SeamHost(events);
    const sessionId = `busy-${randomUUID()}`;
    host.spawn({
      sessionId, cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
      resumeId: null, role: "worker", browserTesting: false, documentConversion: false,
      capabilities: [], restrictedTools: false, skills: null,
    });
    host.deliverHook(sessionId, { hook_event_name: "SessionStart" });
    if (!host.enqueueStdin(sessionId, "ORDINARY_TURN", "system").delivered) throw new Error("busy turn did not submit");
    const live = host.live.get(sessionId);
    check("(3b) setup: never held and busy", live.rateLimited === false && host.isBusy(sessionId) === true);
    const gen = live.submitGeneration;
    const r = quiet(() => host.resumeAfterRateLimit(sessionId));
    check("(3b) never-held busy lift reports false", r === false);
    check("(3b) no second turn: submitGeneration unchanged, still busy, nothing queued", live.submitGeneration === gen && host.isBusy(sessionId) === true && host.getPending(sessionId).length === 0);
  }
  {
    const host = new SeamHost(events);
    const id = makeIdleSession(host, "queued");
    const live = host.live.get(id);
    live.pending.push({ text: "QUEUED", kind: "agent" }); // a not-held session's own queue must survive a no-op lift untouched
    const before = live.pending.slice();
    const r = quiet(() => host.resumeAfterRateLimit(id));
    check("(4) not-held lift with a queue reports false and leaves the queue as-is", r === false && live.pending.length === before.length && live.pending[0] === before[0]);
  }
  // (5) the watcher records a resume (event + resume stamp) only when the lift actually lifted a hold.
  for (const held of [true, false]) {
    const T0 = new Date("2030-01-01T00:00:00.000Z");
    const dbFile = path.join(os.tmpdir(), `loom-rl-notheld-${process.pid}-${held}.db`);
    const db = new Db(dbFile);
    try {
      db.insertProject({ id: "p", name: "P", repoPath: "p", vaultPath: "p", config: {}, createdAt: T0.toISOString(), archivedAt: null });
      db.insertAgent({ id: "t", projectId: "p", name: "t", startupPrompt: "x", position: 0 });
      const host = new SeamHost(events);
      const id = makeIdleSession(host, held ? "wheld" : "wunheld");
      db.insertSession({
        id, projectId: "p", agentId: "t", engineSessionId: null, title: null, cwd: "/x",
        processState: "live", resumability: "unknown", busy: false, createdAt: T0.toISOString(), lastActivity: T0.toISOString(), lastError: null,
      });
      const rl = resolveConfig(undefined, undefined).platform.rateLimit;
      quiet(() => { clearClaudeRateLimit(); recordClaudeRateLimit(undefined, T0); handleRateLimitedCap({ db, pty: host, usageStatus: { getStatus: () => undefined } }, id, { detector: "stop_failure", resetsAtSeconds: Math.floor(T0.getTime() / 1000) + 3600 }, rl, T0); });
      host.live.get(id).rateLimited = held; // held: a real park; unheld: the Live was already lifted before the watcher's tick
      const parked = db.getSession(id);
      const afterReset = new Date(new Date(parked.rateLimitedUntil).getTime() + 1000);
      quiet(() => new RateLimitWatcher({ db, pty: host }).tick(afterReset));
      const resumedEvents = db.listOrchestrationEventsBounded({ kind: ["rate_limit_resumed"], sessionId: id, limit: 10, offset: 0 }).items;
      check(`(5) held=${held}: the park is nulled either way`, db.getSession(id).rateLimitedUntil === null);
      check(`(5) held=${held}: rate_limit_resumed ${held ? "recorded once" : "NOT recorded"}`, resumedEvents.length === (held ? 1 : 0));
      const latchEvents = db.listOrchestrationEventsBounded({ kind: ["usage_latch_cleared"], sessionId: id, limit: 10, offset: 0 }).items;
      check(`(5) held=${held}: usage_latch_cleared{watcher} recorded once either way (the latch clear is independent of the lift)`, latchEvents.length === 1 && latchEvents[0]?.detail?.actor === "watcher");
    } finally {
      try { db.close(); } catch { /* ignore */ }
      for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(dbFile + ext, { force: true }); } catch { /* ignore */ } }
    }
  }
} finally {
  cleanupPathSync(tmpHome);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a lift on a session that is not held is a no-op."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

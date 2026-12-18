import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A session that was rate-limit-parked when the daemon went down is resumed at boot with a FRESH Live:
// lastPrompt is null (resume passes no startupPrompt) and rateLimited is seeded true from the surviving DB park (held).
// RateLimitWatcher then resumes it at the reset: resumeAfterRateLimit had no turn to replay, did nothing,
// and returned true; the watcher recorded a resume, saw the session idle next tick, and marked the episode
// recovered with nothing running. Fix: with no lastPrompt (and not busy) resumeAfterRateLimit sends a fixed,
// specific continuation note (kind "warning") through enqueueStdin.
//
// Hermetic: a REAL PtyHost over the shared seam fixture (fake pty, no claude), plus for part 5 a REAL Db and
// REAL RateLimitWatcher driving that host. No daemon, no network.
//
// Proves:
//   1. a resumed session has lastPrompt === null (the premise itself, not a doc comment's word for it), and
//      resumeAfterRateLimit submits the fixed note: busy becomes true, lastPrompt is the note, kind warning.
//   2. control: a session WITH a lastPrompt still replays that prompt verbatim, no note.
//   3. busy guard: a busy session gets neither a replay nor a note.
//   4. stopping and drainHeld: the note is held in pending, never written into the dying/held pty.
//   5. watcher end-to-end: first tick resumes, the session is then busy, and no rate_limit_recovered event is
//      recorded until it ends the turn.
// Run: 1) build, 2) node test/resume-after-rate-limit-null-lastprompt.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-rl-nolp-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { PtyHost, RATE_LIMIT_NO_REPLAY_NOTE } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");
const { handleRateLimitedCap } = await import("../dist/orchestration/rate-limit-cap.js");
const { clearClaudeRateLimit } = await import("../dist/orchestration/usage-awareness.js");
const { resolveConfig } = await import("@loom/shared");

class SeamHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.capture = []; }
  createPty(opts) {
    this.capture.push(opts);
    return { ...super.createPty(opts), pid: 4242 + this.capture.length };
  }
}
const noopEvents = { onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} };
const cwd = path.join(tmpHome, "cwd");
fs.mkdirSync(cwd, { recursive: true });

/** A session as boot-resume brings it back: resumeId set, NO startupPrompt, SessionStart delivered. */
function makeResumedSession(host, label) {
  const sessionId = `${label}-${randomUUID()}`;
  host.spawn({
    sessionId, cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    resumeId: `engine-${label}`, role: "worker", browserTesting: false, documentConversion: false,
    capabilities: [], restrictedTools: false, skills: null,
  });
  host.deliverHook(sessionId, { hook_event_name: "SessionStart" });
  host.holdForRateLimit(sessionId); // a boot-resumed parked session is born held (the spawn seed); a lift only acts on a held Live
  return sessionId;
}
function makeParkedWithPrompt(host, label) {
  const sessionId = `${label}-${randomUUID()}`;
  host.spawn({
    sessionId, cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    resumeId: null, role: "worker", browserTesting: false, documentConversion: false,
    capabilities: [], restrictedTools: false, skills: null,
  });
  host.deliverHook(sessionId, { hook_event_name: "SessionStart" });
  if (!host.enqueueStdin(sessionId, "PRIMER_TURN", "system").delivered) throw new Error("primer did not submit");
  host.deliverHook(sessionId, { hook_event_name: "StopFailure", error: "rate_limit" });
  return sessionId;
}

const quiet = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };

try {
  // ===================== (1) resumed session: lastPrompt null -> the note =====================
  {
    const host = new SeamHost(noopEvents);
    const id = makeResumedSession(host, "resumed");
    const live = host.live.get(id);
    check("(1) premise: a resumed Live has lastPrompt === null", live.lastPrompt === null);
    check("(1) premise: a resumed Live is held (rateLimited) and not busy", live.rateLimited === true && host.isBusy(id) === false);
    const genBefore = live.submitGeneration;
    const resumed = quiet(() => host.resumeAfterRateLimit(id));
    check("(1) resumeAfterRateLimit reports success", resumed === true);
    check("(1) the note was submitted: submitGeneration bumped", live.submitGeneration === genBefore + 1);
    check("(1) the note was submitted: busy re-armed", host.isBusy(id) === true);
    check("(1) lastPrompt is the fixed note", live.lastPrompt === RATE_LIMIT_NO_REPLAY_NOTE);
    check("(1) kind is warning", live.lastPromptKind === "warning");
    check("(1) the note is specific (limit reset, restart, turn not replayed, re-read + continue, already-complete case)",
      /usage limit has reset/.test(RATE_LIMIT_NO_REPLAY_NOTE) && /daemon restarted/.test(RATE_LIMIT_NO_REPLAY_NOTE)
      && /NOT replayed/.test(RATE_LIMIT_NO_REPLAY_NOTE) && /continue that work/.test(RATE_LIMIT_NO_REPLAY_NOTE)
      && /already complete/.test(RATE_LIMIT_NO_REPLAY_NOTE));
  }

  // ===================== (2) control: a real lastPrompt still replays verbatim =====================
  {
    const host = new SeamHost(noopEvents);
    const id = makeParkedWithPrompt(host, "withprompt");
    const live = host.live.get(id);
    quiet(() => host.resumeAfterRateLimit(id));
    check("(2) control: lastPrompt replayed verbatim, not replaced by the note", live.lastPrompt === "PRIMER_TURN");
    check("(2) control: busy re-armed", host.isBusy(id) === true);
  }

  // ===================== (3) busy guard =====================
  {
    const host = new SeamHost(noopEvents);
    const id = makeResumedSession(host, "busy");
    host.live.get(id).rateLimited = false; // release the seed hold just long enough for an ordinary turn to submit, then hold it again
    if (!host.enqueueStdin(id, "ORDINARY_TURN", "system").delivered) throw new Error("setup turn did not submit");
    host.holdForRateLimit(id);
    const live = host.live.get(id);
    const genBefore = live.submitGeneration;
    quiet(() => host.resumeAfterRateLimit(id));
    check("(3) busy: no note submitted (submitGeneration unchanged)", live.submitGeneration === genBefore);
    check("(3) busy: nothing queued", host.getPending(id).length === 0);
    check("(3) busy: lastPrompt untouched", live.lastPrompt === "ORDINARY_TURN");
  }

  // (3b) busy with a still-null lastPrompt (only reachable by forcing the flag): the else-if's own busy guard.
  {
    const host = new SeamHost(noopEvents);
    const id = makeResumedSession(host, "busynull");
    const live = host.live.get(id);
    live.busy = true;
    const genBefore = live.submitGeneration;
    quiet(() => host.resumeAfterRateLimit(id));
    check("(3b) busy + null lastPrompt: no note submitted", live.submitGeneration === genBefore && live.lastPrompt === null);
    check("(3b) busy + null lastPrompt: nothing queued", host.getPending(id).length === 0);
  }

  // ===================== (4) stopping / drainHeld hold the note =====================
  {
    const host = new SeamHost(noopEvents);
    const id = makeResumedSession(host, "stopping");
    host.stop(id, "graceful");
    quiet(() => host.resumeAfterRateLimit(id));
    check("(4) stopping: busy stays false", host.isBusy(id) === false);
    check("(4) stopping: the note is held in pending", host.getPending(id).includes(RATE_LIMIT_NO_REPLAY_NOTE));
  }
  {
    const host = new SeamHost(noopEvents);
    const id = makeResumedSession(host, "drainheld");
    host.holdDrain(id);
    quiet(() => host.resumeAfterRateLimit(id));
    check("(4) drainHeld: busy stays false", host.isBusy(id) === false);
    check("(4) drainHeld: the note is held in pending", host.getPending(id).includes(RATE_LIMIT_NO_REPLAY_NOTE));
    host.releaseDrain(id);
  }

  // ===================== (5) watcher end-to-end =====================
  {
    const T0 = new Date("2030-01-01T00:00:00.000Z");
    const dbFile = path.join(os.tmpdir(), `loom-rl-nolp-${process.pid}.db`);
    const db = new Db(dbFile);
    try {
      db.insertProject({ id: "p", name: "P", repoPath: "p", vaultPath: "p", config: {}, createdAt: T0.toISOString(), archivedAt: null });
      db.insertAgent({ id: "t", projectId: "p", name: "t", startupPrompt: "x", position: 0 });
      const host = new SeamHost({ ...noopEvents, onBusy: (sid, busy) => db.setBusy(sid, busy) });
      const id = makeResumedSession(host, "watch");
      db.insertSession({
        id, projectId: "p", agentId: "t", engineSessionId: null, title: null, cwd: "/x",
        processState: "live", resumability: "unknown", busy: false, createdAt: T0.toISOString(), lastActivity: T0.toISOString(), lastError: null,
      });
      // The DB park survives the restart (onExit never ran); the fresh Live is born held from it (the spawn seed; makeResumedSession holds it).
      const rl = resolveConfig(undefined, undefined).platform.rateLimit;
      const deps = { db, pty: host, usageStatus: { getStatus: () => undefined } };
      quiet(() => { clearClaudeRateLimit(); handleRateLimitedCap(deps, id, { detector: "stop_failure", resetsAtSeconds: Math.floor(T0.getTime() / 1000) + 3600 }, rl, T0); });
      const parked = db.getSession(id);
      check("(5) setup: DB park armed, in-memory Live held (seeded)", parked.rateLimitedUntil != null && parked.rateLimitDeadline != null && host.live.get(id).rateLimited === true);
      const watcher = new RateLimitWatcher({ db, pty: host });
      const afterReset = new Date(new Date(parked.rateLimitedUntil).getTime() + 1000);
      quiet(() => watcher.tick(afterReset));
      check("(5) first tick resumed the park", db.getSession(id).rateLimitedUntil === null);
      check("(5) the resumed session is now busy with the note", host.isBusy(id) === true && db.getSession(id).busy === true);
      quiet(() => watcher.tick(new Date(afterReset.getTime() + 60_000)));
      const recovered = db.listOrchestrationEventsBounded({ kind: ["rate_limit_recovered"], sessionId: id, limit: 10, offset: 0 }).items;
      check("(5) next tick: episode NOT marked recovered while the note's turn runs", recovered.length === 0);
      check("(5) next tick: deadline still armed (episode continues)", db.getSession(id).rateLimitDeadline != null);
    } finally {
      try { db.close(); } catch { /* ignore */ }
      for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(dbFile + ext, { force: true }); } catch { /* ignore */ } }
    }
  }
} finally {
  cleanupPathSync(tmpHome);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a parked session resumed after a restart (no lastPrompt) now gets a fixed continuation note instead of a silent no-op, and is not marked recovered while that turn runs."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

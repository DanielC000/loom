import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A session that was RATE-LIMIT-PARKED when `daemon_restart` ran: its non-durable pending was captured into the
// restart intent, but resumeFleetOnBoot skipped it (`continue` before replayPending) and nothing ever read it —
// silently lost. Fix: the entries are stashed on the resumed Live and replayed by resumeAfterRateLimit (watcher or
// either human clear route), AFTER its own lastPrompt replay / no-lastPrompt note.
//
// Hermetic: the REAL SessionService.resumeFleetOnBoot, a REAL PtyHost over the seam fixture (fake pty, no claude),
// a REAL Db and a REAL RateLimitWatcher. No daemon, no network.
//
// Proves:
//   1. boot: a parked session's pending is NOT enqueued (nothing queued, nothing submitted, not busy) — a
//      boot-resumed Live is not rateLimited, so enqueueing would drain into the capped account.
//   2. watcher tick past the reset: the note goes out FIRST, then the carried entries drain in order, kind "agent",
//      with their mintedAt wall clock restored; the stash is consumed (a second resume replays nothing).
//   3. control: an UNPARKED session still replays at boot.
//   4. stop before the park clears: nothing replays, and a fresh Live later never inherits the stale stash.
//   5. a direct resumeAfterRateLimit (the human clear routes' call) replays too.
//   6. the REQUESTER's parked branch stashes too.
//   7. a bail leaves the stash in place for the human clear that follows it.
// Run: 1) build, 2) node test/restart-parked-pending-replay.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-rpp-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { PtyHost, RATE_LIMIT_NO_REPLAY_NOTE } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");
const { bailRateLimitEpisode } = await import("../dist/orchestration/rate-limit-bail.js");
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
// isRateLimitParkedAtStart is wired like index.ts does (the real Db, read lazily: `db` is built below): a boot-resumed parked Live starts held.
const noopEvents = { onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {}, isRateLimitParkedAtStart: (id) => db.isRateLimitParked(id) };
const quiet = (fn) => { const l = console.log; const w = console.warn; console.log = () => {}; console.warn = () => {}; try { return fn(); } finally { console.log = l; console.warn = w; } };
const cwd = path.join(tmpHome, "cwd");
fs.mkdirSync(cwd, { recursive: true });
const now = new Date().toISOString();

const host = new SeamHost({ ...noopEvents });
const db = new Db();
// The SessionService's pty: delegate to the real host for every session, plus the two members the boot path needs.
const pty = {
  isAlive: () => false, // resumed rows read as not-live so resume()'s already-live short-circuit falls through
  isComposerDirty: () => false,
  waitForMcpSeen: () => Promise.resolve(true),
  enqueueStdin: (id, ...a) => host.enqueueStdin(id, ...a),
  getPending: (id) => host.getPending(id),
  stashParkedRestartPending: (id, entries) => host.stashParkedRestartPending(id, entries),
};
const sessions = new SessionService(db, pty, new OrchestrationControl());

const P = "rpp-proj"; const AG = "rpp-agent";
db.insertProject({ id: P, name: P, repoPath: "/tmp/rpp", vaultPath: "/tmp/rpp", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: AG, projectId: P, name: "t", startupPrompt: "", position: 0 });
const rl = resolveConfig(undefined, undefined).platform.rateLimit;
const resetSec = Math.floor(Date.now() / 1000) + 3600;
// Only p1 resets at the tick below; every other park resets later, so the watcher tick cannot consume their stashes.
const mkSession = (label, { parked, resetsAtSeconds = resetSec + 7200 } = {}) => {
  const id = `${label}-${randomUUID()}`;
  db.insertSession({
    id, projectId: P, agentId: AG, engineSessionId: `eng-${id}`, title: null, cwd: os.tmpdir(), processState: "live",
    resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: null, parentSessionId: null,
  });
  if (parked) quiet(() => { clearClaudeRateLimit(); handleRateLimitedCap({ db, pty: host, usageStatus: { getStatus: () => undefined } }, id, { detector: "stop_failure", resetsAtSeconds }, rl, new Date()); });
  return id;
};
/** What boot's resumeOne does: a fresh Live (resumeId, no startupPrompt). NOT yet ready, like a real boot-resume. */
const spawnResumed = (id) => {
  host.spawn({
    sessionId: id, cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
    resumeId: `engine-${id}`, role: undefined, browserTesting: false, documentConversion: false,
    capabilities: [], restrictedTools: false, skills: null,
  });
  return true;
};
const ready = (id) => host.deliverHook(id, { hook_event_name: "SessionStart" });
const afterReset = (id) => new Date(new Date(db.getSession(id).rateLimitedUntil).getTime() + 1000);
const boot = (intent) => quiet(() => sessions.resumeFleetOnBoot(intent, { resumeOne: spawnResumed, deployStaleness: CLEAN_STALENESS }));

try {
  // A requester that is NOT parked and not under test: the intent needs one real session as managerSessionId.
  const req = mkSession("req");
  const p1 = mkSession("parked1", { parked: true, resetsAtSeconds: resetSec });
  const ctl = mkSession("control");
  const p3 = mkSession("parked3", { parked: true });
  const p5 = mkSession("parked5", { parked: true });
  const p7 = mkSession("parked7", { parked: true });
  const M1 = "carried one"; const M2 = "carried two"; const MINTED = 1_700_000_000_000;
  const intent = {
    reason: "deploy", managerSessionId: req, requestedAt: now,
    resume: [req, p1, ctl, p3, p5, p7].map((sessionId) => ({ sessionId, role: null, parentSessionId: null })),
    pending: { [p1]: [M1, M2], [ctl]: ["control entry"], [p3]: ["stale entry"], [p5]: ["rest entry"], [p7]: ["bail entry"] },
    pendingMintedAt: { [p1]: { 1: MINTED } },
  };

  // ===================== (1) boot honours the park: nothing enqueued, nothing submitted =====================
  const result = boot(intent);
  const l1 = host.live.get(p1);
  check("(1) premise: the parked session was resumed and reported skippedParked", result.resumed.includes(p1) && result.skippedParked.includes(p1));
  check("(1) premise: it is a fresh Live (no lastPrompt, not busy) that starts HELD (rateLimited seeded true from the DB park)", l1.lastPrompt === null && l1.rateLimited === true && host.isBusy(p1) === false);
  check("(1) nothing is queued for it at boot (replay would drain into the capped account)", host.getPending(p1).length === 0);
  check("(1) the intent's entries are held on the Live instead", Array.isArray(l1.parkedRestartPending) && l1.parkedRestartPending.length === 2);

  // ===================== (3) control: an unparked session replays at boot =====================
  check("(3) control: the unparked session's entry is replayed at boot (queued, ready-gated)", host.getPending(ctl).includes("control entry"));
  check("(3) control: nothing is stashed on it", host.live.get(ctl).parkedRestartPending === undefined);

  // ===================== (2) the watcher resumes the park: note first, then the carried entries =====================
  ready(p1);
  const watcher = new RateLimitWatcher({ db, pty: host });
  quiet(() => watcher.tick(afterReset(p1)));
  check("(2) the park cleared", db.getSession(p1).rateLimitedUntil === null);
  check("(2) the continuation note went out first (it is the submitted turn)", l1.lastPrompt === RATE_LIMIT_NO_REPLAY_NOTE && host.isBusy(p1) === true);
  const q = host.getPending(p1);
  check("(2) the carried entries are queued behind it, in order", q.length === 2 && q[0] === M1 && q[1] === M2);
  const ent = host.getPendingEntries(p1);
  check("(2) replayed as kind agent, like replayPending", ent.every((e) => e.kind === "agent"));
  check("(2) mintedAtWallClock restored on the entry that carried it, absent on the other", ent[1].mintedAtWallClock === MINTED && ent[0].mintedAtWallClock === undefined);
  check("(2) the stash is consumed", l1.parkedRestartPending === undefined);
  quiet(() => host.resumeAfterRateLimit(p1));
  check("(2) a second resume replays nothing more", host.getPending(p1).length === 2);

  // ===================== (4) stopped before the park clears =====================
  const l3 = host.live.get(p3);
  check("(4) premise: p3 holds a stash", l3.parkedRestartPending?.length === 1);
  quiet(() => host.stop(p3, "graceful"));
  check("(4) stop drops the stash", l3.parkedRestartPending === undefined);
  quiet(() => host.resumeAfterRateLimit(p3));
  check("(4) a resume after the stop replays nothing", !host.getPending(p3).includes("stale entry"));
  // A fresh Live for the same session id never inherits it either.
  spawnResumed(p3); ready(p3);
  quiet(() => host.resumeAfterRateLimit(p3));
  check("(4) a later fresh Live for the same id gets no stale entry", !host.getPending(p3).includes("stale entry") && host.live.get(p3).parkedRestartPending === undefined);

  // ===================== (5) the human clear routes call resumeAfterRateLimit directly =====================
  ready(p5);
  check("(5) premise: p5 holds a stash", host.live.get(p5).parkedRestartPending?.length === 1);
  quiet(() => host.resumeAfterRateLimit(p5));
  check("(5) a direct resumeAfterRateLimit replays it behind the note", host.live.get(p5).lastPrompt === RATE_LIMIT_NO_REPLAY_NOTE && host.getPending(p5)[0] === "rest entry");

  // ===================== (7) a bail leaves the stash for the human clear that follows =====================
  ready(p7);
  quiet(() => bailRateLimitEpisode(db, host, p7, "usage limit not cleared — auto-resume abandoned", { reason: "watcher_deadline" }));
  check("(7) a bail does not consume the stash", host.live.get(p7).parkedRestartPending?.length === 1 && host.getPending(p7).length === 0);
  quiet(() => host.resumeAfterRateLimit(p7));
  check("(7) the human clear after the bail replays it", host.getPending(p7)[0] === "bail entry");

  // ===================== (6) the REQUESTER's parked branch =====================
  const rq = mkSession("reqparked", { parked: true });
  const rqResult = boot({
    reason: "deploy", managerSessionId: rq, requestedAt: now,
    resume: [{ sessionId: rq, role: null, parentSessionId: null }],
    pending: { [rq]: ["requester entry"] },
  });
  const lrq = host.live.get(rq);
  check("(6) premise: the parked requester is reported skippedParked", rqResult.skippedParked.includes(rq));
  check("(6) the parked requester's entry is stashed, not enqueued", lrq.parkedRestartPending?.length === 1 && host.getPending(rq).length === 0);
  ready(rq);
  quiet(() => host.resumeAfterRateLimit(rq));
  check("(6) and replayed on resume", host.getPending(rq)[0] === "requester entry");

  // ===================== (8a) the submit(lastPrompt) branch is followed by the stash =====================
  {
    const id = `withprompt-${randomUUID()}`;
    host.spawn({
      sessionId: id, cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
      resumeId: null, role: undefined, browserTesting: false, documentConversion: false, capabilities: [], restrictedTools: false, skills: null,
    });
    ready(id);
    if (!host.enqueueStdin(id, "PRIMER_TURN", "system").delivered) throw new Error("primer did not submit");
    host.deliverHook(id, { hook_event_name: "StopFailure", error: "rate_limit" });
    host.stashParkedRestartPending(id, [{ text: "after-replay 1" }, { text: "after-replay 2" }]);
    quiet(() => host.resumeAfterRateLimit(id));
    check("(8a) the killed turn is replayed via submit (lastPrompt kept, busy), no note", host.live.get(id).lastPrompt === "PRIMER_TURN" && host.isBusy(id) === true);
    check("(8a) the stash is queued behind it, in order", JSON.stringify(host.getPending(id)) === JSON.stringify(["after-replay 1", "after-replay 2"]));
  }

  // ===================== (8b/8c) newer pending drains AFTER the stash; bail -> snapshot -> boot keeps it =====================
  const pb = mkSession("parkedB", { parked: true });
  const intentB = {
    reason: "deploy", managerSessionId: req, requestedAt: now,
    resume: [req, pb].map((sessionId) => ({ sessionId, role: null, parentSessionId: null })),
    pending: { [pb]: ["old 1", "old 2"] }, pendingMintedAt: { [pb]: { 1: MINTED } },
  };
  boot(intentB);
  ready(pb);
  const lb = host.live.get(pb);
  lb.rateLimited = true; // the pty's own park flag (a real park sets it); lets a NEWER entry queue instead of draining
  host.enqueueStdin(pb, "newer than the stash", "system");
  check("(8b) premise: the newer entry is held in pending, the stash is separate", host.getPending(pb).length === 1 && lb.parkedRestartPending?.length === 2);
  // (8c) bail (no flag change) -> a daemon_restart snapshot -> the next boot
  quiet(() => bailRateLimitEpisode(db, host, pb, "abandoned", { reason: "watcher_deadline" }));
  const snap = host.getPersistablePendingSnapshot(pb);
  check("(8c) the snapshot carries the stash AHEAD of pending", JSON.stringify(snap.texts) === JSON.stringify(["old 1", "old 2", "newer than the stash"]));
  check("(8c) the snapshot keeps mintedAt aligned to the stash entry's new index", snap.mintedAt[1] === MINTED && snap.mintedAt[0] === undefined);
  const pbParked = mkSession("parkedB2", { parked: true });
  boot({
    reason: "deploy", managerSessionId: req, requestedAt: now,
    resume: [req, pbParked].map((sessionId) => ({ sessionId, role: null, parentSessionId: null })),
    pending: { [pbParked]: snap.texts }, pendingMintedAt: { [pbParked]: snap.mintedAt },
  });
  check("(8c) the second boot stashes every snapshotted entry again", host.live.get(pbParked).parkedRestartPending?.length === 3);
  quiet(() => host.resumeAfterRateLimit(pb)); // lb is still held (rateLimited true from the park above): the lift unparks it
  check("(8b) after the resume the stash drains BEFORE the entry that arrived during the park",
    JSON.stringify(host.getPending(pb)) === JSON.stringify(["old 1", "old 2", "newer than the stash"]));

  // ===================== (8d) a recycle carries the stash, ahead of the flushed pending =====================
  {
    const oldId = mkSession("recycleOld", { parked: true });
    const newId = mkSession("recycleNew");
    boot({
      reason: "deploy", managerSessionId: req, requestedAt: now,
      resume: [req, oldId].map((sessionId) => ({ sessionId, role: null, parentSessionId: null })),
      pending: { [oldId]: ["carry 1", "carry 2"] },
    });
    ready(oldId);
    host.live.get(oldId).rateLimited = true;
    host.enqueueStdin(oldId, "carry newer", "system");
    spawnResumed(newId);
    const flushed = host.flushPending(oldId);
    check("(8d) flushPending hands the stash back first, as agent-kind system entries",
      flushed.map((m) => m.text).join("|") === "carry 1|carry 2|carry newer" && flushed.slice(0, 2).every((m) => m.kind === "agent" && m.source === "system"));
    check("(8d) flushing consumes the stash", host.live.get(oldId).parkedRestartPending === undefined);
    quiet(() => sessions.carryPendingToSuccessor(oldId, newId, flushed, []));
    check("(8d) the successor receives them in order", JSON.stringify(host.getPending(newId)) === JSON.stringify(["carry 1", "carry 2", "carry newer"]));
  }

  // ===================== (8f) a throwing replay never loses the entries that queued during the park =====================
  {
    const id = `throwing-${randomUUID()}`;
    host.spawn({
      sessionId: id, cwd, permission: { allow: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 },
      resumeId: null, role: undefined, browserTesting: false, documentConversion: false, capabilities: [], restrictedTools: false, skills: null,
    });
    ready(id);
    host.enqueueStdin(id, "PRIMER_TURN", "system");
    host.deliverHook(id, { hook_event_name: "StopFailure", error: "rate_limit" }); // parked: drain suppressed, lastPrompt set
    host.stashParkedRestartPending(id, [{ text: "stash a" }]);
    host.enqueueStdin(id, "queued during the park", "system");
    check("(8f) premise: the newer entry is held", host.getPending(id).length === 1);
    host.submit = () => { throw new Error("boom: the replay submit failed"); }; // instance override; the class is untouched
    let threw = false;
    try { quiet(() => host.resumeAfterRateLimit(id)); } catch { threw = true; }
    delete host.submit;
    check("(8f) premise: the replay did throw", threw);
    check("(8f) the newer entry was restored, not lost", host.getPending(id).includes("queued during the park"));
  }

  // ===================== (8e) the exit-site clear, with stop() out of the picture =====================
  {
    const id = mkSession("exiting", { parked: true });
    boot({
      reason: "deploy", managerSessionId: req, requestedAt: now,
      resume: [req, id].map((sessionId) => ({ sessionId, role: null, parentSessionId: null })),
      pending: { [id]: ["dies with the pty"] },
    });
    const l = host.live.get(id);
    check("(8e) premise: stashed on a live pty", l.alive === true && l.parkedRestartPending?.length === 1);
    quiet(() => l.pty.kill()); // the fake pty's exit callback: the real onExit cleanup, never stop()
    check("(8e) the pty's exit cleared the stash", l.alive === false && l.parkedRestartPending === undefined);
  }
} finally {
  try { db.close(); } catch { /* ignore */ }
  cleanupPathSync(tmpHome);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a parked session's restart-carried pending is held through the boot and replayed after its resume."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);

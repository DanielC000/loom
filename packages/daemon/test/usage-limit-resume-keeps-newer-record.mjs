// Usage-limit RESUME compare-and-clear (card 0c871994). A session's own watcher resume must not wipe the
// GLOBAL usage record when another session has since recorded a LATER reset (e.g. a weekly cap after A's
// 5h park) or a newer no-reset hit — otherwise the spawn gate opens into a still-capped account.
// Hermetic and deterministic: stub pty + temp Db, the clock is the injected `now` (tick(now) and
// recordClaudeRateLimit(reset, now)); no sleeps, no daemon, no claude.
//   S1 A parked on a 5h reset, B records a later (weekly) reset, A resumes → record SURVIVES, gate stays shut,
//      no usage_latch_cleared event.
//   S2 B hits with NO reset after A's cap (A's record has no reset) → survives (newer hit).
//   S3 positive control: A's own record, reset passed → cleared + event.
//   S4 slack boundary: hit just INSIDE OWN_HIT_SLACK_MS of A's cap → A's own, cleared; just OUTSIDE → kept.
//   S5 fail closed: unparseable fields, unknown park instant, corrupt file → kept.
//   S6 pure helper reasons + the reset == now boundary.
// RUN: node test/usage-limit-resume-keeps-newer-record.mjs   (needs the daemon built: ../dist/*)
import "./_guard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// @decision 0ee30648 — set LOOM_HOME BEFORE any dist import (paths.ts freezes it at import).
process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-ulrk-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");
const {
  recordClaudeRateLimit, clearClaudeRateLimit, readClaudeUsageState, isLikelyNearClaudeUsageLimit,
  clearClaudeRateLimitIfResolved, OWN_HIT_SLACK_MS,
} = await import("../dist/orchestration/usage-awareness.js");
const STATE_PATH = path.join(process.env.LOOM_HOME, "tmp", "claude-usage.json");

const T0 = new Date("2030-01-01T00:00:00.000Z");
const at = (ms) => new Date(T0.getTime() + ms);
const sec = (d) => Math.floor(d.getTime() / 1000);
const H = 60 * 60_000;

function makeEnv() {
  const dbFile = path.join(os.tmpdir(), `loom-ulrk-${process.pid}-${Math.random().toString(36).slice(2, 8)}.db`);
  const db = new Db(dbFile);
  db.insertProject({ id: "p", name: "P", repoPath: "p", vaultPath: "p", config: {}, createdAt: T0.toISOString(), archivedAt: null });
  db.insertAgent({ id: "t", projectId: "p", name: "t", startupPrompt: "x", position: 0 });
  const resumed = [];
  const alive = new Set();
  const pty = { isAlive: (id) => alive.has(id), resumeAfterRateLimit: (id) => { resumed.push(id); return true; } };
  return { dbFile, db, resumed, alive, watcher: new RateLimitWatcher({ db, pty }) };
}
function cleanupEnv(e) {
  try { e.db.close(); } catch { /* ignore */ }
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(e.dbFile + ext, { force: true }); } catch { /* ignore */ } }
}
// A parked on a 5h cap: park due 5h + 10s after the cap; breaker lastCapAt = the cap instant (as production writes it).
function seedParked(e, id, capAt) {
  const until = new Date(capAt.getTime() + 5 * H + 10_000).toISOString();
  e.db.insertSession({
    id, projectId: "p", agentId: "t", engineSessionId: null, title: null, cwd: "/x",
    processState: "live", resumability: "unknown", busy: false, createdAt: T0.toISOString(), lastActivity: T0.toISOString(), lastError: null,
  });
  e.db.setRateLimitedUntil(id, until, null);
  e.db.armRateLimitDeadline(id, new Date(capAt.getTime() + 6 * H).toISOString(), until, 30 * 60_000);
  e.db.setRateLimitLoopBreakerState(id, capAt.toISOString(), 0);
  e.alive.add(id);
  return until;
}
const latchEvents = (e, id) => e.db.listOrchestrationEventsBounded({ kind: ["usage_latch_cleared"], sessionId: id, limit: 10, offset: 0 }).total;
const logs = [];
const origLog = console.log;
function captureLogs(fn) { console.log = (...a) => { logs.push(a.join(" ")); }; try { fn(); } finally { console.log = origLog; } }

// ---- S1: the card's scenario ----
{
  clearClaudeRateLimit();
  const e = makeEnv();
  seedParked(e, "A", T0);
  recordClaudeRateLimit(sec(at(5 * H + 10_000)), T0);                 // A's own 5h reset
  const weekly = at(5 * H + 60 * 60_000 + 6 * 24 * H);               // B: weekly reset, well in the future
  recordClaudeRateLimit(sec(weekly), at(2 * H));                      // B records the later reset
  const resumeNow = at(5 * H + 20_000);                               // A's park is due
  logs.length = 0;
  captureLogs(() => e.watcher.tick(resumeNow));
  check("S1 A was resumed (park cleared, held turn re-submitted)", e.resumed.includes("A") && e.db.getSession("A").rateLimitedUntil === null);
  check("S1 the global record SURVIVES A's resume (B's weekly reset)", fs.existsSync(STATE_PATH) && readClaudeUsageState().lastResetsAt === weekly.toISOString());
  check("S1 the spawn gate stays SHUT (isLikelyNear… true)", isLikelyNearClaudeUsageLimit(resumeNow) === true);
  check("S1 no usage_latch_cleared event (nothing was cleared)", latchEvents(e, "A") === 0);
  check("S1 kept-record log line carries id + reason only", logs.some((l) => l === "[rate-limit-watcher] A kept-usage-record reason=reset-in-future"));
  cleanupEnv(e);
}

// ---- S2: B's no-reset hit after A's cap ----
{
  clearClaudeRateLimit();
  const e = makeEnv();
  seedParked(e, "A", T0);
  recordClaudeRateLimit(undefined, at(3 * H));                        // B hits with no reset; no lastResetsAt in the file
  const resumeNow = at(5 * H + 20_000);
  check("S2 setup: the record has no reset", readClaudeUsageState().lastResetsAt === undefined);
  captureLogs(() => e.watcher.tick(resumeNow));
  check("S2 A resumed", e.resumed.includes("A"));
  check("S2 B's newer no-reset hit SURVIVES", fs.existsSync(STATE_PATH) && readClaudeUsageState().lastRateLimitAt === at(3 * H).toISOString());
  check("S2 no usage_latch_cleared event", latchEvents(e, "A") === 0);
  cleanupEnv(e);
}

// ---- S3: positive control — A's own record, reset passed → cleared + event ----
{
  clearClaudeRateLimit();
  const e = makeEnv();
  seedParked(e, "A", T0);
  recordClaudeRateLimit(sec(at(5 * H + 10_000)), T0);                 // only A's own 5h reset
  captureLogs(() => e.watcher.tick(at(5 * H + 20_000)));
  check("S3 POSITIVE CONTROL: A's own passed-reset record IS cleared", !fs.existsSync(STATE_PATH));
  check("S3 POSITIVE CONTROL: usage_latch_cleared recorded once, actor watcher", latchEvents(e, "A") === 1);
  cleanupEnv(e);
}

// ---- S4: slack boundary (no reset in the record) ----
for (const [label, offset, expectCleared] of [
  ["just INSIDE the slack = A's own hit → cleared", OWN_HIT_SLACK_MS, true],
  ["just OUTSIDE the slack = another session's hit → kept", OWN_HIT_SLACK_MS + 1, false],
]) {
  clearClaudeRateLimit();
  const e = makeEnv();
  seedParked(e, "A", T0);
  recordClaudeRateLimit(undefined, at(offset));
  captureLogs(() => e.watcher.tick(at(5 * H + 20_000)));
  check(`S4 ${label}`, fs.existsSync(STATE_PATH) === !expectCleared);
  cleanupEnv(e);
}

// ---- S5: fail closed ----
function writeState(obj) { fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true }); fs.writeFileSync(STATE_PATH, typeof obj === "string" ? obj : JSON.stringify(obj)); }
const cap = T0.toISOString();
for (const [label, state, parked, reason] of [
  ["unparseable lastResetsAt", { lastRateLimitAt: cap, lastResetsAt: "not-a-date" }, cap, "unparseable"],
  ["unparseable lastRateLimitAt (no reset)", { lastRateLimitAt: "nope" }, cap, "unparseable"],
  ["missing lastRateLimitAt (no reset)", {}, cap, "unparseable"],
  ["unknown park instant (null), no reset", { lastRateLimitAt: cap }, null, "park-instant-unknown"],
  ["unparseable park instant, no reset", { lastRateLimitAt: cap }, "garbage", "park-instant-unknown"],
  ["corrupt file", "{not json", cap, "unparseable"],
  ["non-object JSON", "42", cap, "unparseable"],
]) {
  clearClaudeRateLimit();
  writeState(state);
  const r = clearClaudeRateLimitIfResolved(at(10 * H), parked);
  check(`S5 fail closed — ${label} → kept (${reason})`, r.cleared === false && r.reason === reason && fs.existsSync(STATE_PATH));
}

// ---- S6: pure helper ----
clearClaudeRateLimit();
check("S6 no record → no-op (reason no-record)", JSON.stringify(clearClaudeRateLimitIfResolved(at(0), cap)) === JSON.stringify({ cleared: false, reason: "no-record" }));
writeState({ lastRateLimitAt: cap, lastResetsAt: at(H).toISOString() });
check("S6 reset == now → cleared (reset-passed)", (() => { const r = clearClaudeRateLimitIfResolved(at(H), cap); return r.cleared && r.reason === "reset-passed" && !fs.existsSync(STATE_PATH); })());
writeState({ lastRateLimitAt: cap, lastResetsAt: at(H + 1).toISOString() });
check("S6 reset 1ms after now → kept (reset-in-future)", (() => { const r = clearClaudeRateLimitIfResolved(at(H), cap); return !r.cleared && r.reason === "reset-in-future" && fs.existsSync(STATE_PATH); })());

// ---- S7/S8: COMPOSED — the REAL cap path (handleRateLimitedCap writes lastCapAt AND the record from the
// same injected `now`), then a watcher tick. S1-S5 hand-seed those two writes; this proves the composition.
{
  const { handleRateLimitedCap } = await import("../dist/orchestration/rate-limit-cap.js");
  const cfg = {
    defaultBackoffMs: 5 * H, resetBufferMs: 10_000, deadlineAfterResetMs: 30 * 60_000, deadlineNoResetMs: 6 * H,
    recencyWindowMs: 0, exhaustedThresholdPct: 95,
    loopBreakerMaxRecaps: 3, loopBreakerQuickGapMs: 3 * 60_000, loopBreakerBackoffBaseMs: 30 * 60_000, loopBreakerBackoffCeilingMs: 4 * H,
  };
  const usageStatus = { getStatus: () => undefined };
  const insertLive = (e, id) => {
    e.db.insertSession({
      id, projectId: "p", agentId: "t", engineSessionId: null, title: null, cwd: "/x",
      processState: "live", resumability: "unknown", busy: false, createdAt: T0.toISOString(), lastActivity: T0.toISOString(), lastError: null,
    });
    e.alive.add(id);
  };
  const capPty = (e) => ({ isAlive: (id) => e.alive.has(id), resumeAfterRateLimit: () => true, enqueueStdin: () => {} });
  const cap = (e, id, now) => handleRateLimitedCap({ db: e.db, pty: capPty(e), usageStatus }, id,
    { resetsAtSeconds: undefined, type: undefined, detector: "stop_failure" }, cfg, now);

  // S7 — A alone: its own record is cleared on its own resume, event emitted.
  {
    clearClaudeRateLimit();
    const e = makeEnv();
    insertLive(e, "A");
    cap(e, "A", T0);
    check("S7 setup: the real cap path armed the record AND parked A",
      readClaudeUsageState().lastRateLimitAt === T0.toISOString() && e.db.getSession("A").rateLimitedUntil !== null);
    captureLogs(() => e.watcher.tick(at(5 * H + 1_000)));
    check("S7 A resumed", e.resumed.includes("A"));
    check("S7 A's OWN record (same instant as its cap) IS cleared by its own resume", !fs.existsSync(STATE_PATH));
    check("S7 usage_latch_cleared emitted once", latchEvents(e, "A") === 1);
    cleanupEnv(e);
  }

  // S8 — B caps via the same real path 6s (> OWN_HIT_SLACK_MS) after A, no reset, before A resumes → kept.
  {
    clearClaudeRateLimit();
    const e = makeEnv();
    insertLive(e, "A"); insertLive(e, "B");
    cap(e, "A", T0);
    cap(e, "B", at(OWN_HIT_SLACK_MS + 1_000));
    captureLogs(() => e.watcher.tick(at(5 * H + 1_000)));
    check("S8 A resumed", e.resumed.includes("A"));
    check("S8 B's later cap record SURVIVES A's resume", fs.existsSync(STATE_PATH) && readClaudeUsageState().lastRateLimitAt === at(OWN_HIT_SLACK_MS + 1_000).toISOString());
    check("S8 no usage_latch_cleared for A", latchEvents(e, "A") === 0);
    cleanupEnv(e);
  }
}

// ---- W1: the watcher threads the CONFIGURED recency window into the clear (non-default 12h) ----
// A's reset W passed; B's no-reset hit (T0+1h) was merged under it. At T0+7h+1s the DEFAULT 6h window is over
// (a clear would be wrong under the configured 12h), so only a watcher that passes the resolved window keeps it.
{
  clearClaudeRateLimit();
  const e = makeEnv();
  e.db.setPlatformConfig({ rateLimit: { recencyWindowMs: 12 * H } });
  seedParked(e, "A", T0);
  e.db.clearRateLimitDeadline("A");
  e.db.armRateLimitDeadline("A", at(20 * H).toISOString(), null, 30 * 60_000);         // the give-up deadline must not pre-empt the resume
  recordClaudeRateLimit(sec(at(5 * H + 10_000)), T0);                 // A's own reset (W)
  recordClaudeRateLimit(undefined, at(1 * H));                        // B: no-reset hit merged under W
  const s = readClaudeUsageState();
  check("W1 setup: W kept under B's later no-reset hit", s.lastResetsAt === at(5 * H + 10_000).toISOString() && s.lastRateLimitAt === at(1 * H).toISOString());
  logs.length = 0;
  captureLogs(() => e.watcher.tick(at(7 * H + 1000)));
  check("W1 A resumed", e.resumed.includes("A"));
  check("W1 12h window: B's merged hit SURVIVES at hit+6h01s", fs.existsSync(STATE_PATH) && readClaudeUsageState().lastRateLimitAt === at(1 * H).toISOString());
  check("W1 kept-record log names window-ahead", logs.some((l) => l === "[rate-limit-watcher] A kept-usage-record reason=window-ahead"));
  check("W1 no usage_latch_cleared event", latchEvents(e, "A") === 0);
  cleanupEnv(e);
}

// ---- W2: boundary pins of the window-ahead keep (pure helper) ----
{
  const W = at(5 * H), HIT = at(1 * H), WIN = 6 * H;
  const arm = () => { clearClaudeRateLimit(); recordClaudeRateLimit(sec(W), T0); recordClaudeRateLimit(undefined, HIT); };
  const resumeNow = at(5 * H + 1000); // W passed; HIT + WIN (T0+7h) still ahead
  const capEq = new Date(HIT.getTime() - OWN_HIT_SLACK_MS).toISOString();     // hit == cap + slack
  const capEqMinus1 = new Date(HIT.getTime() - OWN_HIT_SLACK_MS - 1).toISOString(); // hit == cap + slack + 1ms
  arm();
  check("W2 hit == cap + slack is OWN → cleared", clearClaudeRateLimitIfResolved(resumeNow, capEq, WIN).reason === "reset-passed");
  arm();
  const r = clearClaudeRateLimitIfResolved(resumeNow, capEqMinus1, WIN);
  check("W2 hit == cap + slack + 1ms is FOREIGN → kept window-ahead", r.cleared === false && r.reason === "window-ahead");
  const windowEnd = new Date(HIT.getTime() + WIN);
  arm();
  check("W2 hit + window == now → cleared (window over)", clearClaudeRateLimitIfResolved(windowEnd, T0.toISOString(), WIN).reason === "reset-passed");
  arm();
  check("W2 hit + window == now + 1ms → kept", clearClaudeRateLimitIfResolved(new Date(windowEnd.getTime() - 1), T0.toISOString(), WIN).reason === "window-ahead");
}

clearClaudeRateLimit();
try { fs.rmSync(process.env.LOOM_HOME, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

// RateLimitWatcher.tick() per-session isolation (card 73a116a8). One session whose handling throws must not
// abort the pass for the sessions after it: B still resumes and C still bails in the SAME tick, and the bounded
// log line names the session id + the error CLASS only (never the message text).
// A throw BEFORE the park is nulled leaves the session as it was (retried next tick); a throw AFTER the null
// does NOT — the lift (resumeAfterRateLimit) is still attempted (card 2cf9323b; S5 here, rate-limit-lift-after-null-throw.mjs).
// Hermetic: temp LOOM_HOME + temp Db + stub pty; injected clock; no daemon, no claude, no sleeps.
//   S1 A's pty.isAlive throws (A stays parked untouched) -> B resumed, C bailed same tick; next tick A resumes.
//   S2 A's breaker-state read throws inside resume() BEFORE the null -> B resumed, C bailed same tick; A stays
//      parked with NO resume attempted, and the next clean tick resumes it.
//   S5 a throw AFTER the null -> A's park is nulled AND resumeAfterRateLimit was still called for A.
//   S3 log line carries id + class only; the secret in the error message never reaches the log.
//   S4 negative control: a clean pass logs no tick-error line.
// RUN: node test/rate-limit-watcher-per-session-isolation.mjs   (needs the daemon built: ../dist/*)
import "./_guard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-rlpsi-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");

const T0 = new Date("2030-01-01T00:00:00.000Z");
const H = 60 * 60_000;
const NOW = new Date(T0.getTime() + 5 * H + 20_000);
const SECRET = "SECRET-USER-TEXT-do-not-log";

function makeEnv() {
  const dbFile = path.join(os.tmpdir(), `loom-rlpsi-${process.pid}-${Math.random().toString(36).slice(2, 8)}.db`);
  const db = new Db(dbFile);
  db.insertProject({ id: "p", name: "P", repoPath: "p", vaultPath: "p", config: {}, createdAt: T0.toISOString(), archivedAt: null });
  db.insertAgent({ id: "t", projectId: "p", name: "t", startupPrompt: "x", position: 0 });
  const resumed = [];
  const alive = new Set();
  const state = { throwAliveFor: null };
  const pty = {
    isAlive: (id) => { if (id === state.throwAliveFor) throw new TypeError(SECRET); return alive.has(id); },
    resumeAfterRateLimit: (id) => { resumed.push(id); return true; },
  };
  return { dbFile, db, resumed, alive, state, watcher: new RateLimitWatcher({ db, pty }) };
}
function cleanupEnv(e) {
  try { e.db.close(); } catch { /* ignore */ }
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(e.dbFile + ext, { force: true }); } catch { /* ignore */ } }
}
function insert(e, id, busy) {
  e.db.insertSession({
    id, projectId: "p", agentId: "t", engineSessionId: null, title: null, cwd: "/x",
    processState: "live", resumability: "unknown", busy, createdAt: T0.toISOString(), lastActivity: T0.toISOString(), lastError: null,
  });
  e.alive.add(id);
}
// Parked and due (reset passed at NOW).
function seedParkedDue(e, id) {
  insert(e, id, false);
  const until = new Date(T0.getTime() + 5 * H + 10_000).toISOString();
  e.db.setRateLimitedUntil(id, until, null);
  e.db.armRateLimitDeadline(id, new Date(T0.getTime() + 6 * H).toISOString(), until, 30 * 60_000);
  e.db.setRateLimitLoopBreakerState(id, T0.toISOString(), 0);
}
// Recovering (park cleared), busy, deadline already passed -> bail.
function seedHung(e, id) {
  insert(e, id, true);
  const until = new Date(T0.getTime() + H).toISOString();
  e.db.setRateLimitedUntil(id, until, null);
  e.db.armRateLimitDeadline(id, new Date(T0.getTime() + 2 * H).toISOString(), until, 30 * 60_000);
  e.db.setRateLimitedUntil(id, null, null);
}
const bailedCount = (e, id) => e.db.listOrchestrationEventsBounded({ kind: ["rate_limit_bailed"], sessionId: id, limit: 10, offset: 0 }).total;
const logs = [];
const origLog = console.log;
function captureLogs(fn) { logs.length = 0; console.log = (...a) => { logs.push(a.join(" ")); }; try { fn(); } finally { console.log = origLog; } }
// tick() must never let a per-session throw escape; report an escape as an assertion line, not a crash.
function tickChecked(e, label) {
  let escaped = null;
  captureLogs(() => { try { e.watcher.tick(NOW); } catch (err) { escaped = err; } });
  check(`${label} tick() did not throw out of the pass`, escaped === null);
}
// Seed A first so it is listed first (rowid order), then B, C; confirm the order the watcher will see.
function seedAll(e) {
  seedParkedDue(e, "A"); seedParkedDue(e, "B"); seedHung(e, "C");
  return e.db.listRateLimitEpisodes().map((s) => s.id).join(",");
}

// ---- S1: A's isAlive throws; A is untouched, B resumes, C bails in the same tick ----
{
  const e = makeEnv();
  check("S1 setup: A is listed first", seedAll(e) === "A,B,C");
  e.state.throwAliveFor = "A";
  tickChecked(e, "S1");
  check("S1 B resumed in the same tick as A's throw", e.resumed.includes("B") && e.db.getSession("B").rateLimitedUntil === null);
  check("S1 C bailed in the same tick as A's throw", bailedCount(e, "C") === 1 && e.db.getSession("C").rateLimitDeadline === null);
  check("S1 A stays parked (not resumed, park kept)", !e.resumed.includes("A") && e.db.getSession("A").rateLimitedUntil !== null);
  // S3: bounded log line, id + class only
  const line = logs.find((l) => l.includes("tick-error"));
  check("S3 log line is exactly '[rate-limit-watcher] A tick-error class=TypeError'", line === "[rate-limit-watcher] A tick-error class=TypeError");
  check("S3 the error message text never reaches the log", !logs.some((l) => l.includes(SECRET)));
  // next tick retries A
  e.state.throwAliveFor = null;
  tickChecked(e, "S1 retry");
  check("S1 next tick retries A and resumes it", e.resumed.includes("A") && e.db.getSession("A").rateLimitedUntil === null);
  check("S4 NEGATIVE CONTROL: the clean retry pass logs no tick-error line", !logs.some((l) => l.includes("tick-error")));
  cleanupEnv(e);
}

// ---- S2: A's handling throws mid-resume (breaker-state read) -> B and C still handled ----
{
  const e = makeEnv();
  seedAll(e);
  const orig = e.db.getRateLimitLoopBreakerState.bind(e.db);
  e.db.getRateLimitLoopBreakerState = (id) => { if (id === "A") throw new RangeError(SECRET); return orig(id); };
  tickChecked(e, "S2");
  check("S2 B resumed in the same tick as A's mid-resume throw", e.resumed.includes("B") && !e.resumed.includes("A"));
  check("S2 C bailed in the same tick", bailedCount(e, "C") === 1);
  check("S2 log names A + RangeError only", logs.some((l) => l === "[rate-limit-watcher] A tick-error class=RangeError") && !logs.some((l) => l.includes(SECRET)));
  check("S2 A stays parked (the throw came before the null)", e.db.getSession("A").rateLimitedUntil !== null);
  e.db.getRateLimitLoopBreakerState = orig;
  tickChecked(e, "S2 retry");
  check("S2 the next clean tick resumes A", e.resumed.includes("A") && e.db.getSession("A").rateLimitedUntil === null);
  cleanupEnv(e);
}

// ---- S5: a throw AFTER the park is nulled must not skip the lift ----
{
  const e = makeEnv();
  seedParkedDue(e, "A");
  const realLog = console.log;
  let injected = 0;
  console.log = (...a) => { if (String(a[0]).includes("A resume reset=")) { injected++; throw new RangeError(SECRET); } };
  try { e.watcher.tick(NOW); } finally { console.log = realLog; }
  check("S5 the injected throw fired exactly once", injected === 1);
  check("S5 A's park is nulled (the throw landed after the null)", e.db.getSession("A").rateLimitedUntil === null);
  check("S5 resumeAfterRateLimit was still called for A — the held session is lifted, not stranded", e.resumed.includes("A"));
  cleanupEnv(e);
}

if (failures) { console.log(`\n${failures} FAILED`); process.exit(1); }
console.log("\n✅ ALL PASS — one session's throw no longer aborts the watcher pass: later sessions still resume/bail in the same tick, the failing one is retried next tick, and the log line carries the session id + error class only.");

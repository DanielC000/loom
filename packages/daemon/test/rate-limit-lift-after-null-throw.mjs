// Once a rate-limit park is nulled, the lift is always attempted (card 2cf9323b) — FULLY HERMETIC:
// temp LOOM_HOME + temp Db + a STUB pty that models the in-memory hold (`held`), cleared ONLY by
// resumeAfterRateLimit (as the real PtyHost does, sha:6198ae6a). No daemon, no claude, no sleeps.
//   W  RateLimitWatcher.resume(): W0 clean tick lifts (negative control); W1 a throw AFTER the park is nulled
//      still lifts; W2 a throw BEFORE the null (breaker read) leaves park + hold intact and the next tick lifts.
//   R  POST /api/sessions/:id/rate-limit/clear: R0 clean (200); R1 a DB throw mid-clear -> 500 AND the hold lifted.
//   C  POST /api/usage/clear-hold: C0 clean cascade unchanged ({cleared:true,resumed}); C1 a throw on the MIDDLE row
//      -> every row's hold lifted, rows after it still processed, 500 {latchCleared:true,failed:1,...}.
//   R2/C2 a throw on the FIRST write (the park null) must NOT lift: park + hold stay, the watcher lifts them later.
//   M1/M2 a manager row whose post-null write throws still drains its cap queue (post-lift bookkeeping not skipped).
// RUN: node test/rate-limit-lift-after-null-throw.mjs   (needs the daemon built: ../dist/*)
import "./_guard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-rlan-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
requireHermeticEnv();
const LOOM = process.env.LOOM_HOME;

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const T0 = Date.now();
const now = new Date(T0).toISOString();
const db = new Db(path.join(LOOM, "loom.db"));
db.insertProject({ id: "p", name: "P", repoPath: "p", vaultPath: "p", config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "t", projectId: "p", name: "t", startupPrompt: "x", position: 0 });

const held = new Set();
const lifted = [];
const alive = new Set();
const pty = {
  isAlive: (id) => alive.has(id),
  resumeAfterRateLimit: (id) => { if (!alive.has(id)) return false; held.delete(id); lifted.push(id); return true; },
};
// A live session carrying a durable park AND the in-memory hold; `dueInMs` < 0 = reset already passed.
function seed(id, dueInMs = 60 * 60_000, role = undefined) {
  db.insertSession({ id, projectId: "p", agentId: "t", engineSessionId: null, title: null, cwd: "/x",
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role });
  const until = new Date(T0 + dueInMs).toISOString();
  db.setRateLimitedUntil(id, until, null);
  db.armRateLimitDeadline(id, new Date(T0 + 6 * 60 * 60_000).toISOString(), until, 30 * 60_000);
  alive.add(id);
  held.add(id);
}
const quiet = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };
const quietAsync = async (fn) => { const l = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = l; } };
const TICK_AT = new Date(T0 + 10_000); // every `seed(id, -5_000)` park is due at this instant
const watcher = new RateLimitWatcher({ db, pty });

// ---- W: the watcher ----
seed("W0", -5_000);
quiet(() => watcher.tick(TICK_AT));
check("W0 NEGATIVE CONTROL: a clean tick nulls the park and lifts the hold", db.getSession("W0").rateLimitedUntil === null && !held.has("W0") && lifted.includes("W0"));

seed("W1", -5_000);
{
  // A throw AFTER the park is nulled (the diagnostic log line is the first statement after it): the hold must still lift.
  const realLog = console.log;
  let injected = 0;
  console.log = (...a) => { if (String(a[0]).includes("W1 resume reset=")) { injected++; throw new Error("injected after the null"); } };
  try { watcher.tick(TICK_AT); } finally { console.log = realLog; }
  check("W1 the injected throw fired exactly once", injected === 1);
}
check("W1 the park is nulled (the throw really landed after the null)", db.getSession("W1").rateLimitedUntil === null);
check("W1 the hold is still lifted although the resume path threw after the null", !held.has("W1") && lifted.includes("W1"));

seed("W2", -5_000);
{
  const orig = db.getRateLimitLoopBreakerState.bind(db);
  db.getRateLimitLoopBreakerState = (id) => { if (id === "W2") throw new RangeError("injected before the null"); return orig(id); };
  quiet(() => watcher.tick(TICK_AT));
  check("W2 a throw BEFORE the null leaves the park intact AND the hold set (retried next tick)", db.getSession("W2").rateLimitedUntil !== null && held.has("W2"));
  db.getRateLimitLoopBreakerState = orig;
  quiet(() => watcher.tick(TICK_AT));
  check("W2 the next clean tick lifts it", db.getSession("W2").rateLimitedUntil === null && !held.has("W2"));
}

// ---- R / C: the two REST routes ----
const stub = {};
const drained = [];
const app = await buildServer({ db, pty, sessions: { maybeDrainCapQueue: (id) => { drained.push(id); } }, mcp: stub, orchMcp: stub, platformMcp: stub, control: stub, usageStatus: stub });
try {
  seed("R0");
  const r0 = await app.inject({ method: "POST", url: "/api/sessions/R0/rate-limit/clear" });
  check("R0 NEGATIVE CONTROL: a clean per-session clear is 200 and lifts the hold", r0.statusCode === 200 && !held.has("R0") && db.getSession("R0").rateLimitedUntil === null);

  seed("R1");
  const origClr = db.clearRateLimitLoopBreakerState.bind(db);
  db.clearRateLimitLoopBreakerState = (id) => { if (id === "R1") throw new Error("injected mid-clear"); return origClr(id); };
  const r1 = await quietAsync(() => app.inject({ method: "POST", url: "/api/sessions/R1/rate-limit/clear" }));
  db.clearRateLimitLoopBreakerState = origClr;
  check("R1 the throw after the park was nulled still answers 500", r1.statusCode === 500);
  check("R1 the park is gone (the throw landed after the null) yet the hold is lifted", db.getSession("R1").rateLimitedUntil === null && !held.has("R1") && lifted.includes("R1"));

  // C0: a clean cascade over three live rows keeps its shape.
  for (const id of ["C0a", "C0b", "C0c"]) seed(id);
  const c0 = await quietAsync(() => app.inject({ method: "POST", url: "/api/usage/clear-hold" }));
  check("C0 NEGATIVE CONTROL: a clean cascade is 200 { cleared:true, resumed:3 } and lifts every hold",
    c0.statusCode === 200 && c0.json().cleared === true && c0.json().resumed === 3 && !["C0a", "C0b", "C0c"].some((i) => held.has(i)));
  check("C0 the clean body carries no `failed` key", !("failed" in c0.json()));

  // C1: a throw on the MIDDLE row.
  const ids = ["C1a", "C1b", "C1c"];
  for (const id of ids) seed(id);
  const origBail = db.setRateLimitBailedAt.bind(db);
  db.setRateLimitBailedAt = (id, v) => { if (id === "C1b") throw new Error("injected on the middle row"); return origBail(id, v); };
  const before = lifted.length;
  const c1 = await quietAsync(() => app.inject({ method: "POST", url: "/api/usage/clear-hold" }));
  db.setRateLimitBailedAt = origBail;
  const b = c1.json();
  check("C1 the cascade answers 500 naming the failure count and that the latch WAS cleared",
    c1.statusCode === 500 && b.failed === 1 && b.latchCleared === true && /usage latch cleared; resuming failed for 1 of 3 session/.test(b.error));
  check("C1 the error body carries no `cleared` key (it would read false although the latch was dropped)", !("cleared" in b));
  check("C1 the failed row's hold is lifted anyway (its park WAS nulled before the throw)", !held.has("C1b") && lifted.slice(before).includes("C1b"));
  check("C1 the row BEFORE it was lifted", !held.has("C1a"));
  check("C1 the row AFTER it was still processed (cascade not aborted)", !held.has("C1c") && db.getSession("C1c").rateLimitedUntil === null);
  check("C1 `resumed` counts every row that was lifted, the faulted one included", b.resumed === 3);

  // R2: a throw on the FIRST write (the park null itself) must NOT lift: the park is intact, so the watcher still owns the lift.
  seed("R2", -5_000);
  const origNull = db.setRateLimitedUntil.bind(db);
  let r2Injected = 0;
  db.setRateLimitedUntil = (id, u, e) => { if (id === "R2") { r2Injected++; throw new Error("injected on the first write"); } return origNull(id, u, e); };
  const r2 = await quietAsync(() => app.inject({ method: "POST", url: "/api/sessions/R2/rate-limit/clear" }));
  db.setRateLimitedUntil = origNull;
  check("R2 the injected throw fired exactly once", r2Injected === 1);
  check("R2 a throw on the first write answers 500", r2.statusCode === 500);
  check("R2 the park is intact and the hold is NOT lifted (no resume-before-null)", db.getSession("R2").rateLimitedUntil !== null && held.has("R2") && !lifted.includes("R2"));
  quiet(() => watcher.tick(TICK_AT));
  check("R2 the watcher lifts it on its next tick", db.getSession("R2").rateLimitedUntil === null && !held.has("R2") && lifted.includes("R2"));

  // M: a MANAGER row whose post-null write throws still drains its cap queue (the post-lift bookkeeping is not skipped).
  seed("M1", 60 * 60_000, "manager");
  db.clearRateLimitLoopBreakerState = (id) => { if (id === "M1") throw new Error("injected post-null write"); return origClr(id); };
  const m1 = await quietAsync(() => app.inject({ method: "POST", url: "/api/sessions/M1/rate-limit/clear" }));
  db.clearRateLimitLoopBreakerState = origClr;
  check("M1 per-session: the post-null throw answers 500 yet the hold is lifted", m1.statusCode === 500 && !held.has("M1"));
  check("M1 per-session: the manager's cap queue was still drained", drained.includes("M1"));
  seed("M2", 60 * 60_000, "manager");
  db.setRateLimitBailedAt = (id, v) => { if (id === "M2") throw new Error("injected post-null write"); return origBail(id, v); };
  const m2 = await quietAsync(() => app.inject({ method: "POST", url: "/api/usage/clear-hold" }));
  db.setRateLimitBailedAt = origBail;
  check("M2 cascade: the post-null throw is counted yet the hold is lifted", m2.statusCode === 500 && m2.json().failed === 1 && !held.has("M2"));
  check("M2 cascade: the manager's cap queue was still drained", drained.includes("M2"));

  // C2: a throw on the FIRST write of the MIDDLE row: that row stays parked + held (the watcher owns it), the others are lifted.
  for (const id of ["C2a", "C2b", "C2c"]) seed(id, -5_000);
  let c2Injected = 0;
  db.setRateLimitedUntil = (id, u, e) => { if (id === "C2b") { c2Injected++; throw new Error("injected on the first write"); } return origNull(id, u, e); };
  const c2 = await quietAsync(() => app.inject({ method: "POST", url: "/api/usage/clear-hold" }));
  db.setRateLimitedUntil = origNull;
  check("C2 the injected throw fired exactly once", c2Injected === 1);
  check("C2 answers 500 with failed:1 and latchCleared", c2.statusCode === 500 && c2.json().failed === 1 && c2.json().latchCleared === true);
  check("C2 the row whose FIRST write threw keeps its park AND its hold (not lifted)", db.getSession("C2b").rateLimitedUntil !== null && held.has("C2b") && !lifted.includes("C2b"));
  check("C2 the rows around it were lifted", !held.has("C2a") && !held.has("C2c") && c2.json().resumed === 2);
  quiet(() => watcher.tick(TICK_AT));
  check("C2 the watcher lifts the stranded-by-failure row on its next tick", !held.has("C2b") && lifted.includes("C2b"));
} finally {
  try { await app.close(); } catch { /* ignore */ }
  try { db.close(); } catch { /* ignore */ }
  cleanupPathSync(LOOM);
}

if (failures) { console.log(`\n${failures} FAILED`); process.exit(1); }
console.log("\n✅ ALL PASS — a throw after a park is nulled still lifts the hold on the watcher and both REST clear routes; the cascade contains a failing row.");

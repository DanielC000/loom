// A parked rate-limit session must RESUME, not bail, when the first tick comes only after until + grace
// (daemon down, host asleep, a long stall) — card bfdbe367. RateLimitWatcher.tick used to check the deadline
// BEFORE `until`; it now resumes first and, on a LATE resume, re-bases the deadline so the resumed turn gets
// its own recovery window (Db.rebaseRateLimitDeadlineOnLateResume, never shortens).
// Hermetic: REAL Db + REAL handleRateLimitedCap + REAL RateLimitWatcher against a stub pty; injected clock.
//   1  late first tick -> RESUMED (not bailed); deadline re-based to now + deadlineAfterResetMs
//   2  the same with a NON-default deadlineAfterResetMs (7min, via the platform config)
//   3  hung-busy control: after a late resume a busy turn is not bailed before the new deadline, bailed after it
//   4  on-time resume leaves the deadline byte-identical
//   5  backstop: reset still ahead + deadline passed (legacy row) still bails
//   6  resumed then idle -> succeeds (episode ends)
//   7  late resume whose turn re-caps quickly reaches the loop-breaker bail at maxRecaps; deadline re-based ONCE
//   8  setter never shortens: an existing later deadline survives a rebase to an earlier instant
//   9  the "late" boundary: CR probe (first tick 30s before the deadline), threshold edges, tick interval read from config
// RUN: node test/rate-limit-watcher-late-resume.mjs   (needs the daemon built: ../dist/*)
import "./_guard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// @decision 0ee30648 — set LOOM_HOME BEFORE any dist import (paths.ts freezes it at import).
process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-rlwlr-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");
const { handleRateLimitedCap } = await import("../dist/orchestration/rate-limit-cap.js");
const { clearClaudeRateLimit } = await import("../dist/orchestration/usage-awareness.js");
const { resolveConfig } = await import("@loom/shared");

const T0 = new Date("2030-01-01T00:00:00.000Z");
const at = (ms) => new Date(T0.getTime() + ms);
const sec = (d) => Math.floor(d.getTime() / 1000);
const MIN = 60_000, H = 60 * MIN;
const DEFAULT_RL = resolveConfig(undefined, undefined).platform.rateLimit;

let seq = 0;
function makeEnv(platformConfig) {
  const dbFile = path.join(os.tmpdir(), `loom-rlwlr-${process.pid}-${seq++}.db`);
  const db = new Db(dbFile);
  if (platformConfig) db.setPlatformConfig(platformConfig);
  db.insertProject({ id: "p", name: "P", repoPath: "p", vaultPath: "p", config: {}, createdAt: T0.toISOString(), archivedAt: null });
  db.insertAgent({ id: "t", projectId: "p", name: "t", startupPrompt: "x", position: 0 });
  const resumed = [];
  const pty = { isAlive: () => true, resumeAfterRateLimit: (id) => { resumed.push(id); return true; } };
  const insert = (id) => db.insertSession({
    id, projectId: "p", agentId: "t", engineSessionId: null, title: null, cwd: "/x",
    processState: "live", resumability: "unknown", busy: false, createdAt: T0.toISOString(), lastActivity: T0.toISOString(), lastError: null,
  });
  const deps = { db, pty, usageStatus: { getStatus: () => undefined } };
  const quiet = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };
  const cap = (id, detail, rl, now) => quiet(() => { clearClaudeRateLimit(); handleRateLimitedCap(deps, id, { detector: "stop_failure", ...detail }, rl, now); });
  const watcher = new RateLimitWatcher({ db, pty });
  const tick = (now) => quiet(() => watcher.tick(now));
  const stampResume = (id, now) => db.recordRateLimitResume(id, now.toISOString());
  // count real calls to the late-resume setter
  let rebases = 0;
  const orig = db.rebaseRateLimitDeadlineOnLateResume.bind(db);
  db.rebaseRateLimitDeadlineOnLateResume = (...a) => { rebases++; return orig(...a); };
  return { dbFile, db, resumed, insert, cap, tick, stampResume, rebaseCount: () => rebases };
}
function cleanup(e) {
  try { e.db.close(); } catch { /* ignore */ }
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(e.dbFile + ext, { force: true }); } catch { /* ignore */ } }
}
const state = (e, id) => {
  const s = e.db.getSession(id);
  return { until: s.rateLimitedUntil, deadline: s.rateLimitDeadline, bailed: s.rateLimitBailedAt != null };
};

const resumedDetail = (e, id) => e.db.listOrchestrationEventsBounded({ kind: ["rate_limit_resumed"], sessionId: id, limit: 10, offset: 0 }).items[0]?.detail;

// ---------------- 1 + 3 + 6: default config ----------------
{
  const e = makeEnv();
  const R = at(1 * H);
  e.insert("a");
  e.cap("a", { resetsAtSeconds: sec(R) }, DEFAULT_RL, T0);
  const first = state(e, "a");
  const late = new Date(new Date(first.deadline).getTime() + 5 * MIN); // first tick only after until + grace
  e.tick(late);
  const st = state(e, "a");
  check("1 late first tick: RESUMED, not bailed", e.resumed.length === 1 && !st.bailed && st.until === null);
  check("1 deadline re-based to now + deadlineAfterResetMs (30min)", st.deadline === new Date(late.getTime() + DEFAULT_RL.deadlineAfterResetMs).toISOString());
  check("1 setter called exactly once", e.rebaseCount() === 1);
  const ev1 = resumedDetail(e, "a");
  check("1 rate_limit_resumed detail = { late: true, deadline: <stored> }", ev1?.late === true && ev1?.deadline === st.deadline);

  // 3: hung control — the resumed turn never finishes. ABSOLUTE instants (not read back from the store).
  e.db.setBusy("a", true);
  e.tick(new Date(late.getTime() + 1 * MIN));
  check("3 hung-busy at late+1min: not bailed", !state(e, "a").bailed);
  e.tick(new Date(late.getTime() + 2 * MIN));
  check("3 hung-busy at late+2min: not bailed", !state(e, "a").bailed);
  e.tick(new Date(late.getTime() + DEFAULT_RL.deadlineAfterResetMs - 1000));
  check("3 hung-busy just inside late+grace: not bailed", !state(e, "a").bailed);
  e.tick(new Date(late.getTime() + DEFAULT_RL.deadlineAfterResetMs + 1000));
  check("3 hung-busy at late+grace+1s: BAILED (fail-closed)", state(e, "a").bailed && state(e, "a").deadline === null);
  cleanup(e);
}
{
  const e = makeEnv();
  e.insert("a6");
  e.cap("a6", { resetsAtSeconds: sec(at(1 * H)) }, DEFAULT_RL, T0);
  const late6 = new Date(new Date(state(e, "a6").deadline).getTime() + 5 * MIN);
  e.tick(late6);
  e.tick(new Date(late6.getTime() + 1000)); // idle (not busy), clock moving forward -> success
  check("6 resumed then idle: episode ended (deadline cleared), not bailed", state(e, "a6").deadline === null && !state(e, "a6").bailed);
  cleanup(e);
}

// ---------------- 9: the "late" boundary (CR probe + threshold edges) ----------------
// default tick 60s, grace 30min -> late iff (deadline - now) < 29min.
{
  const e = makeEnv();
  e.insert("p");
  e.cap("p", { resetsAtSeconds: sec(at(1 * H)) }, DEFAULT_RL, T0);
  const s0 = state(e, "p");
  const probe = new Date(new Date(s0.deadline).getTime() - 30_000); // first tick 30s BEFORE the deadline
  e.tick(probe);
  check("9 CR probe: resumed (not bailed), classified late", e.resumed.length === 1 && resumedDetail(e, "p")?.late === true);
  e.db.setBusy("p", true);
  e.tick(new Date(probe.getTime() + 1 * MIN));
  e.tick(new Date(probe.getTime() + 2 * MIN));
  check("9 CR probe: busy for 2min after the resume is NOT bailed", !state(e, "p").bailed);
  e.tick(new Date(probe.getTime() + DEFAULT_RL.deadlineAfterResetMs + 1000));
  check("9 CR probe: bailed only past the new deadline", state(e, "p").bailed);
  cleanup(e);
}
{
  const edge = (lagMs) => {
    const e = makeEnv();
    e.insert("q");
    e.cap("q", { resetsAtSeconds: sec(at(1 * H)) }, DEFAULT_RL, T0);
    const s0 = state(e, "q");
    e.tick(new Date(new Date(s0.until).getTime() + lagMs));
    const r = { late: resumedDetail(e, "q")?.late, deadline: state(e, "q").deadline, original: s0.deadline, rebases: e.rebaseCount() };
    cleanup(e);
    return r;
  };
  const one = edge(60_000); // exactly one tick of lag: remaining = grace - tick = threshold (strict <) -> on time
  check("9 exactly one tick of lag: NOT late, deadline untouched, setter not called", one.late === false && one.deadline === one.original && one.rebases === 0);
  const outside = edge(1000);
  check("9 just outside (1s lag): NOT late", outside.late === false && outside.deadline === outside.original && outside.rebases === 0);
  const inside = edge(61_000); // 1s past the threshold
  check("9 just inside (one tick + 1s lag): late, re-based", inside.late === true && inside.rebases === 1 && inside.deadline !== inside.original);
}
{
  // the tick interval is read from the watcher's own config, not hard-coded: a 5min tick moves the threshold.
  const e = makeEnv();
  const watcher5 = new RateLimitWatcher({ db: e.db, pty: { isAlive: () => true, resumeAfterRateLimit: () => true }, intervalMs: 5 * MIN });
  e.insert("w");
  e.cap("w", { resetsAtSeconds: sec(at(1 * H)) }, DEFAULT_RL, T0);
  const s0 = state(e, "w");
  const l = console.log; console.log = () => {};
  try { watcher5.tick(new Date(new Date(s0.until).getTime() + 5 * MIN)); } finally { console.log = l; }
  check("9 5min tick: exactly one (5min) tick of lag is still on time", resumedDetail(e, "w")?.late === false && state(e, "w").deadline === s0.deadline);
  cleanup(e);
}

// ---------------- 2: non-default deadlineAfterResetMs ----------------
{
  const e = makeEnv({ rateLimit: { deadlineAfterResetMs: 7 * MIN } });
  const rl = resolveConfig(undefined, e.db.getPlatformConfig()).platform.rateLimit;
  check("2 precondition: config resolves to 7min", rl.deadlineAfterResetMs === 7 * MIN);
  e.insert("b");
  e.cap("b", { resetsAtSeconds: sec(at(1 * H)) }, rl, T0);
  const late = new Date(new Date(state(e, "b").deadline).getTime() + 5 * MIN);
  e.tick(late);
  check("2 resumed, not bailed", e.resumed.length === 1 && !state(e, "b").bailed);
  check("2 deadline re-based by the CONFIGURED 7min", state(e, "b").deadline === new Date(late.getTime() + 7 * MIN).toISOString());
  cleanup(e);
}

// ---------------- 4: on-time resume untouched ----------------
{
  const e = makeEnv();
  e.insert("c");
  e.cap("c", { resetsAtSeconds: sec(at(1 * H)) }, DEFAULT_RL, T0);
  const before = state(e, "c");
  e.tick(new Date(new Date(before.until).getTime() + 1000));
  check("4 on-time: resumed", e.resumed.length === 1);
  check("4 on-time: deadline byte-identical, setter not called", state(e, "c").deadline === before.deadline && e.rebaseCount() === 0);
  const ev4 = resumedDetail(e, "c");
  check("4 on-time: rate_limit_resumed detail = { late: false, deadline: <unchanged> }", ev4?.late === false && ev4?.deadline === before.deadline);
  cleanup(e);
}

// ---------------- 5: backstop ----------------
{
  const e = makeEnv();
  e.insert("d");
  e.db.setRateLimitedUntil("d", at(5 * H).toISOString(), null);
  e.db.armRateLimitDeadline("d", at(1 * H).toISOString(), null, 0); // legacy row: deadline before its until
  e.tick(at(2 * H));
  check("5 reset ahead + deadline passed: still BAILED (backstop)", state(e, "d").bailed && e.resumed.length === 0);
  cleanup(e);
}

// ---------------- 7: late resume that re-caps quickly hits the loop-breaker bail ----------------
{
  const e = makeEnv();
  e.insert("f");
  e.cap("f", { resetsAtSeconds: sec(at(1 * H)) }, DEFAULT_RL, T0);
  const late = new Date(new Date(state(e, "f").deadline).getTime() + 5 * MIN);
  e.tick(late); e.stampResume("f", late);
  check("7 late resume happened, setter once", e.resumed.length === 1 && e.rebaseCount() === 1);
  let now = late;
  let bailedAtCap = 0;
  for (let n = 1; n <= 5 && !state(e, "f").bailed; n++) {
    now = new Date(now.getTime() + 1 * MIN); // quick re-cap, 1min after the resume
    e.cap("f", {}, DEFAULT_RL, now);
    bailedAtCap = n;
    if (state(e, "f").bailed) break;
    const until = new Date(state(e, "f").until);
    now = new Date(until.getTime() + 1000);
    e.tick(now); e.stampResume("f", now);
  }
  check(`7 bailed by the loop breaker at recap #${DEFAULT_RL.loopBreakerMaxRecaps} (not an infinite cycle)`, state(e, "f").bailed && bailedAtCap === DEFAULT_RL.loopBreakerMaxRecaps);
  check("7 deadline re-based only once across the whole cycle", e.rebaseCount() === 1);
  cleanup(e);
}

// ---------------- 8: the setter never shortens ----------------
{
  const e = makeEnv();
  e.insert("g");
  const later = at(10 * H).toISOString();
  e.db.armRateLimitDeadline("g", later, null, 30 * MIN);
  const stored = e.db.rebaseRateLimitDeadlineOnLateResume("g", at(1 * H + 30 * MIN).toISOString());
  check("8 existing later deadline survives an earlier rebase", stored === later && state(e, "g").deadline === later);
  const raised = e.db.rebaseRateLimitDeadlineOnLateResume("g", at(20 * H).toISOString());
  check("8 a later rebase raises it", raised === at(20 * H).toISOString());
  check("8 unknown id -> null", e.db.rebaseRateLimitDeadlineOnLateResume("nope", later) === null);
  cleanup(e);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);

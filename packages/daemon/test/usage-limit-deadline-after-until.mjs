// A rate-limit park's give-up deadline must never sit before its own resume-at (card 36f014cb).
// RateLimitWatcher.tick checks the deadline BEFORE `until`, and a resume keeps the deadline while the
// resumed turn is busy — so a deadline < until + grace BAILS a park that should have resumed.
// Hermetic and deterministic: REAL Db + the REAL handleRateLimitedCap + the REAL RateLimitWatcher against a
// stub pty; the clock is the injected `now` (cap(now) / tick(now)); no sleeps, no daemon, no claude.
//   S1  config-reachable: resetBuffer 600s > deadlineAfterReset 60s (+ the no-reset variant: defaultBackoff
//       24h vs deadlineNoReset 10min) -> the watcher waits and RESUMES, never bails.
//   S2  DEFAULT config: a tripped loop-breaker backoff pushes `until` past the first cap's deadline.
//   S3  DEFAULT config: a re-cap with a later reset keeps the first-armed deadline -> must still resume;
//       the spawn-park writer (db.armRateLimitDeadline directly) is the same inversion.
//   H   hung control: a resumed turn that stays busy past until+grace STILL bails (fail-closed for spend).
//   K   the first arm still wins: a later candidate whose until+grace is below the existing deadline changes nothing.
//   (The spawn-park writer's `until` argument is pinned behaviourally by usage-limit-spawn-wake.mjs (4).)
// RUN: node test/usage-limit-deadline-after-until.mjs   (needs the daemon built: ../dist/*)
import "./_guard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// @decision 0ee30648 — set LOOM_HOME BEFORE any dist import (paths.ts freezes it at import).
process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-uldu-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { RateLimitWatcher } = await import("../dist/orchestration/rate-limit-watcher.js");
const { handleRateLimitedCap } = await import("../dist/orchestration/rate-limit-cap.js");
const { clampRateLimitDeadline } = await import("../dist/orchestration/usage-limit.js");
const { clearClaudeRateLimit } = await import("../dist/orchestration/usage-awareness.js");
const { resolveConfig } = await import("@loom/shared");

const T0 = new Date("2030-01-01T00:00:00.000Z");
const at = (ms) => new Date(T0.getTime() + ms);
const sec = (d) => Math.floor(d.getTime() / 1000);
const MIN = 60_000, H = 60 * MIN;
const DEFAULT_RL = resolveConfig(undefined, undefined).platform.rateLimit;
const rlWith = (o) => ({ ...DEFAULT_RL, ...o });

let seq = 0;
function makeEnv() {
  const dbFile = path.join(os.tmpdir(), `loom-uldu-${process.pid}-${seq++}.db`);
  const db = new Db(dbFile);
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
  // the watcher stamps the resume with the REAL clock; the loop breaker reads it against the INJECTED one.
  const stampResume = (id, now) => db.recordRateLimitResume(id, now.toISOString());
  return { dbFile, db, resumed, insert, cap, tick, stampResume };
}
function cleanup(e) {
  try { e.db.close(); } catch { /* ignore */ }
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(e.dbFile + ext, { force: true }); } catch { /* ignore */ } }
}
const state = (e, id) => {
  const s = e.db.getSession(id);
  return { until: s.rateLimitedUntil, deadline: s.rateLimitDeadline, bailed: s.rateLimitBailedAt != null };
};

// ---------------- S1: config-reachable inversion ----------------
{
  const e = makeEnv();
  const rl = rlWith({ resetBufferMs: 600_000, deadlineAfterResetMs: 60_000 });
  const R = at(1 * H);
  e.insert("s1");
  e.cap("s1", { resetsAtSeconds: sec(R) }, rl, T0);
  const st = state(e, "s1");
  check("S1 until = reset + 600s", st.until === new Date(R.getTime() + 600_000).toISOString());
  check("S1 deadline >= until + grace (60s)", new Date(st.deadline).getTime() >= new Date(st.until).getTime() + 60_000);
  e.tick(new Date(R.getTime() + 61_000)); // past the OLD deadline (reset+60s), before until
  check("S1 past the old deadline, before until: still parked, not bailed", state(e, "s1").until !== null && !state(e, "s1").bailed && e.resumed.length === 0);
  e.tick(new Date(R.getTime() + 601_000));
  check("S1 at until: RESUMED, never bailed", e.resumed.length === 1 && !state(e, "s1").bailed);
  cleanup(e);
}
{
  const e = makeEnv();
  const rl = rlWith({ defaultBackoffMs: 24 * H, deadlineNoResetMs: 10 * MIN });
  e.insert("s1b");
  e.cap("s1b", {}, rl, T0);
  e.tick(at(11 * MIN)); // past the old 10min deadline
  check("S1b no-reset (24h backoff vs 10min deadline): not bailed at 11min", !state(e, "s1b").bailed && state(e, "s1b").until !== null);
  e.tick(at(24 * H + 1000));
  check("S1b no-reset: resumed at until, never bailed", e.resumed.length === 1 && !state(e, "s1b").bailed);
  cleanup(e);
}

// ---------------- S2: default config, loop-breaker backoff past the first deadline ----------------
{
  const e = makeEnv();
  const R1 = at(5 * MIN);
  e.insert("s2");
  e.cap("s2", { resetsAtSeconds: sec(R1) }, DEFAULT_RL, T0);
  const first = state(e, "s2");
  check("S2 first cap: deadline = until + 30min (reset + 10s buffer + 30min)", first.deadline === new Date(R1.getTime() + 10_000 + 30 * MIN).toISOString());
  const r1 = at(5 * MIN + 11_000);
  e.tick(r1); e.stampResume("s2", r1);
  check("S2 first park resumed", e.resumed.length === 1);
  const recap = at(6 * MIN); // 49s after the resume: a QUICK re-cap -> backoff 30min, no reset
  e.cap("s2", {}, DEFAULT_RL, recap);
  const st = state(e, "s2");
  check("S2 backoff park: until = recap + 30min (past the first deadline)", st.until === new Date(recap.getTime() + 30 * MIN).toISOString()
    && new Date(st.until).getTime() > new Date(first.deadline).getTime());
  e.tick(new Date(new Date(first.deadline).getTime() + 1000)); // just past the ORIGINAL deadline
  check("S2 just past the original deadline, before until: NOT bailed", !state(e, "s2").bailed && state(e, "s2").until !== null);
  e.tick(new Date(new Date(st.until).getTime() + 1000));
  check("S2 at the backoff until: RESUMED", e.resumed.length === 2 && !state(e, "s2").bailed);
  cleanup(e);
}

// ---------------- S3: default config, COALESCE keeps an earlier deadline ----------------
{
  const e = makeEnv();
  const R1 = at(1 * H), R2 = at(3 * H);
  e.insert("s3");
  e.cap("s3", { resetsAtSeconds: sec(R1) }, DEFAULT_RL, T0);
  const firstDeadline = state(e, "s3").deadline;
  const r1 = new Date(R1.getTime() + 11_000);
  e.tick(r1); e.stampResume("s3", r1);
  e.cap("s3", { resetsAtSeconds: sec(R2) }, DEFAULT_RL, at(1 * H + 10 * MIN)); // not quick (>3min after resume)
  const st = state(e, "s3");
  check("S3 re-cap parks until the LATER reset", st.until === new Date(R2.getTime() + DEFAULT_RL.resetBufferMs).toISOString());
  check("S3 the earlier deadline was raised, not kept as-is", new Date(st.deadline).getTime() > new Date(firstDeadline).getTime()
    && new Date(st.deadline).getTime() >= new Date(st.until).getTime() + DEFAULT_RL.deadlineAfterResetMs);
  const parkedEvents = e.db.listOrchestrationEventsBounded({ kind: ["session_rate_limited"], sessionId: "s3", limit: 10, offset: 0 }).items;
  check("S3 the re-cap's session_rate_limited event records the STORED (clamped) deadline",
    parkedEvents.length === 2 && parkedEvents.every((ev) => typeof ev.detail?.deadline === "string") && parkedEvents.some((ev) => ev.detail.deadline === st.deadline));
  e.tick(new Date(new Date(firstDeadline).getTime() + 1000));
  check("S3 past the first deadline, before the later reset: NOT bailed", !state(e, "s3").bailed && state(e, "s3").until !== null);
  e.tick(new Date(R2.getTime() + 11_000));
  check("S3 at the later reset: RESUMED", e.resumed.length === 2 && !state(e, "s3").bailed);

  // H: hung control — the resumed turn never finishes; the (raised) deadline still bails it.
  e.db.setBusy("s3", true);
  const dl = new Date(state(e, "s3").deadline);
  e.tick(new Date(dl.getTime() - 1000));
  check("H busy before the deadline: not bailed yet", !state(e, "s3").bailed);
  e.tick(new Date(dl.getTime() + 1000));
  check("H busy past until+grace: BAILED (fail-closed)", state(e, "s3").bailed && state(e, "s3").deadline === null);
  cleanup(e);
}
{
  // the spawn-park writer: an earlier StopFailure deadline, then a LATER resume-at armed through the same db method.
  const e = makeEnv();
  e.insert("s3b");
  const early = at(30 * MIN).toISOString();
  const laterUntil = at(2 * H).toISOString();
  e.db.setRateLimitedUntil("s3b", laterUntil, null);
  e.db.armRateLimitDeadline("s3b", early, null, 30 * MIN);
  e.db.armRateLimitDeadline("s3b", at(6 * H).toISOString(), laterUntil, 30 * MIN);
  check("S3b a later spawn-park resume-at raises the earlier deadline to until+grace", state(e, "s3b").deadline === at(2 * H + 30 * MIN).toISOString());
  e.tick(at(1 * H));
  check("S3b not bailed before the resume-at", !state(e, "s3b").bailed);
  cleanup(e);
}

// ---------------- K: the first arm still wins ----------------
{
  const e = makeEnv();
  e.insert("k");
  const first = at(10 * H).toISOString();
  e.db.armRateLimitDeadline("k", first, at(1 * H).toISOString(), 30 * MIN);
  // a LATER candidate (16h) whose until+grace (2h30m) is still below the existing deadline -> unchanged
  e.db.armRateLimitDeadline("k", at(16 * H).toISOString(), at(2 * H).toISOString(), 30 * MIN);
  check("K a later candidate does not push an existing deadline out", state(e, "k").deadline === first);
  cleanup(e);
}
{
  const a = at(10 * H).toISOString();
  check("K pure: existing wins over a later candidate", clampRateLimitDeadline(a, at(20 * H).toISOString(), at(1 * H).toISOString(), 30 * MIN) === a);
  check("K pure: no existing -> the candidate (floor not binding)", clampRateLimitDeadline(null, a, at(1 * H).toISOString(), 30 * MIN) === a);
  check("K pure: floor binds over the candidate", clampRateLimitDeadline(null, at(1 * H).toISOString(), at(2 * H).toISOString(), 30 * MIN) === at(2 * H + 30 * MIN).toISOString());
  check("K pure: null until = no floor", clampRateLimitDeadline(null, a, null, 30 * MIN) === a);
  check("K pure: NaN grace still floors at until", clampRateLimitDeadline(null, at(1 * H).toISOString(), at(2 * H).toISOString(), NaN) === at(2 * H).toISOString());
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);

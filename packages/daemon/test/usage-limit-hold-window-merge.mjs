// A no-reset hit merged under an EARLIER future reset must hold until its own recency window ends, and a
// bogus far-future reset must not stick. Deterministic: every clock is the injected `now`; no sleeps, no
// daemon, no claude.
//   G  the gap: reset W (1h) kept under a later no-reset hit — readers + resume clear hold to hit+window
//   U  unchanged cases (controls): reset >= hit+window, stale reset, pure no-reset record
//   C  the ceiling: a reset beyond 8 days is dropped (new and existing); 7 days is kept
//   E  composed through handleRateLimitedCap: usage_latch_armed carries the merged reset
// RUN: node test/usage-limit-hold-window-merge.mjs   (needs the daemon built: ../dist/*)
import "./_guard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// @decision 0ee30648 — set LOOM_HOME BEFORE any dist import (paths.ts freezes it at import).
process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-ulhw-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const {
  recordClaudeRateLimit, clearClaudeRateLimit, readClaudeUsageState, isLikelyNearClaudeUsageLimit,
  getClaudeUsageLimitRetryAfter, isUsageHoldArmed, clearClaudeRateLimitIfResolved, MAX_PLAUSIBLE_RESET_MS,
} = await import("../dist/orchestration/usage-awareness.js");
const { decideRateLimitPark } = await import("../dist/orchestration/usage-limit.js");

const T0 = new Date("2030-01-01T00:00:00.000Z");
const at = (ms) => new Date(T0.getTime() + ms);
const sec = (d) => Math.floor(d.getTime() / 1000);
const H = 60 * 60_000;
const D = 24 * H;
const WIN = 6 * H;
const STATE_PATH = path.join(process.env.LOOM_HOME, "tmp", "claude-usage.json");
function writeState(obj) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(obj), "utf-8");
}
const limited = (t) => isLikelyNearClaudeUsageLimit(t, WIN);

// ---- G: the gap ----
{
  clearClaudeRateLimit();
  const W = at(1 * H), T2 = at(30 * 60_000);
  recordClaudeRateLimit(sec(W), T0);
  recordClaudeRateLimit(undefined, T2); // a 5h cap whose reset the writer never records
  const s = readClaudeUsageState();
  check("G0 setup: W kept under the later no-reset hit", s.lastResetsAt === W.toISOString() && s.lastRateLimitAt === T2.toISOString());
  const windowEnd = new Date(T2.getTime() + WIN);
  const justAfterW = at(1 * H + 60_000);
  check("G1 isLikelyNear holds just after W (hit window still ahead)", limited(justAfterW) === true);
  check("G1 isUsageHoldArmed holds just after W", isUsageHoldArmed(justAfterW, WIN) === true);
  check("G1 retry-after is the window end, not W", getClaudeUsageLimitRetryAfter(justAfterW, WIN)?.getTime() === windowEnd.getTime());
  check("G2 releases once the window ends", limited(new Date(windowEnd.getTime() + 1)) === false
    && getClaudeUsageLimitRetryAfter(new Date(windowEnd.getTime() + 1), WIN) === undefined);
  check("G2 boundary: strictly before the window end still limited", limited(new Date(windowEnd.getTime() - 1)) === true);

  // resume clear at W: another session's park (cap earlier than the hit) keeps; the hit's own session clears
  const other = clearClaudeRateLimitIfResolved(justAfterW, T0.toISOString(), WIN);
  check("G3 another session's resume at W keeps the record: window-ahead", other.cleared === false && other.reason === "window-ahead");
  check("G3 the record is still on disk", fs.existsSync(STATE_PATH));
  const unknown = clearClaudeRateLimitIfResolved(justAfterW, null, WIN);
  check("G3 unknown park instant fails closed: window-ahead", unknown.cleared === false && unknown.reason === "window-ahead");
  const own = clearClaudeRateLimitIfResolved(justAfterW, T2.toISOString(), WIN);
  check("G4 the hit's OWN session still clears as reset-passed", own.cleared === true && own.reason === "reset-passed");

  clearClaudeRateLimit();
  recordClaudeRateLimit(sec(W), T0);
  recordClaudeRateLimit(undefined, T2);
  const after = clearClaudeRateLimitIfResolved(new Date(windowEnd.getTime() + 1), T0.toISOString(), WIN);
  check("G5 once the window has ended the other session's resume clears", after.cleared === true && after.reason === "reset-passed");
}

// ---- U: unchanged controls ----
{
  clearClaudeRateLimit();
  const R = at(7 * D);
  recordClaudeRateLimit(sec(R), T0);
  check("U1 reset >= hit+window: holds to the reset (not shortened to the window)", limited(at(2 * D)) === true && limited(new Date(R.getTime() + 1)) === false);
  check("U1 retry-after is the reset", getClaudeUsageLimitRetryAfter(at(2 * D), WIN)?.getTime() === R.getTime());
  check("U1 resume of a different park before R keeps: reset-in-future",
    clearClaudeRateLimitIfResolved(at(2 * D), T0.toISOString(), WIN).reason === "reset-in-future");
  check("U1 resume after R clears: reset-passed (a same-instant hit is not foreign)",
    clearClaudeRateLimitIfResolved(new Date(R.getTime() + 1), T0.toISOString(), WIN).reason === "reset-passed");

  clearClaudeRateLimit();
  writeState({ lastRateLimitAt: at(2 * H).toISOString(), lastResetsAt: at(1 * H).toISOString() }); // stale reset
  check("U2 stale reset ignored: window governs", limited(at(2 * H + WIN - 1)) === true && limited(at(2 * H + WIN + 1)) === false);

  clearClaudeRateLimit();
  recordClaudeRateLimit(undefined, T0);
  check("U3 pure no-reset record: window governs", limited(at(WIN - 1)) === true && limited(at(WIN)) === false);
  check("U3 no-reset resume by the hit's own session clears: hit-not-newer",
    clearClaudeRateLimitIfResolved(at(5 * H), T0.toISOString(), WIN).reason === "hit-not-newer");
}

// ---- C: the plausibility ceiling ----
{
  clearClaudeRateLimit();
  recordClaudeRateLimit(sec(at(9 * D)), T0);
  check("C1 a 9-day reset is dropped; the hit's own window still holds", readClaudeUsageState().lastResetsAt === undefined
    && limited(at(WIN - 1)) === true && limited(at(WIN + 1)) === false);

  clearClaudeRateLimit();
  recordClaudeRateLimit(sec(at(7 * D)), T0);
  check("C2 a 7-day (weekly) reset is kept", readClaudeUsageState().lastResetsAt === at(7 * D).toISOString());

  clearClaudeRateLimit();
  const edge = new Date(T0.getTime() + MAX_PLAUSIBLE_RESET_MS);
  recordClaudeRateLimit(sec(edge), T0);
  check("C3 a reset exactly at the ceiling is kept", readClaudeUsageState().lastResetsAt === edge.toISOString());

  // an already-persisted bogus reset must not stick against a later correct one
  clearClaudeRateLimit();
  writeState({ lastRateLimitAt: T0.toISOString(), lastResetsAt: at(30 * D).toISOString() });
  recordClaudeRateLimit(sec(at(7 * D)), at(1 * H));
  check("C4 an existing beyond-ceiling reset is ignored in the merge: the correct later reset replaces it",
    readClaudeUsageState().lastResetsAt === at(7 * D).toISOString());
  clearClaudeRateLimit();
  writeState({ lastRateLimitAt: T0.toISOString(), lastResetsAt: at(30 * D).toISOString() });
  recordClaudeRateLimit(undefined, at(1 * H));
  check("C4 ...and a no-reset hit drops it, leaving the window", readClaudeUsageState().lastResetsAt === undefined);

  // decideRateLimitPark drops it too (so the event + log reflect it)
  const NOW = at(0);
  const cfg = { recencyWindowMs: WIN };
  const bogus = decideRateLimitPark({ resetsAtSeconds: sec(at(9 * D)), type: undefined }, undefined, null, null, NOW, cfg);
  const real = decideRateLimitPark({ resetsAtSeconds: sec(at(7 * D)), type: undefined }, undefined, null, null, NOW, cfg);
  check("C5 decideRateLimitPark: 9d reset -> no global reset; 7d reset -> kept",
    bogus.globalResetsAtSeconds === undefined && real.globalResetsAtSeconds === sec(at(7 * D)));
}

// ---- H: a bogus far-future HOOK reset must not beat a real weekly status reset ----
{
  const { resolveResumeReset } = await import("../dist/orchestration/usage-limit.js");
  const NOW = at(0);
  const weekly = at(6 * D);
  const status = {
    available: true, fiveHour: null, sevenDay: { utilization: 100, resetsAt: weekly.toISOString() },
    sevenDayOpus: null, sevenDaySonnet: null, extraUsage: null,
  };
  const bogusHook = sec(at(30 * D));
  const r = resolveResumeReset(bogusHook, status, NOW);
  check("H1 bogus hook reset ignored: the status weekly reset wins", r.resetsAtSeconds === sec(weekly) && r.source === "status");
  const r2 = resolveResumeReset(bogusHook, undefined, NOW);
  check("H2 bogus hook reset with no status: no reset (default)", r2.resetsAtSeconds === undefined && r2.source === "default");
  const r3 = resolveResumeReset(sec(at(7 * D)), status, NOW);
  check("H3 control: a plausible 7d hook reset still wins the max", r3.resetsAtSeconds === sec(at(7 * D)) && r3.source === "hook");
  const d = decideRateLimitPark({ resetsAtSeconds: bogusHook, type: undefined }, status, null, null, NOW, { recencyWindowMs: WIN });
  check("H4 decideRateLimitPark: global reset AND the per-session park follow the weekly status reset",
    d.globalResetsAtSeconds === sec(weekly) && !d.bail && new Date(d.until).getTime() > weekly.getTime());
}

// ---- E: composed through handleRateLimitedCap ----
{
  clearClaudeRateLimit();
  const { handleRateLimitedCap } = await import("../dist/orchestration/rate-limit-cap.js");
  const events = [];
  const db = {
    getRateLimitLoopBreakerState: () => null, setRateLimitLoopBreakerState: () => {}, setRateLimitedUntil: () => {},
    armRateLimitDeadline: () => {}, appendEvent: (e) => events.push(e),
  };
  const deps = { db, pty: {}, usageStatus: { getStatus: () => undefined } };
  const rl = { recencyWindowMs: WIN };
  const weekly = at(7 * D);
  const quiet = console.log; console.log = () => {};
  try {
    handleRateLimitedCap(deps, "B", { resetsAtSeconds: sec(weekly), detector: "stop_failure" }, rl, T0);
    handleRateLimitedCap(deps, "C", { resetsAtSeconds: undefined, detector: "stop_failure" }, rl, at(1 * H));
  } finally { console.log = quiet; }
  const armed = events.filter((e) => e.kind === "usage_latch_armed");
  check("E1 first arm: own and merged reset both the weekly", armed[0]?.detail?.resetsAtSeconds === sec(weekly) && armed[0]?.detail?.mergedResetsAtSeconds === sec(weekly));
  check("E1 no-reset hit: own reset undefined, merged is the kept weekly",
    armed[1]?.detail?.resetsAtSeconds === undefined && armed[1]?.detail?.mergedResetsAtSeconds === sec(weekly));
}

fs.rmSync(process.env.LOOM_HOME, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);

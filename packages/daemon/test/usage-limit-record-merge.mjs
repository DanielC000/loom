// Usage-limit record WRITER merge + reader agreement (card db96cfe2). Deterministic: every clock is the
// injected `now`; no sleeps, no daemon, no claude.
//   A  a later hit WITH a reset never SHORTENS a still-future reset (longer kept, later wins, equal ok)
//   B  a passed reset is dropped on write, so a newer no-reset hit is governed by its own recency window
//   L  LEGACY on-disk record (passed reset + newer no-reset hit, as an old writer left it): every reader
//      routed through bindingReset and the resume clear agree — limited inside the window, kept on resume
//   C  composed: handleRateLimitedCap writes, readers + clearIfResolved agree
//   F  fail closed: unparseable fields
//   N  negative controls: the boundary behaviour of each reader (reset == now) is unchanged
// RUN: node test/usage-limit-record-merge.mjs   (needs the daemon built: ../dist/*)
import "./_guard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// @decision 0ee30648 — set LOOM_HOME BEFORE any dist import (paths.ts freezes it at import).
process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-ulrm-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const {
  recordClaudeRateLimit, clearClaudeRateLimit, readClaudeUsageState, isLikelyNearClaudeUsageLimit,
  getClaudeUsageLimitRetryAfter, getClaudeExpectedResetAt, isUsageHoldArmed,
  clearClaudeRateLimitIfResolved, bindingReset,
} = await import("../dist/orchestration/usage-awareness.js");
const STATE_PATH = path.join(process.env.LOOM_HOME, "tmp", "claude-usage.json");

const T0 = new Date("2030-01-01T00:00:00.000Z");
const at = (ms) => new Date(T0.getTime() + ms);
const sec = (d) => Math.floor(d.getTime() / 1000);
const H = 60 * 60_000;
const D = 24 * H;
const WIN = 6 * H;
function writeState(obj) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, typeof obj === "string" ? obj : JSON.stringify(obj), "utf-8");
}

// ---- A: never shorten a still-future reset ----
{
  clearClaudeRateLimit();
  const weekly = at(6 * D), fiveH = at(5 * H);
  recordClaudeRateLimit(sec(weekly), T0);
  recordClaudeRateLimit(sec(fiveH), at(1 * H));
  const s = readClaudeUsageState();
  check("A1 longer weekly reset survives a later shorter 5h hit", s.lastResetsAt === weekly.toISOString());
  check("A1 lastRateLimitAt still advances to the later hit", s.lastRateLimitAt === at(1 * H).toISOString());
  check("A1 gate stays shut after the 5h reset instant", isLikelyNearClaudeUsageLimit(at(5 * H + 1000), WIN) === true);
  check("A1 retry-after is the weekly reset", getClaudeUsageLimitRetryAfter(at(5 * H + 1000), WIN)?.getTime() === weekly.getTime());

  clearClaudeRateLimit();
  recordClaudeRateLimit(sec(fiveH), T0);
  recordClaudeRateLimit(sec(weekly), at(1 * H));
  check("A2 a later LONGER reset replaces a shorter future one", readClaudeUsageState().lastResetsAt === weekly.toISOString());

  clearClaudeRateLimit();
  recordClaudeRateLimit(sec(weekly), T0);
  recordClaudeRateLimit(sec(weekly), at(1 * H));
  check("A3 equal reset is stable", readClaudeUsageState().lastResetsAt === weekly.toISOString());

  clearClaudeRateLimit();
  recordClaudeRateLimit(sec(weekly), T0);
  recordClaudeRateLimit(undefined, at(1 * H));
  check("A4 a no-reset hit keeps a still-future reset", readClaudeUsageState().lastResetsAt === weekly.toISOString());
}

// ---- B: a passed reset is dropped on write ----
{
  clearClaudeRateLimit();
  recordClaudeRateLimit(sec(at(1 * H)), T0);                       // reset at +1h
  recordClaudeRateLimit(undefined, at(2 * H));                      // reset passed; a newer no-reset hit
  const s = readClaudeUsageState();
  check("B1 the passed reset is dropped on write", s.lastResetsAt === undefined);
  check("B1 limited inside the new hit's recency window", isLikelyNearClaudeUsageLimit(at(2 * H + WIN - 1000), WIN) === true);
  check("B1 not limited after the window", isLikelyNearClaudeUsageLimit(at(2 * H + WIN + 1000), WIN) === false);
  check("B1 retry-after = hit + window", getClaudeUsageLimitRetryAfter(at(3 * H), WIN)?.getTime() === at(2 * H + WIN).getTime());

  clearClaudeRateLimit();
  recordClaudeRateLimit(sec(at(1 * H)), T0);
  const next = at(9 * H);
  recordClaudeRateLimit(sec(next), at(2 * H));
  check("B2 a passed reset is replaced by the new reset", readClaudeUsageState().lastResetsAt === next.toISOString());

  clearClaudeRateLimit();
  writeState({ lastRateLimitAt: T0.toISOString(), lastResetsAt: "garbage" });
  recordClaudeRateLimit(undefined, at(1 * H));
  check("B3 an unparseable existing reset is dropped", readClaudeUsageState().lastResetsAt === undefined);

  clearClaudeRateLimit();
  recordClaudeRateLimit(Number.NaN, T0);
  check("B4 a non-finite new reset is ignored", readClaudeUsageState().lastResetsAt === undefined);
}

// ---- L: LEGACY on-disk record: passed reset + newer no-reset hit ----
{
  const legacy = { lastRateLimitAt: at(2 * H).toISOString(), lastResetsAt: at(1 * H).toISOString() };
  const now = at(3 * H);
  writeState(legacy);
  check("L0 bindingReset ignores a passed reset older than the hit", bindingReset(legacy) === undefined);
  check("L1 isLikelyNear: limited inside the window (recency governs)", isLikelyNearClaudeUsageLimit(now, WIN) === true);
  check("L1 isLikelyNear: free after the window", isLikelyNearClaudeUsageLimit(at(2 * H + WIN + 1000), WIN) === false);
  check("L2 isUsageHoldArmed agrees", isUsageHoldArmed(now, WIN) === true);
  check("L3 retry-after = hit + window", getClaudeUsageLimitRetryAfter(now, WIN)?.getTime() === at(2 * H + WIN).getTime());
  check("L4 expected-reset is undefined (stale reset not surfaced)", getClaudeExpectedResetAt(at(30 * 60_000)) === undefined);
  // resume of a session parked at T0 (cap earlier than the newer hit) must KEEP the record
  const r = clearClaudeRateLimitIfResolved(now, T0.toISOString());
  check("L5 clearIfResolved keeps it as a newer hit", r.cleared === false && r.reason === "newer-hit");
  check("L5 file still present", fs.existsSync(STATE_PATH));
  // positive control: the same legacy record, but the park IS that hit -> cleared via hit-not-newer
  writeState(legacy);
  const r2 = clearClaudeRateLimitIfResolved(now, at(2 * H).toISOString());
  check("L6 own hit with a stale reset is cleared (hit-not-newer)", r2.cleared === true && r2.reason === "hit-not-newer");
  // positive control: an ordinary passed reset, hit OLDER than the reset, is still cleared as reset-passed
  writeState({ lastRateLimitAt: T0.toISOString(), lastResetsAt: at(1 * H).toISOString() });
  const r3 = clearClaudeRateLimitIfResolved(now, T0.toISOString());
  check("L7 normal passed reset (hit before it) still clears as reset-passed", r3.cleared === true && r3.reason === "reset-passed");
  // the reset sits past hit+window, as the recording path hands the writer (a shorter one is governed by the window)
  writeState({ lastRateLimitAt: T0.toISOString(), lastResetsAt: at(7 * H).toISOString() });
  check("L7 normal passed reset: isLikelyNear is false after it", isLikelyNearClaudeUsageLimit(at(7 * H + 1000), WIN) === false);
}

// ---- C: composed through the real handleRateLimitedCap ----
{
  clearClaudeRateLimit();
  const { handleRateLimitedCap } = await import("../dist/orchestration/rate-limit-cap.js");
  const db = {
    getRateLimitLoopBreakerState: () => null, setRateLimitLoopBreakerState: () => {}, setRateLimitedUntil: () => {},
    armRateLimitDeadline: () => {}, appendEvent: () => {},
  };
  const deps = { db, pty: {}, usageStatus: { getStatus: () => undefined } };
  const rl = { recencyWindowMs: WIN };
  const weekly = at(7 * D), fiveH = at(8 * H);
  const quiet = console.log; console.log = () => {};
  try {
    handleRateLimitedCap(deps, "B", { resetsAtSeconds: sec(weekly), detector: "stop_failure" }, rl, T0);
    handleRateLimitedCap(deps, "C", { resetsAtSeconds: sec(fiveH), detector: "stop_failure" }, rl, at(1 * H));
  } finally { console.log = quiet; }
  check("C1 composed: weekly reset survives the 5h cap (gate shut past 5h)", isLikelyNearClaudeUsageLimit(at(9 * H), WIN) === true);
  check("C1 composed: resume of the 5h park keeps the record", clearClaudeRateLimitIfResolved(at(9 * H), at(1 * H).toISOString()).reason === "reset-in-future");
}

// ---- F: fail closed ----
{
  writeState({ lastRateLimitAt: at(1 * H).toISOString(), lastResetsAt: "garbage" });
  check("F1 unparseable reset: readers fall to recency (limited)", isLikelyNearClaudeUsageLimit(at(2 * H), WIN) === true);
  check("F1 clearIfResolved still keeps an unparseable reset", clearClaudeRateLimitIfResolved(at(2 * H), T0.toISOString()).reason === "unparseable");
  writeState({ lastRateLimitAt: "garbage", lastResetsAt: at(1 * H).toISOString() });
  check("F2 unparseable hit leaves a parseable reset binding", bindingReset(readClaudeUsageState())?.getTime() === at(1 * H).getTime());
}

// ---- N: reset == now boundary unchanged per reader ----
{
  const reset = at(7 * H); // past hit+window, as the recording path hands the writer
  writeState({ lastRateLimitAt: T0.toISOString(), lastResetsAt: reset.toISOString() });
  check("N1 isLikelyNear at reset==now is still limited", isLikelyNearClaudeUsageLimit(reset, WIN) === true);
  check("N2 retry-after at reset==now is still the reset", getClaudeUsageLimitRetryAfter(reset, WIN)?.getTime() === reset.getTime());
  check("N3 expected-reset at reset==now is still undefined", getClaudeExpectedResetAt(reset) === undefined);
  check("N4 clearIfResolved at reset==now clears (reset-passed)", clearClaudeRateLimitIfResolved(reset, T0.toISOString()).reason === "reset-passed");
}

clearClaudeRateLimit();
fs.rmSync(process.env.LOOM_HOME, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);

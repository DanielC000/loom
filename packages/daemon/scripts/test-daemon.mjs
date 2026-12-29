// `pnpm --filter @loom/daemon test:daemon` — run the daemon's HERMETIC, claude-free test suite,
// isolated BY CONSTRUCTION: every test runs in its OWN fresh temp LOOM_HOME, on a non-4317 LOOM_PORT,
// with LOOM_TEST=1 set. So "run the daemon tests" can NEVER touch the prod db (~/.loom/loom.db) or the
// prod daemon on :4317 — the failure mode that wiped prod on 2026-06-04 (see test/_guard.mjs + the
// db.ts prod-guard). Each test ALSO arms its own guard (import "./_guard.mjs"), so this envelope is
// belt-and-suspenders, not the only line of defence.
//
// Run after a build (the tests import dist/):  pnpm --filter @loom/daemon build && pnpm --filter @loom/daemon test:daemon
//
// Tests are DISCOVERED by an explicit ALLOWLIST, not by "everything not positively excluded": a
// recursive walk of test/ (skipping the established non-test containers `fixtures/` and `census/` —
// child-process fixtures and the out-of-band census harness, neither ever hermetic tests) collects every
// `.mjs` file, then splits it two ways. A leading `_` on ANY path segment — the file's own name, or any
// containing directory (e.g. _guard.mjs, _tmp-fixture.mjs, or a whole _scratch/ directory) — marks an
// intentional helper and is silently excluded. Everything else MUST look like a real test — carry an
// assertion marker (`check(`/`assert`/`throw new Error`/`process.exit(1)`) — or discovery REFUSES
// LOUDLY, naming the file, instead of silently spawning it and recording a pass. This is on top of, and
// does not replace, the small NOT_HERMETIC denylist below for genuine tests that need a human-started
// isolated daemon and/or a real `claude` login — run those manually per the header comment in each file.
// Adding a new ordinary hermetic test file still needs no edit here: the allowlist is a derivation rule,
// not a static list.
// @decision b122c7d4 — a non-test file that merely imports cleanly and exits 0 is graded a silent PASS
// by this harness's exit-code grading (and by `node:test`, measured); discovery must REFUSE such a file
// loudly, never run it silently, and membership must stay an explicit allowlist, never inverted.
//
// @decision e7bcb0df — the walk above cannot audit itself: `HERMETIC` and the executed-path-set
// assertion below both derive from the SAME walk, so a file it fails to discover is silently absent
// from both and never noticed. `auditDiscoveryAgainstGit` (below) is the independent cross-check.
//
// Runs in a BOUNDED, port-safe worker pool (each test file is already hermetically isolated — own
// temp LOOM_HOME, own port — so this is embarrassingly-parallel). Pool size, in order:
// LOOM_GATE_TEST_CONCURRENCY env (explicit dial-up/down on a host you know can take it) ?? a bounded
// DEFAULT_CONCURRENCY (safe when unset — see its own doc below) — either way clamped to the
// MAX_CONCURRENCY ceiling (concurrent temp-SQLite DBs + in-process daemon boots thrash host
// resources past a point; incident: this exact command, run with no env override, starved a live
// self-hosting sibling service — card 301d8c01). Each test file run gets its own OS-reserved
// `LOOM_PORT` (`reserveHermeticPort`, test/_hermetic-port.mjs — card fc53ea74) rather than a
// `4400+laneIndex` literal: the OLD scheme avoided collisions only WITHIN one invocation of this
// script — two CONCURRENT invocations (e.g. two gates admitted at once under `maxConcurrentGates` >=
// 2, or two workers' own `run_gate` on the same repo, which `gate-semaphore.ts`'s `mergeRepoFree`
// deliberately leaves unguarded) independently computed the SAME port numbers for the same lane
// index. The OS-assigned port is unique at the instant it's reserved, across every process on the
// host, not just within this one.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanupPathSync } from "../test/_tmp-fixture.mjs";
import { reserveHermeticPort } from "../test/_hermetic-port.mjs";
import { reapStaleLoomTempDirs } from "./temp-reaper.mjs";
// Card f8b176f7 CR follow-up: deliberately NOT a top-level import. `git/worktrees.ts`'s
// `loadNotHermeticNames`/`loadExcludedTestDirNames` load THIS FILE as a real module (dynamic
// `import()`, not a parse) purely to read its NOT_HERMETIC/excluded-dir exports, from an
// arbitrary worktree — including test fixtures that mirror only this file's OWN direct siblings
// (see test/_emit-compare-fixtures.mjs's writeRealTestDaemonScript). A top-level import here would
// make loading this file for those two unrelated exports also require every transitive import to
// resolve, coupling this module's dependency graph to those loaders' fixture completeness for no
// reason — the exact defect a real gate run caught (op a450e3dd). Importing lazily, at the one call
// site that actually needs it, means loading this file for its exports alone never touches this
// module at all.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_DIR = path.join(__dirname, "..", "test");

// Gate-timing NDJSON schema history (row kinds: "file", "run-summary", "run-start", "host-sample").
// LOOM_HOME-relative, never the worktree (force-removed on merge); same schema as the committed
// investigation snapshot docs/investigations/6c1aadf7-daemon-suite-timing/data/per-file-timing.ndjson
// so the two stay concatenable; every row carries `runUid` as its join key; an unknown row kind is
// silently ignored by any reader that filters by `kind`, so each addition below is additive-only.
//
// @decision 17069e7e — per-file emission must reuse this exact schema, run on the normal gate path
// with no flag, and never treat the discovered-file count as stable — it moves within hours.
//
// @decision 05056168 — every row kind here must flush INCREMENTALLY, at the moment each file
// completes, never batched into a post-run loop, with a write-ahead "run-start" row appended before
// the first spawn — a SIGKILLed run must still leave a nameable in-flight file, not nothing at all.
//
// @decision a496166a — host-sample rows sample load PERIODICALLY via a delta, never a cumulative-CPU
// ranking (a Get-Process-style ranking conflates "ran a long time" with "is busy now"); lane count
// stays capped on the gates x lanes PRODUCT after an unbounded fallback starved a live sibling service.
//
// @decision afd51f5d — `diskProbeMs` on the host-sample row is a bulk-sequential-write latency probe
// against a fixed, in-place-overwritten file, never grown; a flat reading does not prove disk isn't
// the bottleneck for metadata-heavy I/O (git worktree / npm install), a different I/O shape.
//
// @decision 237aa3a9 — a failing "file" row's `failureDetail` attaches on the SAME per-file flush as
// the row itself (card 05056168), never a close-time pass, additive-only: presence of the key IS the
// failure signal, never inferred from a key that merely exists with a false-y value.
//
// @decision ec2d154b — the "run-summary" row's `hostLoadAggregates` is computed from the SAME
// in-memory sample arrays the human-readable summary lines already accumulate, additive-only, with
// every field null (never a fabricated 0) when its source array is empty for this run.
const LOOM_HOME = process.env.LOOM_HOME || path.join(os.homedir(), ".loom");
// Exported (card 2403d1bc) so a standalone reader (gate-timing-margin-report.mjs) can locate this
// SAME file without re-deriving the LOOM_HOME-relative path formula a second time.
export const GATE_TIMING_NDJSON = path.join(LOOM_HOME, "gate-timing", "daemon-per-file-timing.ndjson");
// Card afd51f5d: a FIXED, dedicated probe file — separate from GATE_TIMING_NDJSON, overwritten in place
// every sample tick, NEVER appended to and NEVER grows. See `diskProbeWriteMs`'s own doc for why this file
// exists and what it measures. Card fc53ea74: pid-qualified, mirroring card 6185fbfc's `runUid` fix for
// GATE_TIMING_NDJSON's own row-join collision — two concurrent test-daemon.mjs processes (two gates
// admitted at once under `maxConcurrentGates` >= 2) would otherwise overwrite the SAME shared file every
// sample tick, corrupting each other's disk-I/O sample (never a gating signal, but still a real
// diagnostics defect). Removed at the end of a normal run (see the tmpRoots cleanup below); a process that
// never reaches that point (a hard kill) leaves its own pid-named file behind — `sweepOrphanedDiskProbeFiles`
// below is what reclaims that one on a LATER run, so this is no longer silent, uncovered accumulation.
const DISK_PROBE_FILE = path.join(LOOM_HOME, "gate-timing", `.disk-probe-${process.pid}.bin`);
const DISK_PROBE_BYTES = 64 * 1024;
const DISK_PROBE_BUF = Buffer.alloc(DISK_PROBE_BYTES, 7);

// Card fc53ea74 (Code Review follow-up): best-effort sweep of ORPHANED pid-qualified DISK_PROBE_FILEs a
// prior, force-killed run left behind — a normal exit already removes its own file (see the tmpRoots
// cleanup below); this only ever finds one from a run that never got that far. Scoped STRICTLY to
// `.disk-probe-<pid>.bin` filenames directly under the SAME `gate-timing` dir DISK_PROBE_FILE lives in,
// never a blanket sweep. Liveness-checked the same way `_codex-real-spawn-lock.mjs`'s
// `isRecordedHolderDead` does (`process.kill(pid, 0)`, ESRCH = definitively gone, anything else = don't
// guess) — a pid that's still alive (including a concurrent sibling process, or this one) is left alone.
// Never throws: a failure here must never fail the suite run it precedes.
// `homeDir` defaults to the module-level LOOM_HOME (production behavior, unchanged) but is overridable so
// a test can exercise this against a synthetic directory without needing a fresh module instance (the
// SAME reason resolveEffectiveTimeoutMs's `cap` param is optional, above).
export function sweepOrphanedDiskProbeFiles(homeDir = LOOM_HOME) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(homeDir, "gate-timing"));
  } catch {
    return; // directory doesn't exist yet (first-ever run on this LOOM_HOME) — nothing to sweep
  }
  for (const name of entries) {
    const m = /^\.disk-probe-(\d+)\.bin$/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue; // never our own
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (err) {
      alive = err?.code !== "ESRCH";
    }
    if (!alive) {
      try { fs.unlinkSync(path.join(homeDir, "gate-timing", name)); } catch { /* best-effort */ }
    }
  }
}

// Card 17069e7e (CR follow-up, DIRECTIVE #3): tally, don't print, on each individual write failure. A
// single gate run calls `appendGateTimingRow` up to ~633 times (1 run-start + 1 run-summary + one per test
// file — card 05056168 added the run-start row and moved the per-file calls to fire incrementally, but the
// total call count is unchanged) — if `LOOM_HOME` were ever unwritable, warning ON EVERY CALL would print
// up to 633 near-identical lines to stderr. The merge gate surfaces only a bounded ~4KB stdout+stderr TAIL
// on rejection (see gate-runner.ts's OUTPUT_TAIL_BYTES); that many lines would push the actual failing
// test's assertion clean out of that tail — the failure mode of this OBSERVABILITY feature would destroy
// the diagnostic output of the very suite it observes. So: silently count here; the isMain block prints ONE
// summary warning (if any failures occurred at all), after every row for the run has been attempted. NEVER
// reintroduce a per-call console.warn in the catch below.
let gateTimingWriteFailureCount = 0;
let gateTimingWriteFailureLastMessage = null;

/** Best-effort NDJSON append — mkdir -p then append one JSON line. NEVER throws: a write failure (an
 *  unwritable LOOM_HOME, a full disk, a permissions issue on some CI runner) must not affect this gate's own
 *  pass/fail or exit code — an observability feature that can fail a gate is strictly worse than no
 *  observability feature. `filePath` is a parameter (not read from the module-level constant) so a test can
 *  point this at a scratch file instead of the real LOOM_HOME. Mirrors test/census/lib.mjs's own
 *  `appendNdjson` (not imported — this script has no existing dependency on that harness and one helper
 *  doesn't warrant creating one). */
export function appendGateTimingRow(filePath, record) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, JSON.stringify(record) + "\n");
  } catch (err) {
    gateTimingWriteFailureCount++;
    gateTimingWriteFailureLastMessage = err.message;
  }
}

/** Read-only tally of every `appendGateTimingRow` failure so far this process — `{count, lastMessage}`.
 *  Exported so the isMain block can print ONE summary warning (see the doc above) and so a test can assert
 *  on the count directly instead of scraping console output. Monotonic within a process (this script exits
 *  after each real gate invocation, so there is no cross-run contamination in production) — a test that
 *  triggers a failure must read the count BEFORE and AFTER its own block and assert the DELTA, since
 *  earlier test blocks in the same file may have already incremented it. */
export function gateTimingWriteFailureSummary() {
  return { count: gateTimingWriteFailureCount, lastMessage: gateTimingWriteFailureLastMessage };
}

/** Cheap, synchronous, no-added-subprocess host snapshot — matches test/census/lib.mjs's `hostSnapshot`
 *  field NAMES (so a row here is shape-compatible with the existing NDJSON), but `nodeLikeProcessCount`/
 *  `nodeLikeWorkingSetMB` are always `null` here (honest-null, not a guess): that census helper gets those
 *  via a `powershell`/`Get-Process` subprocess, and this file already has a standing rule against adding a
 *  subprocess for observability (see `createRssTracker`'s own scope-caveat doc above). */
export function cheapHostSnapshot() {
  return {
    ts: new Date().toISOString(),
    cpuCount: os.cpus().length,
    freeMemMB: Math.round(os.freemem() / 1e6),
    totalMemMB: Math.round(os.totalmem() / 1e6),
    nodeLikeProcessCount: null,
    nodeLikeWorkingSetMB: null,
  };
}

/** Card a496166a DoD-0: the delta-based CPU busy % between two `os.cpus()`-shaped readings — TRUE current
 *  host load, never the CUMULATIVE lifetime total this card's kickoff RETRACTED (`Get-Process | Sort CPU
 *  -Desc` ranks by cumulative CPU-seconds, which conflates "has run a long time" with "is busy right now" —
 *  the retracted claim ranked Spotify #1 at 35,567 CPU-seconds while a sampled-delta read showed it absent
 *  from the live top 12 entirely). Host-wide % busy = 1 - (summed idle-time delta / summed total-time
 *  delta) across every core, between the two snapshots. Pure and injectable-input so a test can drive it
 *  with synthetic `times` objects instead of asserting against the real, non-deterministic host.
 *  Returns null (never NaN/Infinity) when there's nothing meaningful to divide by — a zero-or-negative
 *  elapsed delta (two reads in the same tick, or a clock oddity) or a shape mismatch (different core count
 *  between the two readings, e.g. a CPU hot-plug) — rather than reporting a fabricated number. */
export function cpuBusyPctDelta(prevCpus, currCpus) {
  if (!Array.isArray(prevCpus) || !Array.isArray(currCpus) || prevCpus.length === 0 || prevCpus.length !== currCpus.length) {
    return null;
  }
  let idleDelta = 0;
  let totalDelta = 0;
  for (let i = 0; i < currCpus.length; i++) {
    const p = prevCpus[i].times;
    const c = currCpus[i].times;
    idleDelta += c.idle - p.idle;
    totalDelta += (c.user + c.nice + c.sys + c.idle + c.irq) - (p.user + p.nice + p.sys + p.idle + p.irq);
  }
  if (totalDelta <= 0) return null;
  return Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100));
}

/** Stateful wrapper around `cpuBusyPctDelta` + a real `os.cpus()` read, so the periodic sampler (the
 *  isMain run below) doesn't have to manage "what was the previous reading" itself. `readCpus` is
 *  injectable (defaults to the real `os.cpus`) so a test can drive deterministic synthetic readings
 *  instead of the real, non-deterministic host. The FIRST `sample()` call always returns `null` — there is
 *  no prior reading to delta against yet — never a fabricated 0% or 100%; every call after that returns
 *  the delta since the PREVIOUS `sample()` call, not since the sampler was created. */
export function createHostLoadSampler(readCpus = () => os.cpus()) {
  let prev = null;
  return {
    sample() {
      const curr = readCpus();
      const busyPct = prev ? cpuBusyPctDelta(prev, curr) : null;
      prev = curr;
      return busyPct;
    },
  };
}

/** Human-readable whole-run host-CPU-busy summary line (Card a496166a DoD-0) — same placement/posture as
 *  `formatRssFloorLine`/`formatMaxGapLine` below: printed unconditionally, pass or fail. The "SAMPLED
 *  DELTA, not cumulative" framing is baked INTO the line itself, not left to a caveat a reader can skip —
 *  this project was burned once already by a cumulative-CPU number read as load (see the card).
 *  `busyPctSamples` should already exclude the sampler's own null first reading (see createHostLoadSampler). */
export function formatHostLoadSummaryLine(busyPctSamples, intervalMs) {
  if (busyPctSamples.length === 0) {
    return `# host CPU busy — SAMPLED DELTA (not cumulative): 0 sample(s) with a valid delta @ ${intervalMs}ms (run too short for a second tick)`;
  }
  const min = Math.min(...busyPctSamples);
  const max = Math.max(...busyPctSamples);
  const mean = busyPctSamples.reduce((sum, v) => sum + v, 0) / busyPctSamples.length;
  return `# host CPU busy — SAMPLED DELTA (not cumulative), ${busyPctSamples.length} sample(s) @ ${intervalMs}ms: min ${min.toFixed(1)}% / mean ${mean.toFixed(1)}% / max ${max.toFixed(1)}%`;
}

// @decision afd51f5d — this disk probe is a bulk-sequential-write latency canary (fixed 64KB, one
// open+write+fsync+close per 5s tick against an in-place-overwritten file), chosen because both a
// subprocess-based OS counter and process-level I/O-operation counts were measured unusable here — a
// flat reading proves only that THIS write pattern wasn't queued, never that disk isn't the bottleneck
// for metadata-heavy I/O (git worktree add / npm install), a structurally different I/O shape.
export function diskProbeWriteMs(probeFilePath, buf, writeFn = defaultDiskProbeWrite) {
  const t0 = performance.now();
  try {
    writeFn(probeFilePath, buf);
  } catch {
    return null;
  }
  return performance.now() - t0;
}

function defaultDiskProbeWrite(probeFilePath, buf) {
  fs.mkdirSync(path.dirname(probeFilePath), { recursive: true });
  const fd = fs.openSync(probeFilePath, "w");
  try {
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Human-readable whole-run disk-probe-latency summary line — same placement/posture as
 *  `formatHostLoadSummaryLine` above: printed unconditionally, pass or fail. The "await-time PROXY, not a
 *  true queue-depth counter" framing is baked into the line itself for the same reason the CPU line bakes
 *  in "SAMPLED DELTA" — a reader must not mistake this for a real OS disk-queue metric.
 *  `probeMsSamples` should already exclude any null (failed-probe) samples. */
export function formatDiskProbeSummaryLine(probeMsSamples, intervalMs) {
  if (probeMsSamples.length === 0) {
    return `# disk probe write latency — AWAIT-TIME PROXY (not a true OS queue-depth counter): 0 sample(s) @ ${intervalMs}ms (run too short, or every probe failed)`;
  }
  const min = Math.min(...probeMsSamples);
  const max = Math.max(...probeMsSamples);
  const mean = probeMsSamples.reduce((sum, v) => sum + v, 0) / probeMsSamples.length;
  return `# disk probe write latency — AWAIT-TIME PROXY (not a true OS queue-depth counter), ${probeMsSamples.length} sample(s) @ ${intervalMs}ms: min ${min.toFixed(2)}ms / mean ${mean.toFixed(2)}ms / max ${max.toFixed(2)}ms`;
}

/** Nearest-rank p95 (never interpolated) over `samples`: sorts ascending and takes the value at
 *  `ceil(0.95 * n) - 1`, clamped into range. Returns `null` for an empty input rather than a fabricated
 *  number — same convention every other stat in this module already uses. Pure (no host reads), so a test
 *  can drive it with a fixed array instead of real, non-deterministic samples. */
function p95(samples) {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return sorted[idx];
}

/** @decision ec2d154b — sampleCount comes from `freeMemMBSamples.length` (the only never-null-filtered
 *  array) since it can exceed but never fall below the CPU/disk sample counts; every other field is
 *  `null`, never a fabricated 0, when its own source array is empty for this run. */
export function computeHostLoadAggregates(cpuBusyPctSamples, diskProbeMsSamples, freeMemMBSamples) {
  const mean = (arr) => (arr.length ? arr.reduce((sum, v) => sum + v, 0) / arr.length : null);
  const max = (arr) => (arr.length ? Math.max(...arr) : null);
  const min = (arr) => (arr.length ? Math.min(...arr) : null);
  return {
    sampleCount: freeMemMBSamples.length,
    cpuBusyPctMean: mean(cpuBusyPctSamples),
    cpuBusyPctP95: p95(cpuBusyPctSamples),
    cpuBusyPctMax: max(cpuBusyPctSamples),
    diskProbeMsP95: p95(diskProbeMsSamples),
    diskProbeMsMax: max(diskProbeMsSamples),
    freeMemMBMin: min(freeMemMBSamples),
  };
}

/** Card 90678ee9 DoD-5: the one population field this NDJSON was missing. `testCount` only says HOW MANY
 *  files ran, so a reader can't tell "the suite grew" from "the same suite got slower" — a peer project
 *  hit exactly this gap (a flat file-count field while the real cost driver was corpus CONTENT). Sums the
 *  on-disk BYTE size of every selected file's own source — cheap (fs.statSync, no read) and a direct proxy
 *  for suite content size, independent of file count. A selected name with no file on disk (mirrors
 *  runOne's own fs.existsSync skip) contributes 0, never throws.
 *  What this does NOT distinguish: two files of equal byte size can do wildly different amounts of real
 *  work (e.g. a loop bound by fixture/DB row count, not by lines of test code), so a rise in
 *  testSourceBytes at a flat testCount says "the suite's own source grew", not "the suite got slower" —
 *  those stay two different claims a reader must not conflate. */
export function computeTestSourceBytes(testDir, selected) {
  let total = 0;
  for (const name of selected) {
    try {
      total += fs.statSync(path.join(testDir, `${name}.mjs`)).size;
    } catch {
      // missing file — same as runOne's own skip path; contributes 0, never throws.
    }
  }
  return total;
}

/** Card 720bb7ad DoD-3: the caller's `opId`, threaded in via the `LOOM_GATE_OP_ID` env var — the daemon
 *  sets it (see `gateOpIdEnvOverride` in sessions/service.ts) on the child running `pnpm --filter
 *  @loom/daemon test:daemon` for a merge/deploy/worker-self-check gate (including a RETRY, which gets the
 *  SAME opId as the attempt it's retrying), so this run's own `kind:"run-summary"` NDJSON row can be
 *  joined back to the exact `gate_status`-visible op that produced it — closing the gap where two runs
 *  admitted close together (routine at `maxConcurrentGates>=2`) were indistinguishable by timestamp
 *  alone. `undefined` (never a fabricated empty string) when absent — a human's own local `pnpm --filter
 *  @loom/daemon test:daemon`, CI, or any other caller that never set the env var. Exported as its own pure
 *  function so a test can assert the read directly without spawning a real gate. */
export function gateTimingOpId() {
  return process.env.LOOM_GATE_OP_ID || undefined;
}

/** Card e2c8f5da — the gate KIND (merge/worker/dist-importer/landing-check/deploy), threaded in via the
 *  `LOOM_GATE_KIND` env var the daemon sets on every gate child (see `gateOpIdEnvOverride` in
 *  sessions/service.ts). A measurement that had to pool merge gates with worker run_gates
 *  (indistinguishable without the DB — the gap card 7639cc84 hit) can now discriminate off this row
 *  alone. `"ad-hoc"` (never a guess at one of the 5 real kinds) for any caller that never set the env
 *  var — a human's own local `pnpm --filter @loom/daemon test:daemon`, CI, or any other non-daemon-
 *  spawned run. Exported as its own pure function so a test can assert the read directly without
 *  spawning a real gate. */
export function gateTimingRunKind() {
  return process.env.LOOM_GATE_KIND || "ad-hoc";
}

/** Card e2c8f5da — the resolved `LOOM_GATE_CONCURRENT_CAP` the daemon stamped on this gate child (see
 *  `gateOpIdEnvOverride`) — the daemon-wide gate concurrency this run competed for admission under, never
 *  to be confused with `LOOM_GATE_TEST_CONCURRENCY`/`DEFAULT_CONCURRENCY`/`EFFECTIVE_POOL_SIZE`, which
 *  size the test POOL within this one run. `null` (never a guessed default, e.g.
 *  `resolveGateCapFromEnv`'s own fallback-to-2) when absent or unparseable — same "never a guess" posture
 *  as `gateTimingRunKind` above: an ad-hoc run's absent cap must read as absent, not silently collide
 *  with a real cap-2 run's own population. Exported as its own pure function for the same reason as
 *  `gateTimingOpId`. */
export function gateTimingConcurrentCap() {
  const raw = process.env.LOOM_GATE_CONCURRENT_CAP;
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Card 22d995ca: a DECLARED WARNING is a test's own `console.log("WARN  <message>")` line — the SAME
 *  two-space convention `check()` already uses for `PASS  `/`FAIL  ` (see codex-transcript-real-spawn.mjs's
 *  `reportGracefulStopExitCode`, the motivating case: a KNOWN, non-blocking accommodation that must stay
 *  visible even when the file it lives in exits 0). Scanned across EVERY result's full captured `stdout`,
 *  pass or fail alike — unlike a `FAIL` line, a PASSING file's own stdout is otherwise discarded entirely
 *  once this run finishes, which was the actual defect: a non-blocking warning survived nowhere once the
 *  file it lived in started passing. Exported as its own pure function (card e2c8f5da) so a test can
 *  exercise the scan directly against a synthetic fixture `results` array — no real spawn needed. */
export const WARN_LINE_RE = /^WARN {2}(.+)$/;
export function collectDeclaredWarnings(results) {
  return results
    .map((r) => ({ name: r.name, lines: (r.stdout ?? "").split("\n").filter((l) => WARN_LINE_RE.test(l)) }))
    .filter((w) => w.lines.length > 0);
}

/** Pure: the slowest `n` TIMED results (skipped/never-run entries have no `durationMs` and are excluded),
 *  descending. Exported so a test can drive it against synthetic result arrays directly. */
export function topSlowestFiles(results, n = 20) {
  return results
    .filter((r) => typeof r.durationMs === "number")
    .slice()
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, n);
}

/** Card 05056168: pure set-difference — given `selected` (a "kind":"run-start" row's file list) and
 *  `completedNames` (the names with a matching "kind":"file" row for the same runUid), returns the names
 *  that never got one, in `selected`'s original order. On a run that terminated normally this is always
 *  empty (every selected file has a completion row); on a run killed mid-flight, it names the file(s) that
 *  were in progress at the moment it died. Exported so a test — or a future reader of the raw NDJSON — can
 *  compute this directly instead of duplicating the set-difference. */
export function neverCompletedFiles(selected, completedNames) {
  const completed = new Set(completedNames);
  return selected.filter((name) => !completed.has(name));
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Pure formatter for the human-readable gate-path summary (DoD-2): aggregate timed test time, wall-clock,
 *  and the slowest `topN` files. Returns an array of lines (never prints itself) so a test can assert the
 *  content directly. Printed UNCONDITIONALLY (pass or fail), same placement as the existing RSS-floor/
 *  max-gap lines — never behind a flag. */
export function formatGateTimingSummaryLines(results, wallClockMs, { topN = 20 } = {}) {
  const timed = results.filter((r) => typeof r.durationMs === "number");
  const aggregateMs = timed.reduce((sum, r) => sum + r.durationMs, 0);
  const lines = [
    `# per-file test timing — aggregate ${formatSeconds(aggregateMs)} across ${timed.length} file(s), wall-clock ${formatSeconds(wallClockMs)}`,
  ];
  const slowest = topSlowestFiles(results, topN);
  if (slowest.length) {
    lines.push(`# slowest ${slowest.length} file(s):`);
    slowest.forEach((r, i) => {
      lines.push(`   ${String(i + 1).padStart(2)}. ${formatSeconds(r.durationMs).padStart(6)}  ${r.name}`);
    });
  }
  return lines;
}

// Exported so an out-of-band census/probe harness (test/census/*) can import the REAL exclusion list
// instead of keeping its own copy — a duplicated copy is exactly the shared-unit-divergence anti-pattern
// this codebase keeps paying for (see card ec7983c6's 116-copy SeamHost fixture).
// mgmt-surface / platform-scope / scheduler REMOVED (card 76388dcb): all three were only excluded as
// collateral from the same loopback-guard breakage 4f1d4276 fixed on profiles-rest.mjs (card 4ff9a073,
// 2026-08-07 — a REAL spawned daemon 401s every unauthenticated non-GET /api/* write). None of the three
// need a real `claude` spawn or mutate shared state — read `gateway-loopback.key` after the daemon is up
// and send it as `Authorization: Bearer`, same fix, same pattern (see test/_loopback-auth.mjs). Verified
// green (exit 0) against a fresh isolated daemon before removal.
// mcp-scope REMOVED: rewritten to build TaskMcpRouter in-process over InMemoryTransport.
// @decision 44b7774a — do not reintroduce a live-daemon/LOOM_PORT spawn in that file.
export const NOT_HERMETIC = new Set([
  "integration-e2e", "orchestration-e2e", "manager-live", "messaging", "orch-scope",
  "orch-spawn", "recycle", "scheduler-drain",
  "scheduler-disabled", "usage-limit-detect", "usage-limit-resume", "worker-report", "autonomy-rails",
  "busy-flag", "merge-gate", "board-consistency", "skills-e2e",
  "merge-confirm-slow-gate-pending", // ~20s wall-clock (a real 15s gate) + needs a manually-started daemon
  "web-build-no-orphans", // mutates the REAL packages/web/src/main.tsx + rebuilds the shared packages/web/dist
  // 2-3x (~5-20s each) to exercise turbo's actual cache — would race codescape-privacy-guard.mjs (which
  // reads that same dist) if run concurrently. Run manually per its own header comment.
  "disallow-harness-scheduling-tools-real-spawn", // card 7a624213: spawns TWO real, authenticated `claude`
  // processes and spends a real model turn on EACH — on the owner's Windows host `claude auth status`
  // passes, so left hermetic-discovered this would run on EVERY merge gate: an unapproved recurring spend
  // on the owner's account, plus a new flake surface (auth expiry, rate limits, network) inside a suite
  // that already runs concurrent lanes. UNLIKE the codex-real-spawn family (CODEX_REAL_SPAWN_BASENAMES,
  // scheduled as its own separate, locked gate step) this file has no such scheduling — it is proof-once,
  // manual-only. Its own header carries the exact run command + the evidence from the run that proved this
  // card's fix. Run manually per its own header comment.
  "loom-home-write-deny-real-spawn", // card 37310431: same cost/flake rationale as
  // disallow-harness-scheduling-tools-real-spawn above (one real, authenticated `claude` process, one real
  // model turn) — proof-once, manual-only, not scheduled. Run manually per its own header comment.
  "bash-loom-home-guard-real-spawn", // card da1a4a1b: one real, authenticated `claude` process, one real
  // model turn — same cost/flake rationale as the real-spawn files above — proof-once, manual-only, not
  // scheduled. Run manually per its own header comment.
  "claude-md-external-import-dialog-real-spawn", // card b180791a: same cost/flake rationale as the two
  // entries above (two real, authenticated `claude` processes, two real model turns, each with a bounded
  // 60s+120s poll budget — materially longer wall-clock than the other real-spawn files) — proof-once,
  // manual-only, not scheduled. Run manually per its own header comment; re-run after a `claude` CLI
  // upgrade, same re-measure posture as every other real-spawn file in this list.
  "instructions-loaded-real-spawn", // card 8c70e33c: one real, authenticated `claude` process, one real
  // model turn — same cost/flake rationale as the real-spawn files above — proof-once, manual-only, not
  // scheduled. Run manually per its own header comment; re-run after a `claude` CLI upgrade (the
  // InstructionsLoaded hook's own existence/field names are an engine behavior, not Loom's own code).
  "env-isolation-real-spawn", // card fafae623 Code Review round 1 (reviewer b5883c03), item B2: one
  // real, authenticated `claude` process, one real MCP handshake — same cost/flake rationale as the
  // real-spawn files above (an unapproved recurring spend on the owner's account on every merge gate) —
  // proof-once, manual-only, not scheduled. Run manually per its own header comment; re-run after a
  // `claude` CLI upgrade (the stdio-MCP-spawn env-inheritance behavior this proves is the engine's own).
]);

// Directories that are established non-test containers under test/ — never descended into by the
// allowlist walk, so a file inside either can never be discovered as a test candidate regardless of its
// own name or shape. `fixtures/` holds child-process fixture scripts spawned BY tests (some carry
// assertion-marker-shaped code — e.g. a fixture that calls `process.exit(1)` to simulate a failing
// child — which would otherwise false-positive as a "missing helper" violation below). `census/` is the
// out-of-band suite-flake census harness (its own `lib.mjs`, phase*.mjs probes, `fixtures/`, `raw/` logs)
// — a sibling investigation, not part of this gate.
//
// @decision d67725c1 — hand-deriving this discovered-test count (`git ls-tree`/`grep -c`, or any
// tracked-file count) is UNSUPPORTED and WILL drift; `HERMETIC.length` (or `--count`) is authoritative.
// @decision 815b4b30 — Exported so worktrees.ts's emit-compare classifier imports this Set directly,
// never a hand-copied second list.
export const EXCLUDED_DIR_NAMES = new Set(["fixtures", "census"]);

// A discovered file not underscore-prefixed must carry at least one of these to count as a real test.
// Card b122c7d4's census verified the marker set against test/'s top-level .mjs files at that commit:
// 629 top-level files MATCHED a marker. That is a DIFFERENT population from "hermetic" — 629 counts every
// top-level .mjs that matched, before NOT_HERMETIC exclusion; the actually-hermetic count at that same
// commit was 592 (card e7bcb0df: the original comment here conflated the two figures — don't reintroduce
// that when re-verifying this marker set later).
const ASSERTION_MARKERS = [/\bcheck\(/, /\bassert\b/, /throw new Error/, /process\.exit\(1\)/];

function looksLikeTest(source) {
  return ASSERTION_MARKERS.some((re) => re.test(source));
}

// True if ANY path segment — the file's own name, or any containing directory — starts with "_". Card
// e7bcb0df GAP 2: checking only the file's basename let a file inside an underscore-prefixed DIRECTORY
// (e.g. test/_fixtures/x.mjs — "_fixtures" != the exact-match EXCLUDED_DIR_NAMES entry "fixtures") through
// as a discovery candidate; a marker-less file there refused the whole gate. This makes the enforced rule
// match the convention as humans actually read it — underscore-prefix a whole helper directory, not just
// individual files.
function isUnderscoreExcluded(rel) {
  return rel.split("/").some((segment) => segment.startsWith("_"));
}

// Shared recursive `.mjs` collector. `skipDir(name)` is checked at every level of the recursion (so it
// applies at any depth, not just the top) and decides whether to descend into a given directory at all.
// Returns paths relative to `base`, POSIX-separated (stable/portable name shape regardless of nesting).
function walkMjsFilesImpl(dir, skipDir, base) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDir(entry.name)) continue;
      out.push(...walkMjsFilesImpl(full, skipDir, base));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".mjs")) {
      out.push(path.relative(base, full).split(path.sep).join("/"));
    }
  }
  return out;
}

// Recursively collect every `.mjs` file under `dir`, skipping EXCLUDED_DIR_NAMES subtrees entirely — the
// production discovery walk, unchanged from before card e7bcb0df.
function walkMjsFiles(dir, base = dir) {
  return walkMjsFilesImpl(dir, (name) => EXCLUDED_DIR_NAMES.has(name), base);
}

// A FULLY RAW walk — no directory exclusions at all, not even EXCLUDED_DIR_NAMES. Used ONLY by
// `auditDiscoveryAgainstGit` below (card e7bcb0df), which cross-checks the discovery walk's TRAVERSAL
// against git's own tracked-file list at a layer with NO classification logic on either side. Applying
// EXCLUDED_DIR_NAMES here would make the git reference inherit the production walk's own exclusion
// decision, and a traversal bug in `walkMjsFiles` (as opposed to a bug in what it deliberately excludes)
// would then no longer be catchable — the two sides would still compare equal.
function walkAllMjsFiles(dir, base = dir) {
  return walkMjsFilesImpl(dir, () => false, base);
}

// The allowlist derivation (card b122c7d4): walk `testDir`, split into silently-excluded helpers (a
// leading `_` on any path segment — card e7bcb0df) and candidates. Every candidate must `looksLikeTest`;
// one that doesn't is a VIOLATION — named and returned, never silently run and never silently dropped.
// `hermetic` is `candidates minus notHermetic`, using the SAME bare-name shape existing callers
// (NOT_HERMETIC, TEST_TIMEOUT_OVERRIDES) already key on — for every file that lives at test/ top level
// (all of them, today) the name is unchanged from before this card. Exported so a test can
// positive/negative-control this logic directly, against a synthetic directory, instead of a duplicated
// copy silently drifting from the real thing.
// Return shape is additive-only across changes (card fa52f555 added `notHermeticNames`) — existing
// callers destructure `{ hermetic, violations }` by name, so a new key never breaks them.
export function discoverHermeticTests(testDir, notHermetic = NOT_HERMETIC) {
  const violations = [];
  const hermetic = [];
  const notHermeticNames = [];
  for (const rel of walkMjsFiles(testDir).sort()) {
    if (isUnderscoreExcluded(rel)) continue;
    const name = rel.slice(0, -".mjs".length);
    if (notHermetic.has(name)) { notHermeticNames.push(name); continue; }
    const source = fs.readFileSync(path.join(testDir, rel), "utf8");
    if (!looksLikeTest(source)) { violations.push(rel); continue; }
    hermetic.push(name);
  }
  return { hermetic, violations, notHermeticNames };
}

// @decision d67725c1 — a test-shaped file inside an EXCLUDED_DIR_NAMES subtree runs NEVER and
// SILENTLY unless it declares `loom:gate-exempt:`/`loom:not-a-test:` with a non-empty reason.
const EXCLUDED_DIR_MARKER_RE = /loom:(gate-exempt|not-a-test):[ \t]*(.*)/;

function parseExcludedDirMarker(source) {
  const match = EXCLUDED_DIR_MARKER_RE.exec(source);
  if (!match) return null;
  const reason = match[2].trim();
  if (!reason) return null; // marker present but no reason — treated as undeclared, per the doc above.
  return { type: match[1], reason };
}

// Walks the FULL tree (`walkAllMjsFiles` — the same raw layer `auditDiscoveryAgainstGit` uses), keeps
// only paths inside an excluded-dir subtree, applies the SAME underscore-exclusion precedence as the main
// walk (an underscore-prefixed helper already declares itself — no marker needed), then classifies every
// remaining test-shaped file by its marker. Exported so the regression test can drive it against a
// synthetic directory, same pattern as `discoverHermeticTests`/`auditDiscoveryAgainstGit`.
export function findExcludedDirTestShapedFiles(testDir, excludedDirNames = EXCLUDED_DIR_NAMES) {
  const violations = [];
  const declared = { gateExempt: [], notATest: [] };
  for (const rel of walkAllMjsFiles(testDir).sort()) {
    const parentSegments = rel.split("/").slice(0, -1);
    if (!parentSegments.some((seg) => excludedDirNames.has(seg))) continue;
    if (isUnderscoreExcluded(rel)) continue;
    const source = fs.readFileSync(path.join(testDir, rel), "utf8");
    if (!looksLikeTest(source)) continue;
    const marker = parseExcludedDirMarker(source);
    if (marker?.type === "gate-exempt") { declared.gateExempt.push(rel); continue; }
    if (marker?.type === "not-a-test") { declared.notATest.push(rel); continue; }
    violations.push(rel);
  }
  return { violations, declared };
}

// Runs a read-only, local git command with an EXPLICIT cwd (never `process.cwd()`) and returns its
// stdout, or throws with a clear message. Used only by `auditDiscoveryAgainstGit` below; never mutates
// the repo. GIT_TERMINAL_PROMPT=0 + a short timeout are cheap insurance against ever hanging the gate on
// what should always be an instant local read.
function runGitReadOnly(args, cwd) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error) {
    throw new Error(`git ${args.join(" ")} (cwd ${cwd}) failed to run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} (cwd ${cwd}) exited ${result.status}: ${(result.stderr || "").trim()}`);
  }
  return result.stdout;
}

// An INDEPENDENT cross-check of the discovery walk's TRAVERSAL against git's own tracked-file list —
// `git ls-files` is a genuinely independent second opinion on which files exist under test/, catching a
// class of under-discovery bug the post-run executed-path-set assertion cannot (see its own doc above).
// @decision e7bcb0df — anchor via `git rev-parse --show-toplevel` with an explicit `cwd` (an unanchored,
// unvalidated reference can pass VACUOUSLY from a wrong cwd); a zero-size reference is a hard error, not
// an empty comparison; compare at the RAW enumeration layer only — filtering by this walk's own
// classification rules re-shares its bug one layer down. Tracked-files-only: no cover for an untracked
// new test.
//
// Reports both directions, named: `inGitNotWalked` (git-tracked, walk never saw it — fatal) and
// `walkedNotInGit` (walk saw it, git doesn't track it — a normal untracked local-dev state, a warning).
export function auditDiscoveryAgainstGit(testDir) {
  const realTestDir = fs.realpathSync.native(testDir);
  const repoRootRaw = runGitReadOnly(["rev-parse", "--show-toplevel"], realTestDir).trim();
  if (!repoRootRaw) {
    throw new Error(`git rev-parse --show-toplevel returned nothing for ${realTestDir} — cannot anchor the discovery audit`);
  }
  const repoRoot = fs.realpathSync.native(repoRootRaw);
  const relTestDir = path.relative(repoRoot, realTestDir).split(path.sep).join("/");
  // `git ls-files -- ""` is a git error ("empty string is not a valid pathspec"), not an empty result —
  // the edge case where testDir IS the repo root itself (relTestDir === "") needs "." instead.
  const lsOutput = runGitReadOnly(["ls-files", "--", relTestDir === "" ? "." : relTestDir], repoRoot);
  const tracked = lsOutput.split("\n").map((line) => line.trim()).filter(Boolean);
  if (tracked.length === 0) {
    throw new Error(`git ls-files reported ZERO tracked files under "${relTestDir || "."}" (repo root ${repoRoot}) — refusing to treat an empty reference set as a valid comparison`);
  }
  const prefix = relTestDir === "" ? "" : `${relTestDir}/`;
  const gitMjs = new Set(
    tracked.filter((rel) => rel.startsWith(prefix) && rel.endsWith(".mjs")).map((rel) => rel.slice(prefix.length)),
  );
  // The `tracked.length === 0` check above only guards that git tracks SOMETHING under testDir — it does
  // NOT guard that any of it is `.mjs`. `gitMjs` is the reference the comparison below actually consumes,
  // so THAT is the set that must not be silently empty: a directory git tracks non-.mjs files under (e.g.
  // a `src/` full of `.ts`) would otherwise pass `tracked.length === 0` and then compare two empty sets as
  // a clean pass — the same vacuous-pass shape this whole check exists to prevent, one level in. A
  // distinct message from the "zero tracked files at all" case above: that one means the pathspec/anchor
  // itself is broken; this one means the anchor is fine but nothing here is even candidate material.
  if (gitMjs.size === 0) {
    throw new Error(`git tracks ${tracked.length} file(s) under "${relTestDir || "."}" (repo root ${repoRoot}) but NONE are .mjs — refusing to treat an empty .mjs reference set as a valid comparison`);
  }
  const walked = new Set(walkAllMjsFiles(realTestDir));

  const inGitNotWalked = [...gitMjs].filter((rel) => !walked.has(rel)).sort();
  const walkedNotInGit = [...walked].filter((rel) => !gitMjs.has(rel)).sort();
  return { inGitNotWalked, walkedNotInGit };
}

// Card 05724a32: `--count`/`--list`/`--help` were the only recognized flags, but an unrecognized one
// (a typo, e.g. `--nope`) fell straight through to a full suite run — ~20min of CPU, silently, since the
// broken invocation and a bare `node scripts/test-daemon.mjs` produced identical observable behaviour.
// Pure classifier, exported so a test can exercise every outcome directly against the REAL flag set —
// never a hand-copied duplicate that could drift — without spawning this script as a subprocess (which
// for the "no flags" case would nest an entire hermetic-suite run inside a test).
// Card ce02e7e5: `--codex-real-spawn`/`--no-codex-real-spawn` are PRESETS over the codex real-spawn
// family (`CODEX_REAL_SPAWN_BASENAMES`, the single source of truth in `test/_codex-real-spawn-lock.mjs`)
// — shorthand for `--only=<that list>`/`--exclude=<that list>` that reads the array itself at run time
// (see `resolveSelectionForCliMode` below) rather than a second, hardcoded copy of the 7 (as of this
// writing) basenames that could silently drift from it the way a hand-authored `gateCommand` string
// already had (card 3791b14e's own history of this exact array growing unnoticed). Exact-match, so they
// belong in this Set, not KNOWN_CLI_VALUE_PREFIXES below.
export const KNOWN_CLI_FLAGS = new Set(["--count", "--list", "--help", "-h", "--codex-real-spawn", "--no-codex-real-spawn"]);

// Card 6185fbfc: a SEPARATE selection capability, decoupled from any change to the real gate command
// (this card's own resolution left the gate command unchanged — see its body). `--only=`/`--exclude=`
// name a comma-separated subset of the DISCOVERED hermetic set by bare name; `--concurrency=` overrides
// the pool size for just this invocation, without touching the env var. Several open measurement cards
// (f1043732, cfcc0946, 0bafbe35, c062a307) want exactly this: run a named subset at a chosen concurrency
// without a hand-rolled recipe. Value-bearing, so recognized by PREFIX (the value varies per
// invocation) rather than exact membership in KNOWN_CLI_FLAGS above — kept as a SEPARATE set so the
// existing exact-match flags and their own test assertions are untouched by this addition.
// @decision cee17efe — `--only-file=<path>` delivers the `--only=` selection out of band (a newline-
// separated file) so a large generated run set never hits cmd.exe's command-line length limit.
export const KNOWN_CLI_VALUE_PREFIXES = ["--only=", "--only-file=", "--exclude=", "--concurrency="];

function parseValueFlag(argv, prefix) {
  const token = argv.find((a) => a.startsWith(prefix));
  return token === undefined ? undefined : token.slice(prefix.length);
}

// Card cee17efe: pure parsing of `--only-file=`'s file CONTENT (one name per line, blank lines ignored,
// surrounding whitespace trimmed) — kept separate from the actual `fs.readFileSync` call (done once, at
// the `isMain` call site below) so a test can exercise the parsing rule directly against a string, never
// a real file on disk.
export function parseOnlyFileNames(content) {
  return content.split("\n").map((s) => s.trim()).filter(Boolean);
}

// A positive integer only — "0", "-1", "abc", "1.5" are all invalid. `undefined` means "flag omitted"
// (the caller must not confuse that with an invalid value that was actually given).
function parseConcurrencyValue(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : NaN;
}

export function classifyCliArgs(argv) {
  if (argv.some((a) => a === "--help" || a === "-h")) return { mode: "help" };
  const unrecognized = argv.filter(
    (a) => !KNOWN_CLI_FLAGS.has(a) && !KNOWN_CLI_VALUE_PREFIXES.some((p) => a.startsWith(p)),
  );
  const concurrencyRaw = parseValueFlag(argv, "--concurrency=");
  const concurrency = concurrencyRaw === undefined ? null : parseConcurrencyValue(concurrencyRaw);
  if (concurrencyRaw !== undefined && Number.isNaN(concurrency)) {
    // A recognized flag with an unusable value is exactly as dangerous as an unrecognized one (card
    // 05724a32's own point) — name the whole token so the reader sees exactly what was rejected.
    unrecognized.push(`--concurrency=${concurrencyRaw} (must be a positive integer)`);
  }

  const onlyRaw = parseValueFlag(argv, "--only=");
  const onlyFilePath = parseValueFlag(argv, "--only-file=") ?? null;
  const excludeRaw = parseValueFlag(argv, "--exclude=");
  const wantsCodexOnly = argv.includes("--codex-real-spawn");
  const wantsCodexExclude = argv.includes("--no-codex-real-spawn");
  // Card cee17efe: --only= and --only-file= are two delivery mechanisms for the SAME selection — refuse
  // the ambiguous combination loudly rather than silently picking a winner, same posture as every other
  // "a recognized token can still be rejected" check in this function.
  if (onlyRaw !== undefined && onlyFilePath !== null) {
    unrecognized.push("--only= and --only-file= cannot be combined (ambiguous selection source)");
  }
  // Card ce02e7e5: fail loudly on an ambiguous combination rather than silently picking a winner — same
  // "a recognized token can still be rejected" posture as the --concurrency= value check above.
  if (wantsCodexOnly && wantsCodexExclude) {
    unrecognized.push("--codex-real-spawn and --no-codex-real-spawn (mutually exclusive)");
  } else if ((wantsCodexOnly || wantsCodexExclude) && (onlyRaw !== undefined || onlyFilePath !== null || excludeRaw !== undefined)) {
    unrecognized.push("--codex-real-spawn/--no-codex-real-spawn cannot be combined with --only=/--only-file=/--exclude=");
  }
  if (unrecognized.length) return { mode: "error", unrecognized };

  const only = onlyRaw ? onlyRaw.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const exclude = excludeRaw ? excludeRaw.split(",").map((s) => s.trim()).filter(Boolean) : null;
  return {
    mode: (argv.includes("--count") || argv.includes("--list")) ? "count" : "run",
    only,
    // Card cee17efe: a bare path string only — reading it is the `isMain` call site's job (keeps this
    // classifier pure/sync, no fs access, so a test can exercise it with no file on disk at all).
    onlyFilePath,
    exclude,
    concurrency,
    // Card ce02e7e5: "only" | "exclude" | null — resolved against the REAL CODEX_REAL_SPAWN_BASENAMES
    // array by `resolveSelectionForCliMode` below, never hardcoded here (this classifier stays pure/sync
    // and has no access to that array — see that function's own doc for why).
    codexRealSpawnPreset: wantsCodexOnly ? "only" : wantsCodexExclude ? "exclude" : null,
  };
}

// Card 6185fbfc: resolve the actual RUN SET from the discovered `hermetic` list plus an optional
// --only=/--exclude= selection. Pure + exported so a test can exercise every combination directly,
// never by spawning this whole script (which for "no selection" would nest a full suite run inside a
// test — the same reasoning `classifyCliArgs`/`discoverHermeticTests` already established). Returns
// `{ selected, error }` — `error` is a human-readable refusal reason (an --only/--exclude name that
// isn't in `hermetic`, or a selection that empties the run set to zero) with `selected: null` in that
// case; this function never calls `process.exit` itself, so a test can assert the refusal reason
// without spawning a subprocess. When neither `only` nor `exclude` is given, `selected` is the SAME
// array reference as `hermetic` (not a copy) — the caller uses that reference equality to decide
// whether to print a "selection active" line, so the default (no-argv) path never gains one.
export function resolveSelection(hermetic, { only, exclude } = {}) {
  const hermeticSet = new Set(hermetic);
  let selected = hermetic;
  if (only) {
    const unknown = only.filter((name) => !hermeticSet.has(name));
    if (unknown.length) {
      return { selected: null, error: `--only names ${unknown.length} file(s) not in the discovered hermetic set: ${unknown.join(", ")}` };
    }
    selected = only;
  }
  if (exclude) {
    const unknown = exclude.filter((name) => !hermeticSet.has(name));
    if (unknown.length) {
      // A typo'd --exclude name would otherwise silently fail to exclude anything — exactly the class
      // of silent-coverage bug this gate exists to prevent elsewhere (DISCOVERY_VIOLATIONS etc.).
      return { selected: null, error: `--exclude names ${unknown.length} file(s) not in the discovered hermetic set: ${unknown.join(", ")}` };
    }
    const excludeSet = new Set(exclude);
    selected = selected.filter((name) => !excludeSet.has(name));
  }
  if (selected.length === 0) {
    return { selected: null, error: "--only/--exclude selected ZERO tests — refusing to report a green run that ran nothing" };
  }
  return { selected, error: null };
}

// Card ce02e7e5: resolves `cliMode` (from `classifyCliArgs` above) into the actual `resolveSelection`
// call, applying the `--codex-real-spawn`/`--no-codex-real-spawn` presets when set. `codexRealSpawnBasenames`
// is an explicit PARAMETER — never closed over a module-level constant — which is what makes a preset
// PROVABLY read the array rather than a re-hardcoded copy: a test can pass a synthetic array (with a
// planted fake member) and observe the resulting selection change accordingly, without spawning this
// script or touching the real `test/_codex-real-spawn-lock.mjs`. The real caller (isMain, below) passes
// the REAL, dynamically-imported `CODEX_REAL_SPAWN_BASENAMES`.
// `--codex-real-spawn` is exactly `--only=<codexRealSpawnBasenames>`; `--no-codex-real-spawn` is exactly
// `--exclude=<codexRealSpawnBasenames>` — so `resolveSelection`'s own unknown-name/empty-selection
// refusals (card 6185fbfc) apply unchanged: a `codexRealSpawnBasenames` entry that isn't in `hermetic`
// (e.g. a lock-file basename with no matching test/ file) is refused loudly, exactly like a typo'd --only=.
export function resolveSelectionForCliMode(hermetic, cliMode, codexRealSpawnBasenames) {
  if (cliMode.codexRealSpawnPreset === "only") {
    return resolveSelection(hermetic, { only: codexRealSpawnBasenames });
  }
  if (cliMode.codexRealSpawnPreset === "exclude") {
    return resolveSelection(hermetic, { exclude: codexRealSpawnBasenames });
  }
  return resolveSelection(hermetic, { only: cliMode.only, exclude: cliMode.exclude });
}

// @decision e6e55f7a — this samples/prints whole-run peak-RSS + max inter-event gap (own process
// tree, own labeled scope) so it's never hand-reconstructed again; observation-only, zero behavior change.
// @decision f1043732 — RUNNER-ONLY RSS scope is permanent: whole-tree via IPC was implemented then
// REVERTED (crashes via node-pty#952's ConPTY kill race) — do not re-attempt by excluding files by name.
//
// `readRssBytes` is injectable so a hermetic test can drive this with synthetic readings instead of
// asserting real, non-deterministic process memory.
export function createRssTracker(readRssBytes = () => process.memoryUsage().rss) {
  let sampleCount = 0;
  let floorBytes = 0;
  return {
    sample() {
      sampleCount++;
      const rss = readRssBytes();
      if (rss > floorBytes) floorBytes = rss;
      return rss;
    },
    sampleCount: () => sampleCount,
    floorBytes: () => floorBytes,
  };
}

// Max gap between successive entries of a timestamp series (ms, same unit as `performance.now()`).
//
// @decision b6ab2521
//
// DESCRIPTIVE ONLY (retiring `f1043732`'s original stall-detector framing): a genuinely
// HUNG long-running unit and a HEALTHY long-running unit produce the IDENTICAL reading, because this
// measures gaps between COMPLETION events and a hang-in-progress emits none — so this number can never
// discriminate the failure case from the healthy one, and no threshold derived from it is a stall verdict
// or a safety margin, however superficially it resembles the liveness notion `GATE_EXTEND_IDLE_MS`
// reasons about. See `formatMaxGapLine` for the caveat as it must appear IN the output itself, not just
// here. Fewer than 2 timestamps means there's no gap to measure yet — 0, not NaN or a thrown error.
export function maxGapMs(timestamps) {
  if (timestamps.length < 2) return 0;
  let max = 0;
  for (let i = 1; i < timestamps.length; i++) {
    const gap = timestamps[i] - timestamps[i - 1];
    if (gap > max) max = gap;
  }
  return Math.round(max);
}

// Both formatters are exported so a test can assert the qualifier wording survives verbatim — a sampled
// max that reads like a measured peak is exactly the kind of number this project has been burned by
// (see the card): "highest OBSERVED, not a proven peak", the sample count + interval, and the scope
// (runner process only, not the full tree) all belong IN the line, not in a caveat someone can truncate
// away. `partial` (manager follow-up to the card) marks a number captured on the CRASH path — the harness
// itself died before the run completed normally, so sampling stopped early and the true floor/gap may be
// higher than what was actually observed. A crash-path number must never read identically to a clean-path
// one — a lower-confidence max deserves its own, visibly different label, not the same line reused.
// `formatMaxGapLine` additionally (card b6ab2521) bakes an UNDETERMINED verdict into the line itself — a
// reader who only sees this one line, with no access to this comment or any doc, must still be told the
// number cannot support a stall verdict or a margin. "Prefer UNDETERMINED to a wrong reason," implemented
// in the instrument, not left to a caveat elsewhere that a reader can skip.
export function formatRssFloorLine(sampleCount, intervalMs, floorBytes, { partial = false } = {}) {
  const mb = floorBytes / (1024 * 1024);
  const partialNote = partial
    ? " — PARTIAL: sampling stopped before the run completed normally (the harness exited early); the true floor may be higher than this observed value"
    : "";
  return `# RSS FLOOR — highest OBSERVED, not a proven peak (runner process only, not the full test-child ` +
    `tree — no cheap, reliable cross-platform way to sum spawned test-child RSS without an added ` +
    `subprocess; ${sampleCount} sample(s) @ ${intervalMs}ms): ${mb.toFixed(2)} MB${partialNote}`;
}

export function formatMaxGapLine(gapMs, { partial = false } = {}) {
  const partialNote = partial
    ? " — PARTIAL: the run did not complete normally; a larger gap may have occurred after sampling stopped"
    : "";
  return `# max inter-event gap — UNDETERMINED, NOT a stall verdict or margin (${gapMs}ms observed between ` +
    `completions): a HUNG long-running unit and a HEALTHY long-running unit produce this IDENTICAL reading, ` +
    `so no threshold on this number can tell them apart; descriptive run-shape diagnostic only${partialNote}`;
}

// @decision e6e55f7a — a harness crash mid-run is the most opaque rejection mode this instrument
// exists to illuminate; on failure this prints BOTH lines (labelled `partial: true`) then RETHROWS
// THE SAME ERROR UNCHANGED — never swallowed, never a different exit code.
//
// `runFn` does the actual test-running work; `log` is injectable so a hermetic test can capture output
// instead of asserting against real console.log side effects.
// @decision a496166a — `onSample` is an OPTIONAL, ADDITIVE hook on the SAME RSS-sample timer tick;
// defaults to a no-op so every existing call site stays byte-identical.
export async function runInstrumentedSuite(runFn, { sampleIntervalMs = 5000, log = console.log, onSample = () => {} } = {}) {
  const rssTracker = createRssTracker();
  const completionTimestamps = [performance.now()];
  rssTracker.sample();
  onSample();
  const timer = setInterval(() => { rssTracker.sample(); onSample(); }, sampleIntervalMs);
  timer.unref?.();
  try {
    await runFn(completionTimestamps);
  } catch (err) {
    clearInterval(timer);
    log(formatRssFloorLine(rssTracker.sampleCount(), sampleIntervalMs, rssTracker.floorBytes(), { partial: true }));
    log(formatMaxGapLine(maxGapMs(completionTimestamps), { partial: true }));
    throw err;
  }
  clearInterval(timer);
  return { rssTracker, completionTimestamps };
}

const { hermetic: HERMETIC, violations: DISCOVERY_VIOLATIONS, notHermeticNames: NOT_HERMETIC_NAMES } = discoverHermeticTests(TEST_DIR);

// Ceiling — unchanged. `LOOM_GATE_TEST_CONCURRENCY` may still dial UP to this on a host known to take it.
const MAX_CONCURRENCY = 8;
// @decision 301d8c01 — never fall back to `os.availableParallelism()` on an unset env; that spiked
// this to MAX_CONCURRENCY unbounded and starved the self-hosting Codescape service once already.
// @decision ba3c9580 — reads `LOOM_GATE_TEST_CONCURRENCY`, a Loom-project-qualified name, never the
// old generic `LOOM_TEST_CONCURRENCY` (injected into every project's gate child regardless of project).
// @decision 2ff32b5c — DO NOT raise past 3 without re-deciding: 4 lanes puts the worst-case product
// (maxConcurrentGates x lanes) at 8 processes, exactly the level that starved Codescape on 2026-07-15.
const DEFAULT_CONCURRENCY = 3;
const POOL_SIZE = Math.max(
  1,
  Math.min(
    Number(process.env.LOOM_GATE_TEST_CONCURRENCY) || DEFAULT_CONCURRENCY,
    MAX_CONCURRENCY,
  ),
);

const TEST_TIMEOUT_MS = 120_000;
// @decision cc595ca7 — do not raise the blanket TEST_TIMEOUT_MS for the handful of git-heavy
// merge/lock tests; use a small per-test override map instead (dulls fast-fail for ~296 unrelated
// hermetic tests otherwise) — a real hang is still killed+reported regardless of ceiling value.
// @decision 6436bd5a — gate-timeout-circuit-breaker's cost is real confirmWorkerMerge/
// createWorktree/commits across its 8 blocks, not a hang; measured ~50-52s standalone, 3/3 runs.
// @decision 2bb7a114 — merge-gate-reuse is the HEAVIEST of this family by git-work volume and the
// one that actually rejected a real production merge gate with `exit timeout`; measured up to 130s
// standalone (7 runs), already past the blanket ceiling alone, before any gate contention.
// @decision 63bdd2cc — merge-confirm-completion-nudge no longer needs an override: its sync-wait
// budget is now injectable (0faaaa55's DI seam) so real gate waits only need to outlive a shrunk
// budget; measured 3/3 standalone: 33.5-33.8s, ~3.5x under the 120s blanket ceiling.
//
// card bfbe616b — kickoff-real-spawn/merge-spawn-tracked (ISOLATED_REAL_SPAWN_BASENAMES,
// untreated at 17d03ac1^) measured safe with NO override: max pass 50,172ms/40,702ms vs the 120s
// ceiling = 2.39x/2.95x margin, 0 fails across 14 full-suite runs each — do not add one for uniformity.
//
// card ba46a06f — batch-merge-gate-retry/batch-merge-gate-history (outside ISOLATED_REAL_SPAWN_BASENAMES,
// no class-based warrant available) measured safe with NO override: max pass 79,545ms/65,741ms vs the
// 120s ceiling = 1.51x/1.83x margin, 0 fails across 15 full-suite runs each (2026-09-12 -> 2026-09-14).
// Neither shares emit-compare-gate/gate-status's link to the one known SIGTERM failure (that failure's
// own per-file row has since aged out of daemon-per-file-timing.ndjson via retention compaction, so even
// a same-window correlation can no longer be checked) and both stub the actual gate call (fakeGate)
// rather than exercise real merge-gate machinery — margin alone, absent either, is not sufficient
// warrant per cc595ca7's per-file-curated design; do not add an override for either on margin alone.
// card 4e8e2d82 — batch-merge-gate-history's later growth (max pass 119,740ms, 1 SIGTERM at the ceiling,
// n=11) did exactly what that paragraph's margin rule anticipated, so it was SPLIT (not given an override):
// batch-merge-gate-history.mjs + batch-merge-gate-history-edge.mjs. Same card split batch-merge-robustness
// (max pass 116,925ms, 3 SIGTERMs, n=12 -> +batch-merge-robustness-redundancy.mjs) and emit-compare-gate-scope
// (max pass 101,446ms, 2 SIGTERMs, n=11 -> +emit-compare-gate-scope-reclassify.mjs); no override entries added.
// @decision a9119abf — that split-not-override remedy is SUPERSEDED, only for files with an OBSERVED kill (the
// splits did not stop the kills); the no-blanket-raise principle above stands. The nine 300s entries below
// carrying "card a9119abf" are sized off in-suite max pass + tail, NOT off a solo-times-N factor.
const TEST_TIMEOUT_OVERRIDES = {
  // Card 1d71737c, the rule for limits: max(120s, 4x the solo time), measured 2026-12-28: a file has taken up to 5.5
  // times its solo time in a busy hour, and a false timeout costs a whole gate. Where an entry's own comment names a
  // tighter sizing, this rule has replaced it. A file over 5 minutes alone has 3x: it averages a busy hour out.
  "canonical-git-optional-locks": 192_000,
  "canonical-git-worktree-identity-pin": 240_000, // over the rule (solo 22s): killed at 120s
  "emit-compare-gate-assets": 152_000,
  "pty-giveup-other-hook-classes": 424_000,
  "batch-merge-hold-crash-window-edges": 228_000,
  "merge-spawn-ownership-attach": 220_000,
  "cut-base-sha-confirm-in-lock-wiring-batch": 300_000, // over the rule: its own settle deadline is 240s or more
  "cut-base-sha-confirm-in-lock-wiring-batch-extra": 240_000, // the same
  "worker-diff-limits": 300_000,
  "project-checkout-branch-surface-gate": 264_000,
  "merge-landing-aborted-batch-refusal": 252_000,
  "merge-settle-nudge-stamp-before-settle": 188_000,
  "merge-confirm-completion-nudge": 268_000,
  "batch-merge-reduced-gate-only-file-failure": 252_000,
  "first-prompt-silent-final": 184_000,
  "pty-draft-hold-at-submit": 188_000,
  "resume-card-states": 180_000,
  "mask-linear": 256_000,
  "git-toplevel-bypass": 172_000,
  "git-worktree-redirect": 216_000,
  "merge-cleanup-residue-flags": 172_000,
  "batch-fallback-already-landed-lookup-fault-injection-absorbed": 204_000,
  "batch-fallback-already-landed-lookup-fault-injection-timeout": 188_000,
  "batch-fallback-already-landed-lookup-fault-injection-throw": 172_000,
  "worker-spawn-cap-queue": 180_000,
  "webhook-pause": 184_000,
  "merge-gate-note-snapshot": 196_000,
  "merge-prelanded-content-diverged-wiring": 180_000,
  "merge-landing-aborted-batch-refusal-mayhavelanded": 276_000,
  "merge-confirm-squash-landed-unread-recovered": 192_000,
  "repo-entry-no-gate-by-design": 200_000,
  "worktree-add-container-race": 228_000,
  "mainline-watch-boot": 184_000,
  "hosts-remote-run": 164_000,
  "mask-linear-beside-2": 208_000,
  "first-prompt-told": 216_000,
  "mask-linear-beside-1": 180_000,
  "mask-linear-queries": 180_000,
  "project-checkout-branch-fixup-alert": 224_000,
  "pty-giveup-other-hook-keeps-requeue": 216_000,
  "merge-landing-started-emission": 212_000,
  "project-checkout-branch-remote-shadow": 208_000,
  "mask-time-throws": 172_000,
  "pause-hold-rules": 196_000,
  // card ba4a3a35: one real-git landing per death. Card 1d71737c cut the rows (2055s alone on a loaded host) into
  // these five, measured at 486 to 586s in two lanes on a loaded host (the sweep 250s). The limits are wide on
  // purpose: the gate runs three lanes beside other work, and a false timeout costs a whole gate.
  "git-unanswered-landing-refire": 2_400_000,
  "git-unanswered-landing-answers": 2_400_000,
  "git-unanswered-landing-exits": 2_400_000,
  "git-unanswered-landing-owed": 2_400_000,
  "git-unanswered-landing-reads": 2_400_000,
  // card ba4a3a35: the default choice of listings, 183s once, shared host; the whole sweep is run by hand
  "git-unanswered-landing-sweep": 1_200_000,
  // card 9b8e00bd: many real landings, one after another; solo, one loaded host, max of the runs: 242s, 518s, 472s, 237s
  "merge-landed-work-gone-batch": 1_137_000,
  "merge-landed-work-gone-records": 2_793_000,
  "merge-landed-work-gone-healthy": 1_953_000,
  "merge-landed-work-gone-solo": 1_086_000,
  // card 5a432ac6: real landings one after another; solo once, one loaded host: 198s, 183s, 178s
  "merge-late-commit-review-solo": 450_000,
  "merge-late-commit-review-records": 1_024_000,
  "merge-late-commit-review-batch": 1_038_000,
  // card cb762c4b: many real-git landings, four at a time; solo 133s once, one host
  "canonical-landing-steering": 704_000,
  // card 9a7fe016: many real-git landings and notices; one file at a time 122-174s, one busy host
  "shown-text": 400_000,
  // same card as canonical-landing-steering; solo once, one host: 62s, 60s, 77s (held files and repeated landings)
  "canonical-landing-half-written": 228_000,
  "canonical-landing-open-op": 150_000,
  // card 053a87c3: some forty real-git worlds, one after another; solo 112s once, one host
  "review-spawn-kept-worktree": 672_000,
  // card 7080d68c: longest run in 14 days 147s of 180s; about 3x that. Older sizing notes below.
  "canonical-landing-owner-files": 450_000,
  // same card; solo maxima, one host: cleanup 169s, in-the-way 93s, refusals-not-cached 107s, known-states 110s
  "canonical-landing-cleanup": 672_000,
  // card 7080d68c: longest run in 14 days 167s of 250s; about 3x that. Older sizing notes below.
  "canonical-landing-known-states": 500_000,
  // card 7080d68c: longest run in 14 days 166s of 220s; about 3x that. Older sizing notes below.
  "canonical-landing-in-the-way": 500_000,
  // card 7080d68c: longest run in 14 days 250s of 250s, a kill at the limit so the true cost is higher; about 3x that. Older sizing notes below.
  "canonical-landing-refusals-not-cached": 760_000,
  // same card: a fresh two-worker fleet per case (rows A-L); 188s once, one host with one other test lane, 2026-12-24
  "batch-merge-admission-trust-refusal": 450_000,
  // card 20ddf9da: two-boot fleets with real-git worktree cuts. 70 s solo (timed, one win32 host at ~50-60% CPU,
  // 2026-12-24); ~4x that.
  "transcript-unreadable-keeps-sessions": 300_000,
  // card 20ddf9da: a fresh fleet per case. 61 s solo at ~50-60% CPU and 79 s on a loaded host, but 160 s in a
  // one-lane run at ~100% (one win32 host, 2026-12-24); sized off that last figure, ~1.9x.
  "transcript-unreadable-bad-folder-and-card": 300_000,
  // card 20ddf9da: the waiting-follows cases, a fresh fleet each. 68 s solo (timed, one win32 host at ~50-60% CPU,
  // 2026-12-24), 81 s in a one-lane run on the loaded host; ~2.6x the solo figure.
  "transcript-unreadable-waiting-follows": 360_000, // 120s in a busy gate, plus one wait that runs out with its grace window
  // card 20ddf9da: real-git worktree cuts (the file came with main). 86 s solo (timed, one win32 host at ~50-60% CPU,
  // 2026-12-24) and 118.6 s in a one-lane run on the loaded host, against the 120 s default; ~2.6x the solo figure.
  // card 7080d68c: longest run in 14 days 133s of 220s; about 3x that. Older sizing notes below.
  "worktree-reuse-follow-losses": 400_000,
  // card 717ac173: a fresh fleet per case with real-git worktree cuts. 55 s solo (timed, one loaded win32 host,
  // 2026-12-24); ~2.5x that.
  "resume-holds": 284_000,
  // card 717ac173: more such cases, among them two restarts with ten workers. 175 s solo (timed, one win32 host at
  // ~65% CPU, 2026-12-25, 130 rows); ~2.3x that.
  "resume-holds-families": 1_131_000,
  // card 96c8bd32: two-boot scenarios with real-git worktree cuts. Each measured solo, foreground, single lane,
  // n=1, 2026-12-24, one loaded win32 host; limits are ~2.4-2.5x that run.
  "first-prompt-lost-workers": 500_000, // 201s
  "first-prompt-lost-roles": 690_000, // 276s
  "first-prompt-lost-paths": 360_000, // 145s
  "first-prompt-boot-faults": 180_000, // 61-75s (n=2)
  "first-prompt-other-turns": 175_000, // 70s
  "first-prompt-rules": 165_000, // 66s
  // card 7080d68c: longest run in 14 days 147s of 150s; about 3x that. Older sizing notes below.
  "first-prompt-turns": 450_000, // 61s
  // card c4734171, same shape of measurement, on a host already near full load.
  "first-prompt-silent-cost": 200_000, // 52s
  "first-prompt-silent-taken": 160_000, // 36s
  "first-prompt-silent-lift": 160_000, // 35s
  "first-prompt-silent-notification": 120_000, // 15s
  "first-prompt-silent-advice": 120_000, // 11s
  // card 81ed9147: real git, three ways of committing per row. Solo maxima on one host, git 2.47/2.54/2.56.
  "vault-commit-routes": 900_000, // 373s
  "vault-commit-gc": 220_000, // 93s
  "vault-commit-repo-config": 240_000, // 81s in a busy gate, plus the longest wait that runs out (60s at least)
  // card 6e50f704: many real-git worktrees each; measured solo once, one host: 162s, 94s, 87s, 76s, 69s
  // card 7080d68c: longest run in 14 days 263s of 400s; about 3x that. Older sizing notes below.
  "worktree-forward-confirm": 790_000,
  "worktree-forward-submodule-advice": 520_000, // many submodule worktrees and confirms; solo 231s once, one host
  "worktree-forward-submodule-nested": 250_000, // nested submodule worktrees; solo 110s once, one host
  // card 7080d68c: longest run in 14 days 147s of 230s; about 3x that. Older sizing notes below.
  "worktree-forward-edges": 440_000,
  "worktree-forward-failed-merge": 650_000, // many forwards and confirms; solo 312s once, one host
  // card 7080d68c: longest run in 14 days 107s of 170s; about 3x that. Older sizing notes below.
  "worktree-restore-over-folder": 330_000, // several re-cuts and forwards per layout; solo 68s once, one host
  "worktree-preflight-odd-names": 700_000, // some 60 real worktrees; solo 330s once, one host
  "worktree-recut-unheld": 340_000, // many re-cuts, forwards and submodule worktrees; solo 151s once, one host
  "worktree-recut-copy": 180_000, // real re-cuts, each with a copy; solo 65-70s (n=2), one loaded win32 host
  "worktree-leftover-doors": 150_000, // card 5e7ad920: real-git landings; solo 67-68s (n=2), one loaded win32 host
  "landed-folder-allowed": 260_000, // card 5b0ffa29: real-git landings; solo 114-122s (n=2), one loaded win32 host
  "landed-folder-cut": 300_000, // card 5b0ffa29: real-git landings; solo 135-140s (n=2), one loaded win32 host
  "landed-folder-doors": 360_000, // card 5b0ffa29: real-git landings; solo 97-180s (n=3), one loaded win32 host
  "landed-folder-history": 480_000, // card 5b0ffa29: real-git landings; solo 103-232s (n=3), one loaded win32 host
  "landed-folder-text": 240_000, // card 5b0ffa29: real-git landings; solo 84-118s (n=2), one loaded win32 host
  "landed-folder-refused": 480_000, // card 5a432ac6 added a refusal and a review to R7: 213s with one other lane beside it (n=1), one loaded win32 host; ~2.25x. Before: solo 144s (n=2, card 5b0ffa29)
  "worktree-leftover-giveup": 400_000, // card 5e7ad920: real-git landings; solo 148s (n=1), one loaded win32 host
  "worktree-leftover-listed": 1_260_000, // card 5e7ad920: real-git landings; 147s, 291s, 303s, 316s, 317s (alone, card 5b0ffa29), one loaded win32 host
  "worktree-leftover-look": 400_000, // card 5e7ad920: real-git landings; 172s with one sibling beside it (n=1), one loaded win32 host
  "worktree-leftover-tries": 400_000, // card 5e7ad920: real-git landings; 151s with one sibling beside it (n=1), one loaded win32 host
  "worktree-recut-copy-guards": 600_000, // some 55 real worktrees; solo up to 271s, one loaded win32 host
  "worktree-recut-interrupted-landing": 300_000, // real confirms, way outs and a batch; solo 90-128s (n=2), one loaded win32 host
  "worktree-recut-interrupted": 650_000, // real interrupted re-cuts and their way out; solo up to 294s, one loaded win32 host
  "worktree-forward-held": 516_000,
  "worktree-forward-staged-advice": 250_000, // 11 real worktrees, each followed to the landing; solo 94s once, one host
  "worktree-forward-clean-only": 320_000, // solo 128s once; 161s of the former 180s under three lanes
  "worktree-forward-review": 240_000, // solo 96s once; killed at the 120s default under three lanes
  "worktrees": 270_000, // solo 111s once; 119s of the 120s default under three lanes
  "worktree-forward-links": 170_000,
  // card a9af877c: real worktrees, each start text followed in Git Bash. Solo, one loaded win32 host: ~2.5x the max.
  "worktree-reuse-follow-commands": 180_000, // 54-78s (n=4)
  "worktree-reuse-follow-untracked": 190_000, // 47-75s (n=4)
  "worktree-reuse-follow-names": 160_000, // 57-61s (n=2)
  "worktree-reuse-follow-many": 180_000, // 36-68s (n=7); 442s once on a host at 100% CPU
  "worktree-reuse-follow-checkout": 500_000, // 187-235s (n=3)
  "worktree-reuse-follow-operations": 380_000, // 153-164s (n=3)
  "git-toplevel-redirect": 180_000, // card e96aebf2: runs every remedy command with real git; measured solo 42-86s (one win32 host, one lane)
  // card 7080d68c: longest run in 14 days 176s of 250s; about 3x that. Older sizing notes below.
  "git-toplevel-gone": 530_000, // card e96aebf2: many real-git vault shapes per stale pointer; measured solo 103-117s (one win32 host, one lane)
  "provision-npmrc": 150_000, // card 2f677d51: fake-manager runs plus rows that wait out the read gate's 10s bound; measured solo 59s (n=1, one win32 host) — ~2.5x that
  "worktree-in-progress-op": 500_000, // card fba7a773: many real-git worktrees plus 15 confirms; measured solo 119-230s (n=7, one host, one lane)
  // card 7080d68c: longest run in 14 days 158s of 250s; about 3x that. Older sizing notes below.
  "worktree-in-progress-op-side-paths": 480_000, // card fba7a773: wedge, ref-keep and removal-caller cases; measured solo 101s (n=1)
  "git-worktree-submodule-recurse": 400_000, // card 4f7dbb6f: ~30 real-git repos with submodules; measured solo 165s (n=1, one win32 host, one lane)
  "worktree-in-progress-op-seams": 180_000,// card fba7a773: the edge cases of the above; measured solo 46-73s (n=2, one host, one lane)
  "spawn-late-halt-recheck": 160_000, // card 35564f3c: ~40 real-git worktree cuts across one file. Solo, foreground, direct (no harness), one win32 host: 49s and 65s (n=2, 2026-12-23; the second with the round-2 scenarios) — ~2.45x the max.
  "worktree-reuse-merge-confirm-controls": 300_000, // card 75336269: 2 real solo merge-confirms on real-git worktrees. Solo, foreground: 35s once, 102s once (same file, host load not recorded) — sized ~3x the larger.
  "worktree-reuse-refuses-initializing-residue-merge-confirm": 480_000, // card 75336269: 4 real solo merge-confirms (a trivial gate each) on real-git worktrees. Solo, foreground, single lane: 49s (n=1, 2026-12-23, one host); the same fixture measured 194s once with 7 confirms (before the controls were split out; host load not recorded) — sized off that, ~2.5x.
  "worktree-gc-large-clean-tree": 260_000, // card 69b631b8: writes 21k tracked files + a 20k-directory fixture and runs real-git worktree cuts. Measured solo, foreground, single lane: 107s (n=1, 2026-12-15, one Windows host) — ~2.4x that.
  "graceful-teardown-hard-exit-backstop": 300_000, // card ae72e3ef: real watchdog child processes (several wait out a 1.5-3s deadline each) and a PowerShell kill path on win32 — no prior override, so it ran under the 120s blanket ceiling. Solo, foreground, single lane, direct (no harness), win32 host with the usual agent fleet running: 128,122,91,68,67s (n=5, 2026-12-22; max 128s); linux judgebox 42s (n=5). 300s is ~2.3x the win32 solo max.
  "glob-match-linear": 240_000, // card 5523f944: no prior override, so it ran under the 120s blanket ceiling and was killed in the gate (solo was ~135s before the differential sweep skipped its 5x5 block). Measured solo, foreground, single lane: 46.4s after (138.7s before; n=1 each, 2026-12-14, one Windows host). CPU-bound exhaustive differential (~26.6M pairs x 4 linear-matcher calls), so it scales with host load; sized ~5x the new solo, not off the old one.
  // card 7080d68c: longest run in 14 days 391s of 600s; about 3x that. Older sizing notes below.
  "hosts-gate-integration": 1_180_000, // card 0e742b2a: no prior override, so it ran under the 120s blanket ceiling and was killed in the full gate (solo ~225s, one concurrent merge-gate-interval-ordering lane ~229s, 2026-12-03, one Windows host; 70 assertions). Sized ~2.6x solo. Not split: the sections share one fixture setup.
  "pty-conpty-churn-smoke": 150_000, // win32 stress smoke: 2 real-ConPTY churn runs x 208 cycles. Solo, foreground, single lane: 61s (n=1, 2026-12-03, one host) — 2.5x = 150s; non-win32 prints a WARN SKIP and exits at once.
  // card 7080d68c: longest run in 14 days 133s of 170s; about 3x that. Older sizing notes below.
  "taskless-landing-guard": 400_000, // card a880c391: ~11 real-git worker landings (solo confirms + a 3-candidate merge_batch) plus the fix-round (F) cases and the human-only trust-boundary checks. Measured solo, foreground, single lane: 71.0s (n=1, 2026-11-05, one host; was 57.6s before section F) — 170k is ~2.4x that run.
  // card 7080d68c: longest run in 14 days 196s of 260s; about 3x that. Older sizing notes below.
  "card-policy-enforcement": 590_000, // card 9623e943: ~15 scenario groups through the real SessionService with real git on a temp repo (spawn, solo merge, recycle lineage, landed re-confirm, pinned-tip re-check). Measured solo, foreground, single lane: 74.3s then 103.3s after the sticky-match scenarios (n=1 each, 2026-11-05, one host) — past the ~60s new-file-timing guidance and 86% of the 120s blanket ceiling. 260k gives ~2.5x the slower measured solo run.
  "merge-confirm-verdict-cache-union-merge-refusal": 240_000, // card 3573d2fb: no prior override, measured
    // right up against the 120s blanket ceiling under a loaded full-gate run (killed by SIGTERM). Measured
    // solo, foreground, single lane: 69.3s (n=1, 2026-11-03, one host) — 57.8% of the 120s default. 150k
    // gave ~2.2x the measured solo run. Card bba7a8ec: a full-gate run still killed it at ~148s (84s solo before
    // the test pinned its staleness, 64s solo after: n=1 each, 2026-11-06, one host), so the entry is raised to
    // 240k (~3.7x the pinned solo run) rather than left on a thin margin.
  // card 7080d68c: longest run in 14 days 134s of 200s; about 3x that. Older sizing notes below.
  "cut-base-restamp-eligibility": 410_000, // card cc788ae4: 9 scenarios (1-7 + 5/5b forgery pairs), real git repos throughout — scenario 7's own over-cap proof chains 2001 real `commit-tree` objects (cheap individually, but 2001 sequential git spawns add up) to exercise the real, non-configurable CUT_BASE_RESTAMP_MAX_SCAN bound. Measured solo, foreground, single lane: 79.47s (n=1, 2026-10-28, one host) and 71s (Code Review's own measurement, same host class) — both past the ~60s new-file-timing guidance. 200k gives ~2.5x the slower measured run (79.47s).
  // card 7080d68c: longest run in 14 days 189s of 300s; about 3x that. Older sizing notes below.
  "merge-confirm-post-squash-throw-recovery": 570_000, // card 7f86c02f (Code Review follow-up S2): 10 real createWorktree + confirmWorkerMergeTracked/mergeBatchTracked scenarios (pre/post x solo/solo-after-5s/batch/concurrent, plus 2 probe-throws variants), one with a deliberate 5.6s sleep past MERGE_OP_RETAIN_MS. Measured solo, foreground, single lane: 119.47s and 120.66s (n=2, 2026-10-27, one host) — right at the 120s blanket ceiling. 300k gives ~2.5x the slower solo run (120.66s).
  "comment-anchor-lint": 300_000, // card 04d9f322: the file grew a new real-repo regression-pin section (a
    // second whole-repo computeReport pass, pinned against a historical sha) plus new fixture tests; no
    // prior override, now past the 120s blanket ceiling. Measured solo, foreground, single lane: 121.6s
    // and 111.4s (n=2, 2026-10-26, one host). 300k gives ~2.47x the slower solo run (121.6s).
  "tolerant-loom-trailer-discovery": 280_000, // raised from 180_000 by card c0d0eac9 round 5: the file grew further (PARTS P/Q/R, each their own real createWorktree + squash landing); re-measured solo 111.97s and 78.8s (n=2, 2026-10-26, one host) — the 180k override had decayed to ~1.6x margin at the slower run, below this file's own re-raise convention. 280k gives ~2.5x the slower solo run (111.97s). History: card c0d0eac9 round 3 first added this override at 180_000 (solo 57.2s/68.9s then).
  "solo-landed-tip-ledger-fast-path": 852_000, // card 5958c149: 7 scenarios (A-G), each a real createWorktree + confirmWorkerMergeTracked landing, scenarios E/F/G each doing TWO full confirms (GREEN then a mutated RED), G built TWICE (own repo per run). Raised from 275_000 after the fix-round CAS-pin-reader scenario (G) was added. Measured solo, foreground, single lane: 146s (n=1, 2026-10-27, one host). 350k gives ~2.4x the measured solo run.
  "worktree-recycle-alias-protection": 380_000, // card 39ad0ee8: SIGTERM-killed at the 120s blanket ceiling in two consecutive full gates (ops d111d8b9, bf9711f8), no prior override. Measured 2026-10-06, one host, Battle.net running (the production profile this card measured): solo 91.8s (n=1), loaded 152.7-152.9s per copy with 3 copies at once (n=3 copies, 1 wave). 380k gives ~2.5x the loaded max (152.9s).
  "ungated-landing-check": 600_000, // raised from 280_000 (scenario 15 added; one solo run took 369s on 2026-12-22 under heavy fleet load, n=1 — the file's quiet-host solo is ~75s). Original sizing, card 39ad0ee8: SIGTERM-killed at the 120s blanket ceiling in two consecutive full gates (ops d111d8b9, bf9711f8), no prior override. Measured 2026-10-06, one host, Battle.net running (the production profile this card measured): solo 74.6s (n=1, matching the card's own bare-measurement of ~76s), loaded 111.5-112.5s per copy with 3 copies at once (n=3 copies, 1 wave). 280k gives ~2.5x the loaded max (112.5s).
  "merge-skill-liveness-warning": 190_000, // card 39ad0ee8: SIGTERM-killed at the 120s blanket ceiling in two consecutive full gates (ops d111d8b9, bf9711f8), no prior override. Measured 2026-10-06, one host, Battle.net running (the production profile this card measured): solo 47.5s (n=1), loaded 74.8-76.2s per copy with 3 copies at once (n=3 copies, 1 wave). 190k gives ~2.5x the loaded max (76.2s).
  "merge-gate-red-any-end": 195_000, // card 39ad0ee8: SIGTERM-killed at the 120s blanket ceiling in two consecutive full gates (ops d111d8b9, bf9711f8), no prior override. Measured 2026-10-06, one host, Battle.net running (the production profile this card measured): solo 44.0s (n=1), loaded 77.1-77.7s per copy with 3 copies at once (n=3 copies, 1 wave). 195k gives ~2.5x the loaded max (77.7s).
  "codescape-health-probe": 180_000, // card 39ad0ee8: SIGTERM-killed at the 120s blanket ceiling in two consecutive full gates (ops d111d8b9, bf9711f8), with no override. Root cause fixed in-file first (scenario (16)'s own restartWindowMs seam was too tight for real spawn-cycle cost under load — see that scenario's own comment), not just sized around: post-fix, solo 63.4s (n=1), loaded 65.5-66.0s per copy with 3 copies at once (n=3 copies, 1 wave, 2026-10-06, one host, Battle.net running — same profile the card measured). 180k gives ~2.7x the loaded max (66.0s).
  "gate-cancel": 330_000, // card 71a6a29e: loaded = 7 concurrent test files on one host (2026-09-26); ~2.5x that loaded time. solo 97-100s, loaded 130-132s (n=2)
  "run-gate-head-currency": 150_000, // card 71a6a29e: loaded = 7 concurrent test files on one host (2026-09-26); ~2.5x that loaded time. solo 31s, loaded 52s (n=1)
  "merge-gate-concurrency-verdict": 200_000, // card 71a6a29e: loaded = 7 concurrent test files on one host (2026-09-26); ~2.5x that loaded time. solo 44-49s, loaded 80s (n=1)
  "worker-run-gate": 300_000, // card 3e51ebf0: grown in 98aed312, no prior override (blanket 120s ceiling) — placed beside the run_gate-related 71a6a29e group above (gate-cancel/run-gate-head-currency/merge-gate-concurrency-verdict), the closest thematic sibling in this map. Per-file history (daemon-per-file-timing.ndjson, read-only), two clean passes since the file's last change: 115,212ms and 108,889ms (max 0.96x of the 120s ceiling, no prior override). This worker's own solo re-run: 118,220ms (n=1, PASS, 0 fails, 2026-10-25). 300k gives ~2.54x the observed max (118,220ms).
  "batch-merge-admission-forfeit": 200_000, // card 627b38c7: 4 real merge_batch setups (2 of them 2-candidate admission-forfeit scenarios, each with 2 fallback solo confirms) + an interval-cadence variant. Measured solo, foreground, single lane: 81s (n=1, 2026-10-28, one host) — over the 60s new-file-timing guidance after Code Review round 2 grew the file (fe50bf38). 200k gives ~2.5x that solo run.
  "batch-merge-late-range-landing": 380_000, // card 13fc5227: 4 real merge_batch setups + confirms; 79s then 151s bare sequential on a memory-pressured host (n=2, same code); ~2.5x the loaded 151s
  "batch-merge-late-range-commits": 715_000, // card 1bf5d9c3: seedHeldBranch extracted to ./_held-branch-fixture.mjs (shared with batch-merge-late-range-reunion.mjs, see that entry below) — no scenario logic changed. Re-measured because of the extraction, not because this entry needed resizing on its own: solo 284,392ms / 271,626ms (post-extraction) vs. an interleaved pre-extraction A-copy at 286,022ms, all clean — the extraction itself adds no measurable overhead; the rise above the prior 525,000ms entry's own 211s basis is ambient host load during this measurement session (consistent with the general suite-slowdown trend tracked elsewhere), not a regression. Resized 525,000ms -> 715,000ms (~2.50x of the 286,022ms max observed across both copies) to keep the same margin against the CURRENT basis rather than leave a stale one.
  "batch-merge-late-range-reunion": 460_000, // card 1bf5d9c3 (suite-speed-up epic 24608d33): (reunion-red)/(review-exact) and (reunion-moved) stay on setup()'s real two-worker mergeBatchTracked (this file's real-coverage home for the red/revert and moved/watermark interactions, per Code Review on 13fc5227); the four fail-closed scenarios ((unverified)/(no-tip)/(no-live-tip)/(no-gate)) now run through seededSetup() (seedHeldBranch, shared with batch-merge-late-range-commits.mjs via ./_held-branch-fixture.mjs) instead of a real batch merge — none of their refusal paths depend on how the hold was produced (see the file's own per-scenario comments). Dedicated solo, foreground, single-lane runs on the converted file: 175,688ms/171,506ms/156,824ms, all 0 failures; an interleaved A(pre-conversion)/B(converted) x3 proof on the same host also measured B at 141,514ms/127,729ms/183,406ms (A: 225,620ms/244,630ms/227,127ms each time, ~35% slower than B on average) — all clean, 0 failures either side. Resized 620,000ms -> 460,000ms (~2.5x of the 183,406ms largest B observed across both measurement passes).
  "merge-gate-interval": 900_000, // card 7cd2cb11: ~300-390s standalone on a busy host (n=4 bare runs, 2026-09-25; killed at the 120s blanket ceiling on clean main too, at (E)) — 15 sections of real createWorktree/merge/batch-gate work; ~2.3x the slowest bare run. Card 8b5e002d split this file's own (R4/Q/O2/X/C/B/W/WB/W2/BF) sections off into merge-gate-interval-ordering.mjs (see that entry below) — this entry's own 900_000 stays generously oversized for the smaller (U/S/O/E/G/P/R1/R2) remainder now left here (solo 115-142s, n=3, 2026-10-01) but is left unchanged rather than re-tuned, since over-provisioned headroom carries no cost.
  // card 7080d68c: longest run in 14 days 274s of 300s; about 3x that. Older sizing notes below.
  "merge-gate-red-selfcheck": 830_000, // card 4a95e9fc: ~95s solo (n=1 bare run, 2026-11-09, one host; 12 real-git scenarios with createWorktree/merge/batch work); ~3x solo, sized like its merge-gate-interval siblings.
  "merge-gate-interval-ordering": 900_000, // card 8b5e002d: split off merge-gate-interval.mjs above (same real-git-merge/batch-gate family, just a NEW file name — name-keyed TEST_TIMEOUT_OVERRIDES gave it no entry and it fell back to the 120s blanket ceiling, which is what actually produced the SIGTERM kill op 8018d4d2 reported, not a hang: WB's own witness is bounded at 8s by design (armRedWitness's boundMs) and 5 solo runs (2026-10-01, one host) all completed cleanly — 112,121,131,139,144s, max 144s. Sized to MATCH ITS PARENT (900_000) above rather than off that solo max: a ~2.5x-solo margin (360_000, this entry's first value) could still be killed under real gate contention, and no loaded measurement of this file's own exists to size against instead, so this entry stays at the parent's generously over-provisioned 900_000 rather than a thinner solo-derived figure. Over-provisioning is free; re-tune down once a loaded number exists.
  "mainline-watch": 900_000, // card 4fa36502: ~21 sequential real createWorktree + solo-confirm landings, no single dominant scenario; solo 258s (n=1), loaded 368-372s per copy with 3 copies at once (n=3, 2026-09-26, after two review rounds of added scenarios) — ~2.4x that loaded time
  // card 0b00aa6a: the former single `project-checkout-branch.mjs` (the entry just above this comment,
  // in the file's own history) was split into the `project-checkout-branch-*.mjs` family — a dist-importer-
  // check-glue per-file run (see that check's own doc) can never fit a single ~40-real-landing file's own
  // real git-work volume, whatever the override, under cross-gate contention on the same host. Every split
  // measured well under this file's 120_000ms blanket ceiling SOLO except the two entries below; none of
  // the other six needs an override. Measured 2026-10-23, one host, both LOOM_DEV/LOOM_SUPERVISED states
  // (figures are the WORSE of the two): surface-gate 81s, unmerged-trust 96s, create 84s, fixup-alert 76s,
  // toctou-n1 12s, casefold 90s (since outgrown — see that entry's own override below), remote-shadow 75s
  // — all solo, no loaded measurement taken (none came within 2x of the ceiling at that time, so the
  // convention this file's own other entries use for sizing a buffer without one didn't apply yet).
  "project-checkout-branch-bypass-m1": 400_000, // card 0b00aa6a: the heaviest of the eight splits by real-git volume (M1's six repros + its negative control + FORGED P1/P2 + FORGED-FIXUP P3/P4, each its own createWorktree/confirmWorkerMergeTracked/branch-force cycle) — measured solo 157s (non-dev/non-supervised) and 156s (LOOM_DEV=1 LOOM_SUPERVISED=1), both already past the 120s blanket ceiling with zero load. No loaded measurement taken. ~2.5x the worse solo max (157s), matching this file's own established convention for a file with no loaded number yet.
  "project-checkout-branch-casefold": 330_000, // card eaef0982: grown past the 120_000ms blanket ceiling since its own 0b00aa6a measurement (90s, no override) — gated merge_batch op 34bc642a (2026-10-26, settled 16:01Z) SIGTERM-killed it at the ceiling mid scenario CASEFOLD D2, right after D1 passed (landed retry-assisted); ~/.loom/gate-timing/daemon-per-file-timing.ndjson's own in-suite history, n=6: 5 passes 70,360-118,621ms (median ~99,935ms, max 118,621ms) + that 1 timeout kill (censored at 120,038ms). This worker's FIRST re-measurement ran the file THROUGH the harness (`test:daemon --only=`), which still applies the 120_000ms per-file ceiling even solo — one clean PASS at 115.9s, the other two SIGTERM-killed at the ceiling itself (CENSORED: a kill time of ~120s under-states the true cost, it does not bound it — the harness's own ceiling was the thing being measured against, not the file). Re-measured UNCENSORED per Code Review: ran the file DIRECTLY (`node test/project-checkout-branch-casefold.mjs`, no harness, so no 120s ceiling applies), foreground, single lane, n=3, one host, a host-quiet-check.mjs reading before each run — 104s (load 76% before, whole-second precision), 121,350ms (load 80% before), 133,345ms (load 66% before, the max — note this is the QUIETEST of the three readings, confirming load alone doesn't predict the outcome); all 3 PASSED, 0 failures. A fourth, per-scenario-instrumented solo copy (host load 91%, through the harness, deleted after use) PASSED at ~116.8s total with no single dominant scenario — costs spread fairly evenly across the file's ~9 real-git/createWorktree-heavy blocks (C3 22.4s, OK 24.7s, CASEFOLD D1 19.3s, CASEFOLD A 16.8s, C7 10.4s; the actually-killed CASEFOLD D2 scenario itself costs only ~12.9s, the cheapest of the heavy blocks, not the outlier) — so a further split would not isolate a cheap remainder the way the a9119abf/4e8e2d82 convention's split-then-override history warns against: that card found splitting alone did not stop kills for files on this same thin-margin-near-the-ceiling shape, and an override did. 330k gives ~2.47x the uncensored solo max (133,345ms) — within this card's own instructed 2-2.5x band and matching the round-number convention this file's own a9119abf-family siblings (e.g. gate-cancel, sized the same way off its own loaded max) use for an OBSERVED-kill entry.
  "mainline-watch-batch": 300_000, // card 0eb7ff27 (measured after the bounds split, 2026-09-26, one host): solo 56s, loaded 100s per copy with 3 copies at once (n=3 copies, 1 wave); ~3x that loaded time. A batch landing per scenario, all real git + real createWorktree.
  "mainline-watch-batch-edges": 300_000, // card 0eb7ff27, the a9119abf concern (91s solo would be killed at the 120s ceiling when loaded): solo 72-91s (n=2), loaded 123-125s per copy with 3 copies at once (n=3 copies, 1 wave, 2026-09-26, one host); ~2.4x that loaded time.
  "merge-confirm-solo-finalize-tip-cas": 720_000, // card ce64eade (2026-10-26): 5 solo, foreground, single-lane runs, one host, host-quiet-check.mjs before each — 236.2s (load 86%, instrumented per-scenario sum), 262.8s (load 82%, instrumented sum), 268.5s (load 83%, exact), 288.3s (load 88%, exact), 266.8s (load 81%, exact); max 288.3s. The gate-timing instrument's own 362.2s row (2026-10-26T08:20Z) is an IN-SUITE/pooled spike, not solo — not used for sizing per the solo-max convention, cited here for context only. 720k is ~2.5x the 288.3s solo max.
  "merge-gate-off": 480_000, // card c188412a: 82.8s alone through the harness (unloaded), 151-187s per copy with 4 copies at once (n=16 bare runs, 2026-09-26) — ~11 real createWorktree/merge scenarios; killed at the 120s blanket ceiling in the merge gate. ~2.6x the loaded max (187s).
  "merge-gate-reuse-admission": 250_000, // card f16bfbcf: solo 50-64s (n=4), loaded 93s per copy with 3 copies at once (n=3 copies, 1 wave, 2026-09-26, one host) — 1x120s ceiling was only ~1.3x loaded; ~2.7x that loaded time.
  "canonical-git-isolation": 880_000, /* raised from 300_000 by card 2403d1bc: per-file history (~/.loom/gate-timing/daemon-per-file-timing.ndjson), n=14 (2026-10-01->2026-10-02, one host), max pass 188,844ms, 0 fails — the 300k override had decayed to 1.59x margin at that max, below the 1.6x re-raise floor this card's own sweep uses. 475k restores ~2.52x margin at the observed max. */ // card 7a1181cb: solo 93-102s (card's report; 101.4s re-measured through the harness), loaded 114-115s per copy with 3 copies at once (n=3 copies, 1 wave, 2026-09-28, one host) — killed at the 120s blanket ceiling under gate load, which was only ~1.04x loaded; ~2.6x that loaded time. Real-git S11/S12 scenarios, no dominant scenario.
  "merge-reviewed-tip-refusal": 988_000, /* raised from 240_000 by card 39ad0ee8: the file grew since 7a1181cb's own measurement (solo now 117.9s vs that card's 80.9s) and the 240k override itself was SIGTERM-killed in two consecutive full gates (ops d111d8b9, bf9711f8) — only ~1.36x margin over its own then-current loaded max. Re-measured 2026-10-06, one host, Battle.net running (the production profile this card measured): solo 117.9s (n=1), loaded 174.6-176.3s per copy with 3 copies at once (n=3 copies, 1 wave). 440k gives ~2.5x the loaded max (176.3s). */ // card 7a1181cb: solo 78-82s (card's report; 80.9s re-measured through the harness), loaded 92-94s per copy with 3 copies at once (n=3 copies, 1 wave, 2026-09-28, one host) — killed at the 120s blanket ceiling under gate load, which was only ~1.3x loaded; ~2.6x that loaded time.
  "merge-repo-mutex": 484_000, // 15 trials x 2 concurrent real merges + a full content-integrity sweep
  "merge-stranded-backstop": 300_000, // 2x createWorktree + reviewWorkerMerge/confirmWorkerMerge, all real git
  // card 7080d68c: longest run in 14 days 261s of 300s; about 3x that. Older sizing notes below.
  "gate-timeout-circuit-breaker": 790_000, // measured ~50-52s standalone (3 runs); ~6x headroom for 8 blocks x real union-merges/createWorktree/commits under concurrent gate contention
  "merge-gate-reuse": 500_000, /* raised from 360_000 by card 71a6a29e: solo 160s, loaded 199s (n=2, 7 concurrent files) — 360k was only ~1.8x loaded */ // measured 52-58s x6 + one 130s outlier (7 standalone runs, quiet host); heaviest of these by git+merge-call volume and the one that actually timed out in production (card 2bb7a114) — ~6.7x the steady median / ~2.8x the observed outlier
  "merge-canonical-dirty-overlap-backstop": 300_000, // card 4b7ff996, Code Review follow-up: 1x Db/SessionService boot, 4x createWorktree + 2 real submodule clones across 6 scenarios (A/E/S/U/D/G); measured 16.8s standalone (quiet host) — well under the blanket ceiling on its own. Carries this override for consistency with merge-stranded-backstop's DEMONSTRATED near-cap risk (comparable real-git-subprocess volume — both are in the ISOLATED_REAL_SPAWN_BASENAMES classification below), not a risk measured for this file itself: a proactive buffer, not a mechanism. That classification is ONLY consumed by the sequential isolation phase (ISOLATED_REAL_SPAWN_PHASE_ENABLED below), which is opt-in and default OFF, so membership in it confers no runtime scheduling protection today — this override applies unconditionally either way.
  "merge-canonical-untracked-overlap-backstop": 300_000, // card 98d6264d, sibling of merge-canonical-dirty-overlap-backstop above: 1x Db/SessionService boot, 4x createWorktree across 5 scenarios (A/B/U/I/C); measured 12.6s standalone (quiet host) — well under the blanket ceiling on its own. Carries this override for the same reason as its sibling above: consistency with the real-git-subprocess-heavy classification (ISOLATED_REAL_SPAWN_BASENAMES below), not a risk measured for this file itself — and that classification triggers no runtime scheduling on its own, since the sequential isolation phase it feeds (ISOLATED_REAL_SPAWN_PHASE_ENABLED below) is opt-in and default OFF; this override applies unconditionally regardless of that flag.
  "merge-gate-inert-diff": 680_000, /* raised from 300_000 by card 0f884c1d: that 3.51x margin (over an 85,432ms max pass) had decayed as the file grew — this worker's own solo re-measurement (n=2, foreground, single lane, one host, a host-quiet-check.mjs reading before each run): 273,565ms (load 93%) and 262,096ms (load 90%), max 273,565ms — only ~1.10x margin left under the old 300k override. 680k gives ~2.49x the new max (273,565ms). */ // cards e5a75b65/55ea3b32: already in ISOLATED_REAL_SPAWN_BASENAMES below ("11x Db/SessionService boot, 15x real createWorktree"); at authoring (17d03ac1^) it was one of SIX class members carrying no override — kickoff-real-spawn, merge-gate-inert-diff, emit-compare-gate, gate-status, merge-confirm-completion-nudge, merge-spawn-tracked — not the only one (card bfbe616b). It ran on the blanket 120s ceiling. Per-file history (~/.loom/gate-timing/daemon-per-file-timing.ndjson), n=15: 14 passes at 71,229-85,432ms (median 75,189ms, max 85,432ms) and 1 fail SIGTERM-killed AT the 120,000ms ceiling (censored — true cost unknown, bounded only from below, not a duration). Margin at the observed max pass vs the 120s ceiling: 1.40x. A same-window sibling gate ran this file concurrently and PASSED at 82,476ms, refuting concurrent load as the discriminating cause (present in both the failing and a passing run) — the honest attribution is a thin margin plus ordinary variance, not a race. 300k gave 3.51x margin at that observed max, matching the proactive-buffer posture already granted to merge-canonical-dirty-overlap-backstop/merge-canonical-untracked-overlap-backstop above (measured 16.8s/12.6s standalone) — see this entry's own 0f884c1d note above for why 300k no longer holds.
  "gate-status": 300_000, // card bfbe616b: same ISOLATED_REAL_SPAWN_BASENAMES class as merge-gate-inert-diff above, one of the six members untreated at 17d03ac1^ and STILL untreated today — carried no override despite a margin thinner than merge-gate-inert-diff's own pre-override 1.40x. Per-file history (~/.loom/gate-timing/daemon-per-file-timing.ndjson), the 14 full-suite runs 2026-09-12->2026-09-13 that carry per-file rows: 14/14 passes, 79,914-90,303ms (median 83,173ms, max 90,303ms), 0 fails. Margin at the observed max pass vs the 120s ceiling: 1.33x. Its max pass (90,303ms) landed within 97ms of merge-gate-inert-diff's own max pass (90,206ms) in the SAME contended window (2026-09-12T15:10Z vs 15:14Z) — two files with an indistinguishable duration profile carrying a 2.5x difference in headroom before this entry. 300k gives 3.32x margin at the observed max, matching the posture already granted to merge-gate-inert-diff above (3.33x).
  "emit-compare-gate": 400_000, // card 2001cdec: 4 of this file's confirmWorkerMerge-pipeline scenarios (C, E, Q, N2) converted to a direct computeEmitCompareGate() call, each ~5-9s cheaper (see this card's own report for the equivalence + RED-proof evidence); D's own leaked fixture repo also fixed (registerForCleanup). An INTERLEAVED A/B (pre-conversion file vs this one, alternating A,B,A,B,A,B, same build, one lane, a host-quiet-check.mjs reading before each run — see the decision record for the full table) proved B genuinely faster in all 3 pairs under measured, varying ambient load (73-97% whole-box CPU): A 189s/193s/208s vs B 159s/133s/140s. 400k is 2-2.5x of B's own 159s max (318k-397.5k), rounded up slightly for a clean number. The PRIOR 750k value (card db6df6b8) was sized off a 257,740ms POOL pass, not a solo one — this file still runs inside the shared 3-lane pool at real gate/merge time, so a future pool-run measurement that reads meaningfully above ~400s should raise this back up rather than trust the solo-only A/B arithmetic alone.
  // card a9119abf — the nine entries below share one basis: 7 full-suite runs with per-file rows, all
  // 2026-09-24 on one host (n=7 per file, one day, one host — not a rate); a kill is censored at 120,000ms,
  // so max pass understates. Margin = 300k / observed max pass (or the sibling's, where marked). Cutoff:
  // an observed kill, or a max pass >= 108,000ms (0.9x the blanket ceiling).
  "batch-merge": 450_000, /* raised from 300_000 by card 0f884c1d: this worker's own solo re-measurement (n=2, foreground, single lane, one host, a host-quiet-check.mjs reading before each run) found this file had grown well past the a9119abf-era basis below: 193,670ms (load 79%) and 170,040ms (load 100%), max 193,670ms — only ~1.55x margin left under the old 300k override. 450k gives ~2.32x the new max (193,670ms). */ // card a9119abf: n=7, max pass 111,133ms, 2 kills (SIGTERM at the ceiling); 2.70x margin at THAT prior, now-stale max — see this entry's own 0f884c1d note above for the current basis.
  "batch-merge-robustness": 300_000, // card a9119abf: n=7, max pass 112,887ms, 2 kills; 2.66x margin.
  "batch-merge-robustness-redundancy": 300_000, // card a9119abf: n=1, 101,942ms in-suite (82s in a targeted run). Carries the override because it is a 4e8e2d82 split half of batch-merge-robustness (2 kills) — inherited risk, not a risk measured for this file itself; 2.94x margin.
  "batch-merge-gate-history": 300_000, // card a9119abf: n=7, max pass 119,740ms, 1 kill; 2.51x margin.
  "batch-merge-reduced-gate": 300_000, // card a9119abf: n=7, max pass 113,101ms, 1 kill; 2.65x margin.
  "batch-merge-gate-retry": 300_000, // card a9119abf: n=7, max pass 108,380ms, 1 kill; 2.77x margin.
  "emit-compare-gate-scope": 300_000, // card a9119abf: n=7, max pass 101,446ms, 1 kill; 2.96x margin.
  "merge-confirm-verdict-cache": 300_000, // card a9119abf: n=7, median 67s, max pass 75,533ms, 1 kill at 120s (a 1.6x-of-max tail spike, not a steady cost); 3.97x margin at the max pass.
  "merge-gate-single-file-retry": 300_000, // card a9119abf: n=7, max pass 108,722ms, 0 kills — included on the >=108,000ms cutoff alone; 2.76x margin.
  "merge-confirm-verdict-cache-retry-links": 220_000, // card 6184e67b: unlike its git-heavy siblings above (e.g. merge-confirm-verdict-cache), this file carried no override and was SIGTERM-killed at exactly the 120,000ms blanket ceiling (120,048ms, op 96c34be6, a real full gate run, 2026-10-01T20:33Z). Per-file history (~/.loom/gate-timing/daemon-per-file-timing.ndjson), n=14 (2026-10-01->2026-10-02, one host): 13 passes 51,147-85,537ms (median 59,511ms, max pass 85,537ms), that 1 SIGTERM kill (censored, true cost unknown). 220k gives ~2.57x margin at the observed max pass.
  // card 2403d1bc — the fourteen entries below are 6184e67b's own discovered follow-up: every other
  // file whose recorded max (per-file history, ~/.loom/gate-timing/daemon-per-file-timing.ndjson,
  // re-pulled fresh 2026-10-02, n=13-14 per file, one host, 2026-10-01->2026-10-02) exceeded 0.6x its
  // then-120s blanket ceiling with no override of its own. None carries an observed SIGTERM kill (every
  // max below is a real completed run, including the two files whose max was an unrelated assertionFailed,
  // not a timeout) — sized at ~2.5x the observed max per this family's established convention, not off
  // an in-suite-kill cutoff (unlike the a9119abf nine above).
  "merge-confirm-fail-identity-void": 265_000, // card 2403d1bc: n=13, max 104,787ms, 0 fails (0.87x of the 120s ceiling, no prior override). ~2.5x that max (2.53x).
  "emit-compare-gate-test-importers": 440_000, // card d1dbf2fd: re-measured SOLO ONLY on current main, post-7b9bafb7/a295432b/fd6d497e (3-concurrent-copy measurement was withheld this round — the host was genuinely contended, see this card's own report): n=2, 167,166ms/174,168ms, 0 fails — both well above 2403d1bc's 102,629ms max. Confirmed this growth is NOT fd6d497e's HARNESS_CONFIG_LOAD_TIMEOUT_MS raise (20s->120s): this file never exercises that timeout/hung-child path (grepped for TIMEOUT/hang/throwing shapes across all 13 scenarios, zero matches), and computeEmitCompareGate (git/worktrees.ts) has no parameter to even pass a smaller timeout through — only the lower-level loadExcludedTestDirNames/loadNotHermeticNames/loadHermeticTestNames exports take one, which is how harness-config-child-load.mjs's own TIMEOUT_MS=1500 trick works, bypassing computeEmitCompareGate entirely. The real driver: scenarios (H)/(I) each make a REAL-CORPUS computeEmitCompareGate call (36,741ms / 30,547ms in the first solo run, ~40% of the file's total) whose cost scales with this repo's actual packages/daemon/test/** file count — now 1,676 vs the 1,324 this file's own header comment recorded "at write time" (+26.5%). ~2.5x the 174,168ms max (435,420, rounded up to 440_000).
  "merge-confirm-verdict-cache-squash-refusal": 235_000, // card 2403d1bc: n=13, max 93,071ms, 0 fails (0.78x of the 120s ceiling, no prior override). ~2.5x that max (2.53x).
  "emit-compare-gate-scope-reclassify": 300_000, // card 2403d1bc's original 210_000 (n=14, max 82,588ms, 0 fails, ~2.5x that max) raised by card 7b9bafb7: that card's own calibration of this file's four internal pollUntil budgets (scenarios M/M2/N/O, each now ambient-overshoot-scaled up to 3x their prior fixed 20-30s) grows this file's own worst-case runtime under contention — matching the 300_000 already used by this file's siblings in the same family (merge-gate-inert-diff, batch-merge-gate-history, gate-status).
  "merge-quarantine-batch": 400_000, // card 2403d1bc: n=13, max 79,763ms at SMALL_MS=10000 (0.66x of the 120s ceiling, no prior override; 2.51x that max). Card cceb62fd raised SMALL_MS 10000->20000 (scenarios B/E's own kill-trigger budget, to chase a CI-only flake) — each of B/E's own hold/poll bounds scales with SMALL_MS, so the worst-case wall time scales too; widened proportionally (same ~2.5x-over-estimated-max convention) rather than measured fresh, since this worker's own WSL repro could not produce a trustworthy new max for this file (see card cceb62fd's own report: WSL's git-spawn/hook overhead for this exact call chain reproducibly exceeded even the raised budget at IDLE, worse than CI's own observed behavior — not a number to extrapolate a real-world max from).
  "merge-confirm-gated-tip-squash": 200_000, // card 2403d1bc: n=13, max 79,498ms, 0 fails (0.66x of the 120s ceiling, no prior override). ~2.5x that max (2.52x).
  "merge-reject-notify-suppress": 200_000, // card 2403d1bc: n=13, max 78,441ms, 0 fails (0.65x of the 120s ceiling, no prior override). ~2.5x that max (2.55x).
  "merge-rest-route-tracked": 360_000, // card 7cf2da07: raised from 195_000 — SIGTERM-killed at that ceiling in a real full gate (op 7fc954d3) with gateCap=2/concurrentGates=2/LOOM_GATE_TEST_CONCURRENCY=3; the retained gate-output log's own [gate:repo-guard] admit/beginSquash/release timestamps show scenarios (1)-(7) completing LOADED at t≈188.6s/189s with (8)/(9) still unrun when the kill fired at 195s, projecting a full LOADED run of roughly 215-240s. Fresh solo maxima: 78.9s (isolated retry, same host), 96s (LOOM_DEV unset) and 113s (LOOM_DEV=1), both on main 250b4b81, both green — 2403d1bc's original 76,113ms basis (n=13, 0.63x of the 120s ceiling, no prior override) predates commit 74f50c39, which added scenarios (8) "attach" and (9) "formula". 360_000 gives ~3.2x the fresh 113,000ms solo max and ~1.5x the ~215-240s LOADED projection above — sized off the loaded evidence, not a flat solo-times-2.5 convention.
  "deploy-staleness": 300_000, // card 2403d1bc baseline: n=14, max 75,929ms (a real assertionFailed run, not a timeout; median pass ~31s). Card 8d8fa497 widened this: `computeAtCapWithRetry` now bounds its own retry excursion by a 60s wall-clock deadline (GIT_TIMEOUT_RETRY_DEADLINE_MS) instead of a ~3-attempt cap, at TWO call sites in this file (23m-fault-proof-retry, 23m) — worst case adds up to ~60s PER site on top of the 2403d1bc baseline (raw worst case ~76s + ~2*60s ≈ 196s); 300s keeps the same ~2.5x-of-worst-case margin this file's siblings use (2.5 * ~120s rounded) rather than a bare pass.
  "merge-commit-kill-confirm": 305_000, // card a295432b: SMALL_MS raised 2000->6000ms (scenario 2 was losing a real `git commit` to the old budget under host load) and HOOK_TICKS 13->39 to preserve the same 1.3x-of-SMALL_MS ratio — re-measured standalone post-change, n=2, 122,000ms/119,000ms, 0 fails. ~2.5x that max (2.5x of 122,000ms), superseding 2403d1bc's pre-change 190_000 (itself 2.5x of a 75,592ms max against the OLD, smaller constants).
  // card a295432b: no prior override (fell back to the 120s blanket ceiling; both were SIGTERM-killed there under a real gate — bb31b486.log). Both files SELF-SCALE internally (a measured CTRL baseline derives a dependent wait as a multiple of it — sdlr: windowMs=max(measured*4,1500); pastuck: a 3-boots x 6+-repos matrix whose per-repo git-call cost itself grows under contention), so their own wall-clock scales with host load MORE than an ordinary fixed-cost test the flat 2.5x-of-one-sample convention assumes. Measured 2026-10-16, one host: solo 67-68s each (n=1 each); loaded (3 self-overlapping copies at once, matching this gate's own LOOM_GATE_TEST_CONCURRENCY=3 pool, n=1 wave each) sdlr 118s, pastuck 100s — both 0 fails. Formula: max(240_000, round(loadedMaxMs * 3)) — 3x (not the flat 2.5x) for the extra headroom this compounding needs, floored at 240_000 per the SIGTERM-at-120s specimen.
  "merge-staged-dirt-lock-race": 360_000, // card a295432b: round(118_000 * 3) = 354_000, rounded up to 360_000 — see the shared formula comment above.
  "pass-a-stuck-worktree-no-replay": 300_000, // card a295432b: round(100_000 * 3) = 300_000 — see the shared formula comment above.
  "batch-merge-hold-crash-window": 368_000, // card 2403d1bc: n=14-15 (ndjson is a live-growing, host-local corpus; recount drifted by one row between this sweep's two passes, same max both times), max 74,588ms, 0 fails (0.62x of the 120s ceiling, no prior override). ~2.5x that max (2.55x).
  "merge-gate-resume-remaining-steps": 190_000, // card 2403d1bc: n=13, max 74,210ms, 0 fails (0.62x of the 120s ceiling, no prior override). ~2.5x that max (2.56x).
  "merge-composer-integrity-warning": 185_000, // card 2403d1bc: n=13, max 72,692ms, 0 fails (0.61x of the 120s ceiling, no prior override). ~2.5x that max (2.54x).
  "merge-confirm-gate-tip-round-trip": 185_000, // card 2403d1bc: n=13, max 72,132ms, 0 fails (0.60x of the 120s ceiling, no prior override). ~2.5x that max (2.57x).
  // card ae141763 — two full merge gates on 2026-10-04 killed 41 files (op 99396155) plus 2 batch-op
  // files (op 54f67e2a) at the 120s ceiling. Every one of the 41 was measured standalone, sequentially,
  // on an already-contended host (a real merge gate ran the whole time, op 438b8ad1/elapsed ~57min) —
  // all 41 passed clean (0 fails), confirming host-wide starvation under concurrent gates, not a hang.
  // Per this card's own DoD, only the two files at or above the a9119abf 0.9x-ceiling (108,000ms) cutoff
  // get an override; every other file's standalone cost was comfortably below that (28s-103s) and is
  // recorded as a contention-only casualty in docs/decisions/cc595ca7 instead of papered over here.
  "merge-gate-retry": 275_000, // card ae141763: standalone 108,800ms on a contended host (0.907x of the 120s ceiling, no prior override, killed op 99396155). ~2.5x that (2.528x).
  "merge-batch-fallback-owner-recycle": 270_000, // card ae141763: standalone 108,000ms on a contended host (0.900x of the 120s ceiling, no prior override, killed op 99396155). ~2.5x that (2.5x). Round 2 (below) re-measured this file at 83,400ms — well under this override's own margin, so it stands unchanged.
  // @decision cc595ca7 — never size a new override off a9119abf's 0.9x-of-ceiling figure applied to a
  // standalone spot-check; that figure is an in-gate-observed cutoff, and a standalone number near it
  // still crossed the ceiling in-gate. No fixed per-file cutoff eliminates host-wide contention.
  "batch-fallback-already-landed-skips-gate-negatives": 240_000, // card 0f884c1d: no prior override (blanket 120s ceiling), not previously measured by an override entry. This worker's own solo measurement (n=2, foreground, single lane, one host, a host-quiet-check.mjs reading before each run): 100,197ms (load 76%) and 81,263ms (load 71%), max 100,197ms — already ~0.84x of the 120s ceiling, thin. 240k gives ~2.40x the max (100,197ms).
  "batch-fallback-already-landed-skips-gate-semantics": 240_000, // card 0f884c1d: sibling of batch-fallback-already-landed-skips-gate-negatives above, same gap (no prior override). This worker's own solo measurement (n=2, foreground, single lane, one host, a host-quiet-check.mjs reading before each run): 83,492ms (load 99%) and 101,180ms (load 87%), max 101,180ms — already ~0.84x of the 120s ceiling, thin. 240k gives ~2.37x the max (101,180ms).
  "batch-guard-release-on-throw": 260_000, /* raised from 185_000 by card 0f884c1d: that 2.524x margin (over a 73,300ms measurement) had decayed — this worker's own solo re-measurement (n=2, foreground, single lane, one host, a host-quiet-check.mjs reading before each run): 114,078ms (load 91%) and 113,661ms (load 73%), max 114,078ms — only ~1.62x margin left under the old 185k override. 260k gives ~2.28x the new max (114,078ms). */ // card ae141763 round 2: standalone 73,300ms on a contended host, timed out at the 120s ceiling in quiet-host gate 438b8ad1 (0.611x of the ceiling); 185k gave ~2.5x that, now-stale figure — see this entry's own 0f884c1d note above for the current basis.
  "batch-merge-branch-advanced-during-gate": 210_000, // card ae141763 round 2: standalone 84,900ms on a contended host, timed out at the 120s ceiling in quiet-host gate 438b8ad1 (0.708x of the ceiling). ~2.5x that (2.474x).
  "batch-merge-retain-hold": 215_000, // card ae141763 round 2: standalone 86,300ms on a contended host, timed out at the 120s ceiling in quiet-host gate 438b8ad1 (0.719x of the ceiling). ~2.5x that (2.491x).
  // card 7080d68c: longest run in 14 days 113s of 175s; about 3x that. Older sizing notes below.
  "mainline-watch-branch-divert": 340_000, // card ae141763 round 2: standalone 70,500ms on a contended host, timed out at the 120s ceiling in quiet-host gate 438b8ad1 (0.588x of the ceiling — the thinnest margin of the six). ~2.5x that (2.482x).
  "merge-batch-cancelled-not-red": 210_000, // card ae141763 round 2: standalone 84,800ms on a contended host, timed out at the 120s ceiling in quiet-host gate 438b8ad1 (0.707x of the ceiling). ~2.5x that (2.476x).
  "batch-merge-watermark-branch-pin": 205_000, // card ae141763 round 2: standalone 82,400ms on a contended host (round 1 had recorded 73,000ms on a different contended pass the same day — see round-2 narrative on cross-run variance), killed op 99396155, above the re-derived 0.60x cutoff. ~2.5x that (2.488x).
  "batch-merge-merge-commits": 510_000, /* raised from 225_000 by card 926c178d: that override was itself SIGTERM-killed (op 1329dc26, 2026-10-23T00:14:15Z, exit at 225,236ms — ~236ms past its own ceiling), confirmed via the retained gate-output log (~/.loom/gate-output/1329dc26-*.log) and the real per-file history (~/.loom/gate-timing/daemon-per-file-timing.ndjson, last 3 days, n=7: 6 passes 70,158-203,562ms, max real pass 203,562ms, plus the 1 kill at 225,236ms). This worker's own solo re-measurement (no load, fresh LOOM_HOME, 2026-10-23): 49,226ms (LOOM_DEV/LOOM_SUPERVISED unset), 54,473ms (LOOM_DEV=1 LOOM_SUPERVISED=1) — both far below the real in-gate max pass, confirming solo alone understates real cost here. 510k gives ~2.51x the real max PASS (203,562ms), not a bare re-derivation off the thin, already-busted prior margin. */ // card ae141763 round 2 (superseded): standalone 89,900ms on a contended host, killed op 99396155, above the re-derived 0.60x cutoff. ~2.5x that (2.503x).
  "batch-post-gate-throw-outcome": 300_000, // card ae141763 round 2: OBSERVED KILL — SIGTERM'd at the 120s ceiling on this worker's own standalone re-measurement today; an immediate second re-run passed clean at 93,100ms. Sized at the observed-kill tier (matching gate-status/merge-gate-inert-diff/emit-compare-gate above), not the ~2.5x-of-pass convention, since the true cost on the killed run is unknown (censored at >=120,000ms).
  "batch-post-gate-throw-main-moved": 250_000, // card 0f884c1d: no prior override (blanket 120s ceiling), not previously measured. This worker's own solo measurement (n=2, foreground, single lane, one host, a host-quiet-check.mjs reading before each run): 109,833ms (load 83%) and 68,453ms (load 90%), max 109,833ms — already ~0.92x of the 120s ceiling, thin. 250k gives ~2.28x the max (109,833ms).
  "dist-importer-check-glue": 1_158_000, // card d1dbf2fd: re-measured SOLO ONLY on current main (3-concurrent-copy measurement withheld this round per manager redirect — the host was genuinely, heavily contended: gate_queue showed TWO other projects' worker gates running concurrently at the time, cap fully occupied). n=3 (one extra run, after the first came back unexplained): 393,964ms (FAIL — exited via assertion failure, code 1, never a SIGTERM kill, but the ROOT CAUSE IS UNEXPLAINED: the run wasn't piped to a log file, so the failing assertion's own output is lost, and it was never reproduced in the next 2 runs), 330,267ms (PASS), 210,346ms (PASS) — contention visibly easing run-to-run (gate_queue's own cross-project entries were still running at the start of this measurement and had partly cleared by the end). Confirmed NOT fd6d497e's HARNESS_CONFIG_LOAD_TIMEOUT_MS raise: this file never calls computeEmitCompareGate at all, has zero TIMEOUT/hang/throwing-shaped scenarios, and its own (15) TIMEOUT scenario stubs `ctx.gate.distTimedOut = true` rather than waiting out any real ceiling. Per manager review: the FAILED run is not a trustworthy cost measurement (it may have been slow BECAUSE something was going wrong, under peak contention) — sized instead off the max PASSING run (330,267ms) ~2.5x (825,668, rounded up to 830_000) — up from 300_000. The 3-concurrent-copy multiple is unmeasured this round.
  "merge-spawn-task-in-flight": 650_000, // card deb7c294: this file's own "(5 setup) the batch gate genuinely started" wait was found timing out (FAIL, ok:false) at its old 15_000ms ceiling under real host load — not a logic race (the per-task claim this proves is set synchronously, before any await, well before the gate subprocess that writes the marker ever spawns) but a too-tight bound on a genuinely slower precondition; the wait's own ceiling was raised to 60_000ms separately (see that file's own comment). Sizing THIS file-level override off the same investigation: idle solo (this worker, post-fix) 82,438ms (0.687x of the 120s ceiling, already thin with no prior override); under a synthetic 10-process CPU-saturation load (16-core host, the same load that reproduced the flake) the whole file took 257,871ms (2.149x — already past the blanket ceiling). 650k gives ~2.52x margin at that loaded max.
  "cap-drain-hold-follows-manager-recycle": 180_000, // card 8f9a2a70: 21 scenarios, each cutting a real worktree; solo 73s at 12 scenarios and 56s at 21 (n=1 each, loaded host)
  // card 7080d68c: longest run in 14 days 126s of 170s; about 3x that. Older sizing notes below.
  "dist-importer-supersede-coverage": 408_000, // card cdc262b5: real-git solo+batch merges (7 scenarios); solo-measured 66,000ms (n=1, 2026-11-06, this host, otherwise idle) ~2.5x
  // card 18e75915: the 15 files below were all re-classified from the 2026-10-16 red full gates
  // (ops cc595970/bb31b486/2fb582d6/fe1978b0/71c7f46a) as genuine FILE-ceiling kills (every observed
  // failure carries "exit timeout (killed (exited via signal SIGTERM after kill))", never an internal
  // exit-1/waitUntil failure), not already covered by any entry above. Before measuring 3 concurrent
  // copies of each, confirmed self-overlap safety: every file keys its LOOM_HOME/tmp-repo dirs off
  // os.tmpdir() + Date.now()+process.pid or a Date.now()+random suffix, and none binds a fixed port/
  // server — so 3 copies of one file never collide. FLOOR: every one of these was observed SIGTERMed at
  // the 120s ceiling under REAL gate load (heavier than 3 self-copies), so no new entry below 240_000 even
  // when 2.5x the measured loaded max comes out lower — per-entry note below states which apply.
  "merge-batch-all-dropped-gate-status": 415_000, // card 18e75915: SIGTERMed at the 120s ceiling in gates 2fb582d6 and fe1978b0 (2026-10-16 red full gates), no prior override. Measured 2026-10-16, one host: solo 38,290ms (n=1), loaded 164,333ms with 3 concurrent copies of this file (n=3 copies, 1 wave). 415k gives ~2.52x the loaded max.
  "merge-batch-completion-notice": 295_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate 2fb582d6 (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 24,666ms (n=1), loaded 116,470ms with 3 concurrent copies of this file (n=3 copies, 1 wave). 295k gives ~2.53x the loaded max.
  "merge-quarantine-raise-protect-failure": 530_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate bb31b486 (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 66,415ms (n=1), loaded 210,807ms with 3 concurrent copies of this file (n=3 copies, 1 wave). 530k gives ~2.51x the loaded max.
  "merge-quarantine-unknown-provenance": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate bb31b486 (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 26,393ms (n=1), loaded 33,833ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 84,583ms. Floor 240s: SIGTERMed at 120s in gate bb31b486.
  "batch-fallback-already-landed-skips-gate": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate 71c7f46a (2026-10-16 red full gate), no prior override — this is the core/remainder file from the 45d6e631 split, re-measured fresh (the -negatives/-semantics siblings are untouched by this card). Measured 2026-10-16, one host: solo 64,743ms (n=1), loaded 55,567ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 138,918ms. Floor 240s: SIGTERMed at 120s in gate 71c7f46a.
  "batch-merge-dirty-worktree-retained": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate 71c7f46a (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 33,120ms (n=1), loaded 40,394ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 100,985ms. Floor 240s: SIGTERMed at 120s in gate 71c7f46a.
  "batch-merge-diverted-not-cached": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate 71c7f46a (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 19,142ms (n=1), loaded 27,398ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 68,495ms. Floor 240s: SIGTERMed at 120s in gate 71c7f46a.
  "batch-merge-gate-resume-remaining-steps": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate 71c7f46a (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 22,183ms (n=1), loaded 44,094ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 110,235ms. Floor 240s: SIGTERMed at 120s in gate 71c7f46a.
  "batch-merge-gate-retry-forfeit": 280_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate 71c7f46a (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 37,859ms (n=1), loaded 56,897ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 142,243ms. Floor 240s: SIGTERMed at 120s in gate 71c7f46a.
  "solo-merge-watermark-branch-pin": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate cc595970 (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 36,094ms (n=1), loaded 52,340ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 130,850ms. Floor 240s: SIGTERMed at 120s in gate cc595970.
  "worktree-nested-repo-guard": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate 2fb582d6 (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 29,310ms (n=1), loaded 43,976ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 109,940ms. Floor 240s: SIGTERMed at 120s in gate 2fb582d6.
  "worktree-process-reap": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate 2fb582d6 (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 17,315ms (n=1), loaded 23,365ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 58,413ms. Floor 240s: SIGTERMed at 120s in gate 2fb582d6.
  "codescape-lifecycle-hooks": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate 71c7f46a (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 60,193ms (n=1), loaded 46,988ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 117,470ms. Floor 240s: SIGTERMed at 120s in gate 71c7f46a.
  "emit-compare-gate-not-hermetic": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gate 71c7f46a (2026-10-16 red full gate), no prior override. Measured 2026-10-16, one host: solo 69,727ms (n=1), loaded 38,233ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 95,583ms. Floor 240s: SIGTERMed at 120s in gate 71c7f46a.
  "pending-op-settle-lineage": 240_000, // card 18e75915: SIGTERMed at the 120s ceiling in gates bb31b486 and 71c7f46a (2026-10-16 red full gates), no prior override. Measured 2026-10-16, one host: solo 82,210ms (n=1), loaded 81,317ms with 3 concurrent copies of this file (n=3 copies, 1 wave) — 2.5x the loaded max is only 203,293ms. Floor 240s: SIGTERMed at 120s in gates bb31b486, 71c7f46a.
  // card 926c178d: the four entries below were all SIGTERM-killed at the 120s blanket ceiling in the SAME
  // real full gate (op 1329dc26, 2026-10-23, confirmed via the retained gate-output log
  // ~/.loom/gate-output/1329dc26-*.log and the real per-file history
  // ~/.loom/gate-timing/daemon-per-file-timing.ndjson, last 3 days) — the incident that blocked ~13
  // reviewed branches (three consecutive full gates red on load-sensitive timing). Each is sized at ~2.5x
  // its own REAL MAX PASS from that same ndjson history, not off a bare solo-time factor (cc595ca7) — this
  // worker's own solo re-measurement (fresh LOOM_HOME, no load, 2026-10-23, both env states) is noted per
  // entry as a LOWER-bound corroboration only: every solo number measured well below the real in-gate max
  // pass, confirming solo alone understates real cost for this family (consistent with a9119abf's own
  // "no fixed per-file cutoff eliminates host-wide contention" caution) — standing constraints for this
  // card forbid generating synthetic load to get a better number, so the real ndjson history (genuine
  // fleet contention, not a self-overlap simulation) is the best available evidence.
  "worktree-gone-landing-unconfirmed": 300_000, // card 926c178d: no prior override (blanket 120s ceiling). ndjson n=9 (last 3 days): 5 kills at/near 120,000-120,408ms, max REAL PASS 118,527ms (already within 1.5s of the ceiling even on a passing run) — 300k gives ~2.53x that max pass. Solo (this worker, 2026-10-23): 95,694ms (LOOM_DEV/LOOM_SUPERVISED unset), 95,415ms (LOOM_DEV=1 LOOM_SUPERVISED=1); manager's own prior re-run reported 102s, unloaded — both well below the real max pass.
  "landing-unread": 180_000, // card 208caeb3: solo 56-71s on one host; ~2.5x the max
  "merge-spawn-tracked": 275_000, // card 926c178d: no prior override (blanket 120s ceiling; was previously in the "measured safe with NO override" bfbe616b/ISOLATED_REAL_SPAWN_BASENAMES set — that measurement has since aged out). ndjson n=9 (last 3 days): 2 kills at the 120s ceiling, max REAL PASS 109,402ms — 275k gives ~2.51x that max pass. Solo (this worker, 2026-10-23): 59,889ms (LOOM_DEV/LOOM_SUPERVISED unset), 56,331ms (LOOM_DEV=1 LOOM_SUPERVISED=1) — both well below the real max pass.
  "batch-merge-hold-branch-keyed": 240_000, // card 926c178d: no prior override (blanket 120s ceiling). ndjson n=9 (last 3 days): 3 kills at/near the 120s ceiling, max REAL PASS 95,907ms — 240k gives ~2.50x that max pass. Solo (this worker, 2026-10-23): 44,349ms (LOOM_DEV/LOOM_SUPERVISED unset), 37,288ms (LOOM_DEV=1 LOOM_SUPERVISED=1) — both well below the real max pass.
  "batch-merge-rollback-abort": 285_000, // card 926c178d: no prior override (blanket 120s ceiling). ndjson n=7 (last 3 days): 2 kills at/near the 120s ceiling, max REAL PASS 112,962ms — 285k gives ~2.52x that max pass. Solo (this worker, 2026-10-23): 41,388ms (LOOM_DEV/LOOM_SUPERVISED unset), 47,220ms (LOOM_DEV=1 LOOM_SUPERVISED=1) — both well below the real max pass.
  // @decision cc595ca7 (Card 99f5f0cd) — never treat 450_000 below as a measured margin: no real pass exists for
  // these 2 anywhere in the ndjson history, so re-size them from the first real passing rows once
  // those exist, not from this comment.
  "mainline-watch-trust-ledger": 450_000, // card 99f5f0cd, censored sizing — see the decision note above this entry.
  "mainline-watch-landing-trust-freeze": 450_000, // card 99f5f0cd, censored sizing — see the decision note above this entry.
  "mainline-watch-own-commit-verify": 600_000, // card 3e51ebf0: RESIZED from 450_000 (card 99f5f0cd's own censored placeholder above, now resolved for this entry). Per-file history (daemon-per-file-timing.ndjson, read-only), one clean post-growth pass since the file's last change (main d50845da): 226,755ms (2026-10-25T19:42:28Z, in-suite). This worker's own solo re-run confirmed it: 241,753ms (n=1, PASS, 0 fails, 2026-10-25). 600k gives ~2.48x the observed max (241,753ms).
  "mainline-ledger-rebind-race": 590_000, // card 3e51ebf0: new in 26c12fac, no prior override (blanket 120s ceiling) — the dist-importer check after landing d50845da SIGTERM-killed it at exactly the 120,114ms ceiling (op 5ad9b273), and another worker (card dae603ba) reported it running past 180s solo. This worker's own solo re-run: 235,897ms (n=1, PASS, 0 fails, 2026-10-25, one host, foreground/single-lane). 590k gives ~2.5x that solo max.
  "vault-commit-code-repo-guard": 210_000, // card 3e51ebf0: new in 209b25a8, no prior override (blanket 120s ceiling), no related sibling entry elsewhere in this map to sit beside — grouped here with this card's other new entries instead. This worker's own solo run: 84,033ms (n=1, PASS, 0 fails, 2026-10-25). 210k gives ~2.5x that solo max.
  "batch-merge-divert-unverified-nudge-text": 150_000, // card 3e51ebf0: grown in 5832c8e9, no prior override (blanket 120s ceiling). Per-file history (daemon-per-file-timing.ndjson, read-only), one clean pass since the file's last change: 61,090ms (2026-10-25T21:06:13Z, in-suite, just above the 0.5x-of-ceiling cutoff). This worker's own solo re-run: 54,553ms (n=1, PASS, 0 fails, 2026-10-25). 150k gives ~2.46x the observed max (61,090ms).
  "merge-confirm-dirty-gate-verdict-cache": 230_000, // card 0f884c1d: NOT the -retry-and-guard sibling below (that one already carries its own 0bfd9b7c-sized override) — this is the plain file, no prior override (blanket 120s ceiling), not previously measured. This worker's own solo measurement (n=2, foreground, single lane, one host, a host-quiet-check.mjs reading before each run): 99,310ms (load 82%) and 86,330ms (load 87%), max 99,310ms — already ~0.83x of the 120s ceiling, thin. 230k gives ~2.32x the max (99,310ms).
  "merge-confirm-verdict-cache-solo-merge-transient": 240_000, // card 0f884c1d: no prior override (blanket 120s ceiling), not previously measured. This worker's own solo measurement (n=3, foreground, single lane, one host, a host-quiet-check.mjs reading before each run): 88,630ms (load 68%, PASS), 103,827ms (load 93%, 2 unrelated assertion failures — a host-contention-correlated flake in [positive]'s own resetCalls/resetTimeoutsSeen checks, reported separately; not a timeout/kill and not resized around here), 92,287ms (load 61%, PASS) — max wall time 103,827ms, already ~0.87x of the 120s ceiling, thin. 240k gives ~2.31x the max (103,827ms).
  "merge-confirm-dirty-gate-verdict-cache-retry-and-guard": 280_000, // card 0bfd9b7c: measured by a taskless QA check (worker 35626365, gen 442) — no prior override (blanket 120s ceiling). Per-file history (daemon-per-file-timing.ndjson): 8 passes 59,600-110,100ms (max 0.917x of the ceiling) and 2 SIGTERM kills at ~120,000ms (one at 13:13Z predating commit 6d13a03f, the other inside 6d13a03f's dist-importer check at 20:10Z on a loaded host). Traced: 6d13a03f's appendEvent change is NOT on a blocking path here (no open transaction, no listener wired in this test) — load/timing, not a hang, so per cc595ca7 the fix is an override, not a blanket raise. Direct solo re-runs on main: 53s/90s/94s (LOOM_DEV unset) and 98s (LOOM_DEV=1), all pass. 280k gives ~2.544x the observed max pass (110,100ms), matching this family's ~2.5x-of-max-pass convention for a file with an OBSERVED kill (a9119abf).
  // card 3aad1cb3: full merge gate 1b812d96 SIGTERM-killed batch-merge-head-moved.mjs at its 120s blanket
  // ceiling (card 95940402 had grown it by ~746 lines the same day, landing UNGATED — no full-gate timing
  // history existed at the new size). Fix was a SPLIT, not an override, along the 043d83d2-vs-95940402
  // scenario boundary (every scenario after (J) is self-contained — verified by grep before splitting;
  // see the file's own header comment): the retained-name file batch-merge-head-moved.mjs (card
  // 043d83d2's own (A)-(J) worktree-REF scenarios) measured 73s solo at split time, 2026-10-25, one host.
  // That single measurement did NOT hold — card 75e8a845 found the file at a 50% fail-or-timeout rate in
  // gate-load ndjson history; see its own override entry below for the re-sizing. The new sibling file
  // below (card 95940402's own landed-COMMIT-identity scenarios, (K)-(S1)) does not clear the blanket
  // ceiling on its own either.
  "batch-merge-displaced-trailer-hook": 270_000, // card 45036494 round 3: a predecessor seat reported 108,500ms solo; this seat's own re-measurement (2026-10-25, one host, 4 real merge_batch setups+confirms across 4 temp repos) is 107,999ms — using the LARGER figure (108,500ms) per the round's own instruction, since only the blanket 120,000ms ceiling covered this file before now, with no SIGTERM observed yet. 270k gives ~2.49x that figure, matching this family's ~2.5x-of-solo convention.
  // card 7080d68c: longest run in 14 days 440s of 650s; about 3x that. Older sizing notes below.
  "stale-generation-landedtip-content-check": 1_320_000, // card c7dc99bf round 3: the file grew (3 new pipeline scenarios + an ADVANCE_SKIP_LAG real-git check) past round 2's own measurement — solo 119.3s then 132.7s (n=2, both PASS, 0 fails, 2026-10-26, one host), the SECOND run already past the 120,000ms blanket ceiling on its own. 330k gave ~2.49x the 132.7s max solo, matching this family's ~2.5x-of-max-solo convention (see the bullet immediately above for why a9119abf's thin-margin bar doesn't govern this real-git file family). ROUND 4: the file grew again (2 new scenarios + a producer-side repo + mutation/cap proofs) — solo 144.55s (n=1, PASS, 2026-10-26, same host); 330k still gave ~2.28x, left unchanged. ROUND 5: 5 new real-producer scenarios (SPECIAL_NAME_*) plus a per-candidate plausibility-net git call (merge-base + up to 2 ls-tree reads per stamped path) made the file genuinely slower, not just longer — solo 200.4s (n=1, PASS, 2026-10-26, same host), which 330k no longer covers at even 2x. RAISED to 460k (~2.30x), back within the family's 2-2.5x convention. ROUND 6: the per-candidate plausibility-net cost ITSELF was the fix (one full-tree `ls-tree -r` per side instead of per-path reads, run only after the content check attributes) — the file is net FASTER despite 4 new direct-proof blocks added (parse-robustness, bracket-precision, backslash-net x2) — solo 174s then 177s (n=2, both PASS, 0 fails, 2026-10-26, same host). LOWERED to 400k (~2.26x the 177s max), back within the family's 2-2.5x-of-max-solo convention rather than left at round 5's now-stale 460k. CARD 1cf79e64: the F4/F4b fix (recordedTipContentLanded rebuilt on fullTreeEntries) plus 4 new direct-proof blocks (F4/F4b real-git repro, a non-ASCII + case-variant path-key-exactness block, an empty-stamp fail-closed proof) grew the file again — solo 275s (n=1, PASS, 0 fails, 2026-10-26, same host), which 400k no longer covers at even 1.5x. RAISED to 650k (~2.36x), back within the family's 2-2.5x-of-max-solo convention. ROUND 2 (Code Review 1abba72c): 2 new PIPELINE-level scenarios + a UTF-8 decode-safety block (2 checks) grew the file again — solo 292s (n=1, PASS, 0 fails, 2026-10-26, same host); 650k still gives ~2.23x, within the 2-2.5x convention — left unchanged. CARD 1e7d6956: 6 new isolated-pair scenarios (DISCOVERY_DEFINITIVE/CHAIN_DEFINITIVE/DISCOVERY_SPAWN_FAIL_RETRIES/DISCOVERY_TIMEOUT_TRANSIENT, plus a flipped-and-extended former DISCOVERY_TIMEOUT_ESCALATES and a new CHAIN_TRANSIENT/DISCOVERY_BOUND_ATTEMPTS pair from this card's own first round) grew the file again — solo 313s (n=1, PASS, 0 fails, 2026-10-27, same host); 650k still gives ~2.08x, within the family's 2-2.5x convention — left unchanged.
  "batch-merge-head-moved": 285_000, // card 75e8a845: investigated a 50% fail-or-timeout rate (ndjson daemon-per-file-timing.ndjson, 14 runs over the last 2 days). Classified ALL 7 failures as plain 120,000ms SIGTERM-timeout kills, 0 real assertion failures — every retained gate-output FAILURES-block line quotes the LAST scenario that PASSED before the kill (e.g. "batch-merge-head-moved (exit timeout (killed (exited via signal SIGTERM after kill))): PASS (K3 landedtip) canonical main untouched"), never a FAIL assertion; ndjson failureDetail.messages is [] on every one. Not reproduced in 6 solo trials on main ebe018b4 (worktree cut from main, `pnpm build` clean, one at a time, foreground): 83,948-86,233ms across 3 runs with LOOM_DEV/LOOM_SUPERVISED unset, 71,434-75,504ms across 3 runs with LOOM_DEV=1 LOOM_SUPERVISED=1 — all 6 PASS, 0 fails. 285k gives ~2.51x the ndjson's own observed in-suite max PASS (113,613ms), sized off that contended-not-quiet number the same way as the sibling entry below (card 3aad1cb3), since quiet-host solo understates this real-git/worktree-heavy family's real cost under fleet contention.
  "batch-merge-head-moved-commit-identity": 400_000, // card 3aad1cb3: direct solo runs, 2026-10-25, one host, concurrency 2 with a real merge gate holding the other lane (gate_queue checked before each run): 145,000ms and 130,000ms (n=2, both 80/80 PASS, 0 fails) — both already past the 120,000ms blanket ceiling even before any gate-level contention. 400k gives ~2.76x the observed max (145,000ms), matching this family's ~2.5x-of-max-pass convention.
  "merge-batch-drop-reasons": 360_000, // raised from 250k so that a settle wait that runs out (60s + its 120s grace window) is reported by name. Before that: card 3667a908:dist-importer check 0cd325b2 (2026-10-25, after b4cc7114's ungated landing, main 0638b4f8) SIGTERM-killed this file at the 120,000ms blanket ceiling, no prior override — every printed assertion had passed. QA measured: solo on main, 37-52s across 6 runs (both LOOM_DEV/LOOM_SUPERVISED states), all pass; per-file history (~/.loom/gate-timing/daemon-per-file-timing.ndjson, read-only), all 12 entries: median ~74s, max clean 109.4s (0.912x of the ceiling), 1/12 killed at 120s. The test file itself has had no commits since 2026-09-24 while the src it exercises grew with no step-change — LOAD-ONLY margin compression, not a hang. 250k gives ~2.29x the max clean pass (109,400ms), inside the card's own instructed 2-2.5x band.
  "branch-gone-ledger-cutover-gate": 600_000, // card 6cf10d10: cut this file's runtime by replacing REAL confirmWorkerMergeTracked/mergeBatchTracked landings used as pure setup scaffolding with a shared seedLedgerLanding helper (writes through the SAME Db.recordMainlineLandedCommit entry point the real writer's own chokepoint calls — service.ts's recordMainlineLedgerEntryIfRepoUnchanged, solo call site ~21386, batch call site ~23006 — proven equivalent by this file's own new EQUIVALENCE CHECK scenario) for 14 of the file's 25 scenarios, and replacing N individual `git commit-tree` spawns with ONE `git fast-import` call (this file's own pre-existing buildChainCapFixture/fastImportFillerChain pattern) for the 4 scenarios already seeding directly but spawn-heavy (DEPTH/M2-REGRESSION/SPAWN-COUNT/MANY-UNRELATED-ROWS — the card 2a0c57d6 premise that these drove "300 sequential real landings" was itself wrong: measured directly, none of the four ever called confirmWorkerMergeTracked at all). Exactly 4 scenarios (RECORDED, LAUNDER, MERGEIN-BATCH, the new EQUIVALENCE CHECK) are deliberately kept on real landings as wiring-integration anchors; round 2 (Code Review 18e5e030) added a real batch-row-shape pin to MERGEIN-BATCH itself (exactly one new row, branch "feat", base/tip/span all asserted) since the EQUIVALENCE CHECK only covers the solo shape. RED-proof: two gate-defeating mutations (classifyAgainstLedger forced to "recorded"; verifyGoneBranchLanding's goneBranchLedger forced undefined) each correctly reddened every negative-claim scenario (converted and real-landing alike) and none else; a third, CR5-shaped mutation (the row-prune filter replaced with an accept-all) reddened ONLY GENUINE INTERMEDIATE ABOVE CAP's own fix-check, re-confirming round 6's isolated prune-dependence finding under the new setup. Measured, one host, solo/foreground/single-lane: round 1 (2026-10-25, post-conversion, 3 runs) 152.9s / 174.7s / 183.9s; Code Review 18e5e030's own solo run (host load unmeasured) 245.0s; round 2 re-measurement (post round-2 fixes, 1 run) 202.4s. All 5 runs PASS, 0 fails. 600,000 gives ~2.45x the largest observed max (245,000ms, the Code Review's own run), inside a9119abf's 2-2.5x-of-max-solo band.
  // comment-anchor-lint is listed once, above, at the higher 300_000; a second entry here overrode it. Older note, card 0c474dda: solo re-runs on main, 2026-10-26, one host, foreground: 51,504ms / 64,077ms / 70,582ms (n=3, all PASS, 0 fails) — well under a9119abf's own 108,000ms (0.9x-of-ceiling) bar for adding an override on margin alone. Overridden anyway, on the owner's instruction, because that bar is ITSELF under revision (card ae60cd4e, open) on evidence from card 75e8a845 (see that entry above, "batch-merge-head-moved"): a file passing solo at 83,948-114,000ms range was SIGTERM-killed at the 120,000ms blanket ceiling in 7 of 14 in-suite runs — real contention under the 3-lane gate roughly doubling solo cost, zero real assertion failures. This file's own 51-71s solo range, at similar run-to-run variance, has no margin left once that same contention applies before a9119abf's bar would ever trip. 180k gives ~2.55x the observed solo max (70,582ms).
  // card 7080d68c: longest run in 14 days 214s of 310s; about 3x that. Older sizing notes below.
  "landed-tip-trailer-unverifiable-retains-branch": 650_000, // card f2b4d684: round 7 (CR6) added two more scenarios (f, g, each driving 3-4 real confirmWorkerMergeTracked calls), growing past round 6's own 275_000 override's 109,529ms basis. Re-measured solo, foreground, single-lane, 2026-10-27, one host: 123,691ms / 121,465ms (n=2, PASS, 0 fails). 310k gives ~2.51x the observed solo max (123,691ms), matching this family's ~2.5x-of-solo convention.
  // card 7080d68c: a full gate on a loaded host must not die of a tight limit. Each file below had a longest run in
  // the 14 days to 2026-12-24 (per-file timing history, one host, gate runs, passes and kills) at 0.6 of its limit or
  // more; each gets about 3x that run. The blanket TEST_TIMEOUT_MS stays.
  "worktree-wedge-retry": 370_000, // 120s against the 120s default, a kill at the limit so the true cost is higher
  "worktree-reuse-follow-review": 370_000, // 120s against the 120s default, a kill at the limit so the true cost is higher
  "commit-trailers-solo-merge": 370_000, // 120s against the 120s default, a kill at the limit so the true cost is higher
  "card-policy-merge-batch": 350_000, // 116s against the 120s default
  "mergebatch-finishalreadymerged-refusal": 350_000, // 115s against the 120s default
  "merge-confirm-squash-refusal-recall": 350_000, // 115s against the 120s default
  "batch-merge-empty-tip-cleanup-drop": 330_000, // 108s against the 120s default
  "canonical-refusal-guidance-on-every-surface": 300_000, // 98s against the 120s default
  "give-up-hold-scales-with-paste-size": 280_000, // 93s against the 120s default
  "trailers-off-real-landing-ledger": 280_000, // 93s against the 120s default
  "mainline-readopt": 280_000, // 93s against the 120s default
  "worktree-recut-in-the-way": 280_000, // 91s against the 120s default
  "paused-resume-recycle": 280_000, // 91s against the 120s default
  "commit-trailers-batch-merge": 270_000, // 88s against the 120s default
  "project-checkout-branch-unmerged-trust": 260_000, // 85s against the 120s default
  "canonical-landing-signatures": 250_000, // 80s against the 120s default
  "mainline-watch-first-sight-no-stray-seed": 250_000, // 80s against the 120s default
  "mainline-watch-bounds": 240_000, // 77s against the 120s default
  "merge-gate-reuse-robustness": 230_000, // 77s against the 120s default
  "project-checkout-branch-create": 230_000, // 76s against the 120s default
  "cut-base-sha-confirm-and-batch": 230_000, // 74s against the 120s default
  // card f6e67afa: some thirty real-git worlds, one after another; solo 119s to 267s (the last on a loaded host)
  "review-sparse-worktree": 540_000,
  // card f6e67afa: a table of every state of a folder and real spawns after each way out; solo 112s to 187s
  "review-sparse-pointers": 420_000,
  "landed-folder-sparse": 450_000, // card f6e67afa: real landings and two reviews; 82s to 217s on one loaded win32 host
};
// Card fc53ea74: codex-doctrine-real-spawn's own 300_000 override moved to
// `_codex-real-spawn-lock.mjs`'s `CODEX_OWN_WORK_BUDGET_MS` (that file's own doc carries card 3791b14e's
// still-binding constraint). Every codex-real-spawn family member's EFFECTIVE timeout is now resolved
// dynamically by `resolveEffectiveTimeoutMs` below, never read from this static map.

/** @decision fc53ea74 — a codex-family member's outer timeout must equal `computeCodexFileCeilingMs`'s
 *  own work-plus-wait sum, the ONE place that sum is computed, so it can never silently undercut the
 *  lock's own `WAIT_TIMEOUT_MS` the way the old static-map ceiling did.
 *
 *  Resolves the EFFECTIVE per-file timeout `runOne` gives a test file: an ordinary (non-codex) file is
 *  byte-identical to before this card (`TEST_TIMEOUT_OVERRIDES[name] ?? TEST_TIMEOUT_MS`); a
 *  `CODEX_REAL_SPAWN_SET` member instead gets its own work allowance plus the lock's cap-derived wait
 *  budget, both read from `_codex-real-spawn-lock.mjs`.
 *
 *  The import stays a LAZY, call-site `await import()` (never module-top), same reason as the sibling
 *  lazy import a few lines up (card 3791b14e): this function is only ever called from `runOne`'s real
 *  execution path, never from the two fixture-repo loaders a top-level import would break.
 *
 *  `cap` is optional so a test can pin a specific value deterministically — omitted, it resolves the SAME
 *  live `LOOM_GATE_CONCURRENT_CAP` env var the lock itself reads, via the identical
 *  `resolveGateCapFromEnv`. */
export async function resolveEffectiveTimeoutMs(name, cap) {
  const { CODEX_REAL_SPAWN_SET, CODEX_OWN_WORK_BUDGET_MS, DEFAULT_CODEX_OWN_WORK_BUDGET_MS, computeCodexFileCeilingMs, resolveGateCapFromEnv } =
    await import("../test/_codex-real-spawn-lock.mjs");
  if (!CODEX_REAL_SPAWN_SET.has(name)) return TEST_TIMEOUT_OVERRIDES[name] ?? TEST_TIMEOUT_MS;
  const resolvedCap = cap ?? resolveGateCapFromEnv(process.env.LOOM_GATE_CONCURRENT_CAP);
  const ownWork = CODEX_OWN_WORK_BUDGET_MS[name] ?? DEFAULT_CODEX_OWN_WORK_BUDGET_MS;
  return computeCodexFileCeilingMs(ownWork, resolvedCap);
}

// @decision 0f0816e2 — this JUDGMENT-CURATED set of real-spawn/daemon-boot-heavy basenames runs FIRST and
// SEQUENTIALLY (pool size 1) before the remainder runs in the existing concurrent pool, unchanged; it does
// not itself prove or fix the intermittent full-suite hang it targets — full reasoning in the record.
//
// Membership is curated by reading each file, never derived by a `*real*`/`*gate*` name-pattern grep —
// same discipline as STATIC_GUARD_REPO_PATHS (git/worktrees.ts), for the same reason. See the record for
// the full per-basename grep-count accounting (every measured number kept there) and the
// test-daemon-gate-timing-sigkill.mjs export-driven incident this list caused when merge-repo-mutex moved
// into it. merge-canonical-dirty-overlap-backstop/merge-canonical-untracked-overlap-backstop (cards
// 4b7ff996/98d6264d) are members here for the same real-git-subprocess-volume reasoning; the production
// preflight mechanisms each exercises are those cards' own decisions against git/worktrees.ts, not this one.
//
// Exported (not module-local): test-daemon-gate-timing-sigkill.mjs asserts its own FAST/SLOW basenames
// land in the SAME phase against this exact set at import time — do not stop exporting it, or drop this
// list's discipline for a name-pattern shortcut; see the record for the incident that made this necessary.
export const ISOLATED_REAL_SPAWN_BASENAMES = [
  "kickoff-real-spawn",
  "merge-gate-inert-diff",
  "emit-compare-gate",
  "gate-status",
  "merge-confirm-completion-nudge",
  "merge-spawn-tracked",
  "gate-timeout-circuit-breaker",
  "merge-repo-mutex",
  "merge-stranded-backstop",
  "merge-gate-reuse",
  "merge-canonical-dirty-overlap-backstop",
  "merge-canonical-untracked-overlap-backstop",
];
export const ISOLATED_REAL_SPAWN_SET = new Set(ISOLATED_REAL_SPAWN_BASENAMES);
// Fixed at 1, deliberately NOT an env-tunable dial — out of scope per the card: this changes scheduling
// SHAPE, not the concurrency BUDGET (LOOM_GATE_TEST_CONCURRENCY/DEFAULT_CONCURRENCY/MAX_CONCURRENCY, all
// unchanged by this card).
const ISOLATED_PHASE_POOL_SIZE = 1;

// @decision 0f0816e2 — this CR follow-up (Loom lead direction, 2026-08-28) is OPT-IN, default OFF: a
// measured wall-clock tax (+229.4s/+117% on a 10-file subset; est. +230-285s embedded in the real gate) for
// a benefit this card's own DoD-4 forbids claiming, so it must never default on or be flipped via config.
//
// See the record for the full measurement (before/after, aggregate vs. wall-clock) and the staleness note:
// this estimate was taken against a 10-file list and the membership list is 12 today, so enabling now
// costs MORE than quoted. LOOM_GATE_ISOLATED_REAL_SPAWN_PHASE=1 opts in deliberately (e.g. a DoD-5
// timeout-rate observation) — never via the gate command or a daemon config pin (same posture as
// `gate-cap-is-2-by-owner-decision-never-change-silently`). Flag off ⇒ isolatedPhaseFileCount/
// isolatedPhasePoolSize on the NDJSON rows both read 0 — a flat run's honest signal, not a fabricated "1".
const ISOLATED_REAL_SPAWN_PHASE_ENABLED = process.env.LOOM_GATE_ISOLATED_REAL_SPAWN_PHASE === "1";

// Card 3791b14e: the real-codex-spawn family (CODEX_REAL_SPAWN_BASENAMES, imported above from
// `_codex-real-spawn-lock.mjs` — the single source of truth for membership) is scheduled sequentially,
// ALWAYS-ON, pool size 1 — deliberately SEPARATE from ISOLATED_REAL_SPAWN_PHASE_ENABLED just above: it is
// never gated by that flag, never reads it, and runs this way regardless of its value. That flag is a
// different, larger, owner-approved opt-in cost tradeoff for a different file set (see its own doc above
// for the measured +24-30% per-gate cost); this grouping is unconditional because the alternative —
// sizing `_codex-real-spawn-lock.mjs`'s own wait budget to cover N-1 concurrently-running real `codex`
// processes — is what went stale the moment a 3rd/4th contender was added (that card's own root cause).
// Making the scheduler itself serialize this family turns that lock into a pure backstop instead of the
// primary means of exclusion. Fixed at 1 for the same reason ISOLATED_PHASE_POOL_SIZE is fixed above:
// this changes scheduling SHAPE for a specific, named, small file set, not the general concurrency budget.
const CODEX_REAL_SPAWN_PHASE_POOL_SIZE = 1;

const tmpRoots = [];

// Card e26f3199: on a timeout the harness used to report `status: "timeout"` and DISCARD the child's
// real exit status — so "the child completed successfully and 'close' merely arrived late" (mechanism A:
// a grandchild that inherited the stdio pipe kept it open after the child itself was long gone — Node
// fires 'exit' the moment the process terminates, but 'close' only once every stdio stream referencing
// that pipe is closed) was indistinguishable from "genuinely wedged, killed, and never exited" (mechanism
// B). `exitAt`/`timeoutFiredAt` are the discriminator, MEASURED rather than argued: if the child's own
// 'exit' fired before the timer ever called `child.kill()`, nothing here was actually killed — something
// downstream just kept the pipe open.
//
// Pure classifier so a test can drive every combination directly. Never guesses: `exitAt: null` (the
// child's own 'exit' was never observed at all, e.g. it's still genuinely running when 'close' somehow
// fires, or the process truly never exited) is reported as "killed, never exited", not a fabricated exit.
export function describeTimeoutDetail({ exitAt, exitStatus, exitSignal, timeoutFiredAt }) {
  if (exitAt !== null && timeoutFiredAt !== null && exitAt <= timeoutFiredAt) {
    return exitSignal ? `child had already exited via signal ${exitSignal}` : `child had already exited ${exitStatus}`;
  }
  if (exitAt !== null) {
    return exitSignal ? `killed (exited via signal ${exitSignal} after kill)` : `killed (exited ${exitStatus} after kill)`;
  }
  return "killed, never exited";
}

// Card e26f3199: the actual spawn/timeout/exit/close wiring, factored out of `runOne` so a test can drive
// it directly against a purpose-built fixture without duplicating this logic or spawning the whole gate.
// Never rejects — a spawn error is captured as a failure, same posture as before this card. `env`
// defaults to node's own `spawn` default (`process.env`) when omitted, same as passing nothing at all.
export function spawnWithTimeout(execPath, argv, { timeoutMs, env } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timeoutFiredAt = null;
    let exitStatus = null;
    let exitSignal = null;
    let exitAt = null;

    const child = spawn(execPath, argv, { env });
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });

    const timer = setTimeout(() => { timedOut = true; timeoutFiredAt = Date.now(); child.kill(); }, timeoutMs);

    // Node fires 'exit' the instant the process itself terminates — always before 'close' — so this is
    // the child's REAL exit, captured regardless of whether a timeout ever happens.
    child.on("exit", (status, signal) => {
      exitStatus = status;
      exitSignal = signal;
      exitAt = Date.now();
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false, status: null, stdout, stderr: `${stderr}\n${err.message}`,
        timedOut, exitAt, exitStatus, exitSignal, timeoutFiredAt, closeAt: null,
        exitToCloseGapMs: null, timeoutDetail: null, errored: true,
      });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      const closeAt = Date.now();
      resolve({
        ok: !timedOut && status === 0,
        status: timedOut ? "timeout" : status,
        stdout, stderr,
        timedOut, exitAt, exitStatus, exitSignal, timeoutFiredAt, closeAt,
        exitToCloseGapMs: exitAt !== null ? closeAt - exitAt : null,
        timeoutDetail: timedOut ? describeTimeoutDetail({ exitAt, exitStatus, exitSignal, timeoutFiredAt }) : null,
        errored: false,
      });
    });
  });
}

// Card 237aa3a9: per-row bounds for `failureDetail.messages` — a STORAGE bound (this file is appended to
// on every file of every gate run, ~777 rows/run today), not a threshold statistic, so unlike a fixed-ms
// timeout constant it does not rot against the suite's own growth (per the peer's design-input (a): only
// take that shape when a value is compared against a fixed threshold to make a judgement — a storage cap
// makes no judgement, it just bounds bytes). Two independent caps — message COUNT (so many small failures
// don't crowd out the earliest ones) and total CHARS (so one very long message can't blow the budget alone)
// — either tripping sets `truncated: true`, explicit and never silent (DoD-3's own requirement: a silent
// truncation would re-create the exact defect this card fixes).
const FAILURE_DETAIL_MAX_MESSAGES = 20;
const FAILURE_DETAIL_MAX_CHARS = 4000;
// CR follow-up (manager review of cad5d5d6, mixed-case question): a much smaller secondary bound for the
// `stderrExcerpt` a mixed assertionFailed+testThrew failure carries alongside its FAIL messages (see
// `classifyFailureDetail` below) — a supplementary excerpt, not the primary diagnostic, so it does not
// need anywhere near the same budget as `messages` itself.
const FAILURE_DETAIL_STDERR_EXCERPT_MAX_MESSAGES = 5;
const FAILURE_DETAIL_STDERR_EXCERPT_MAX_CHARS = 800;

// Applies the two bounds above to an ordered list of candidate message lines, reporting whether either
// bound actually cut anything. Pure so DoD-3's truncation behavior is directly testable against synthetic
// input, independent of any real subprocess.
//
// CR follow-up (manager review of cad5d5d6): a FIRST line alone longer than FAILURE_DETAIL_MAX_CHARS used
// to trip the char bound on iteration one and return `messages: []` — `truncated: true` satisfied DoD-3's
// LETTER (the bound really was marked) but broke the card's own stated property ("a reader can name the
// failing assertion(s) from one read") — a reader got a bucket and nothing else, on exactly the failure
// mode (one huge stack trace) where the message matters most. Now: when the FIRST message alone would
// overflow the remaining budget, push a budget-sized PREFIX of it rather than leaving `messages` empty —
// a clipped stack head beats nothing. This only applies while `messages` is still empty; a line that
// overflows the budget after at least one full message has already been captured still just stops there
// (that first message is real, useful content — no reason to also clip a second, partial one onto it).
function boundMessageList(lines, maxMessages, maxChars) {
  let truncated = lines.length > maxMessages;
  const capped = lines.slice(0, maxMessages);
  const messages = [];
  let chars = 0;
  for (const line of capped) {
    const remaining = maxChars - chars;
    if (remaining <= 0) { truncated = true; break; }
    if (line.length > remaining) {
      truncated = true;
      if (messages.length === 0) messages.push(line.slice(0, remaining));
      break;
    }
    messages.push(line);
    chars += line.length;
  }
  return { messages, truncated };
}

function boundFailureMessages(failureType, lines) {
  const { messages, truncated } = boundMessageList(lines, FAILURE_DETAIL_MAX_MESSAGES, FAILURE_DETAIL_MAX_CHARS);
  return { failureType, messages, truncated };
}

// @decision 14e733fb — this epilogue's writeFullySync loop MUST keep writing until every byte is
// confirmed out (never assume one fs.writeSync call drains the buffer): a POSIX process.exit() can tear
// the process down mid-async-pipe-write and silently drop this file's own multi-line FAILURES: diagnostic.
const TEST_FORCE_WRITE_CHUNK_BYTES = process.env.LOOM_TEST_FORCE_WRITE_CHUNK_BYTES
  ? Math.max(1, Number(process.env.LOOM_TEST_FORCE_WRITE_CHUNK_BYTES))
  : undefined;
// @decision 14e733fb — bound the EAGAIN/zero-byte retry by ELAPSED TIME, never iteration count: an
// unbounded spin against a non-blocking fd whose reader never drains would hang the gate's own FAILURE
// path forever in a shared lane (commit 53175055's own prior "rare but unbounded wait" hazard here).
const WRITE_FULLY_SYNC_DEADLINE_MS = 5_000;

// Card e61deaab: a genuine deadline-triggered truncation used to drop its tail SILENTLY — the gate's own
// FAILURE-reporting path losing evidence with no trace it happened. Pure so the diagnostic's own shape is
// directly testable against synthetic inputs, independent of ever actually reproducing a real timeout
// (this project's own gate host doesn't hit this branch — see writeFullySync's own doc). Deliberately
// reports only what was OBSERVED (bytes written vs intended, elapsed vs deadline, retry count, forced
// chunk size if any) — never a claimed CAUSE; the standing verification posture forbids asserting a
// mechanism this function did not itself establish.
export function describeWriteFullySyncTruncation({ fd, writtenBytes, totalBytes, elapsedMs, deadlineMs, retries, forcedChunkBytes }) {
  return `[writeFullySync] TRUNCATED: wrote ${writtenBytes}/${totalBytes} bytes to fd ${fd} after ${elapsedMs}ms ` +
    `(deadline ${deadlineMs}ms), ${retries} EAGAIN/zero-byte retr${retries === 1 ? "y" : "ies"}` +
    `${forcedChunkBytes ? `, forced write chunk=${forcedChunkBytes}B` : ""}\n`;
}

function writeFullySync(fd, text) {
  const buf = Buffer.from(text, "utf-8");
  const startedAt = Date.now();
  const deadline = startedAt + WRITE_FULLY_SYNC_DEADLINE_MS;
  let offset = 0;
  let retries = 0;
  while (offset < buf.length) {
    // Give up and keep whatever's already written — partial output is the PRE-EXISTING failure mode this
    // function replaces (a lost tail), strictly better than a hang; a throw here would lose the WHOLE
    // block instead of just the unwritten remainder.
    if (Date.now() >= deadline) break;
    const remaining = buf.length - offset;
    const len = TEST_FORCE_WRITE_CHUNK_BYTES ? Math.min(remaining, TEST_FORCE_WRITE_CHUNK_BYTES) : remaining;
    try {
      const written = fs.writeSync(fd, buf, offset, len);
      if (written === 0) { retries++; continue; } // degenerate zero-byte write — retry, bounded by the SAME deadline above
      offset += written;
    } catch (err) {
      if (err.code === "EAGAIN") { retries++; continue; } // fd not ready yet — retry, bounded by the SAME deadline above
      throw err;
    }
  }
  if (offset < buf.length) {
    // Card e61deaab: the diagnostic itself MUST NOT go through console.warn/error — that's exactly the
    // async-pipe-write-lost-to-process.exit() failure mode card 14e733fb exists to close, and this
    // truncation is immediately followed by the SAME process.exit(1) at this function's only call site.
    // A single best-effort synchronous attempt (never the full retry loop) is deliberate: we are already
    // on the give-up path, so we must not risk spending a second full deadline just to report the first.
    try {
      const diag = describeWriteFullySyncTruncation({
        fd, writtenBytes: offset, totalBytes: buf.length, elapsedMs: Date.now() - startedAt,
        deadlineMs: WRITE_FULLY_SYNC_DEADLINE_MS, retries, forcedChunkBytes: TEST_FORCE_WRITE_CHUNK_BYTES,
      });
      fs.writeSync(2, Buffer.from(diag, "utf-8"));
    } catch {
      // best-effort only — a failed diagnostic write must never mask the truncation it was reporting
    }
  }
}

// @decision cad5d5d6 — four honest buckets, never a fifth: "assertionFailed" stays the PRIMARY signal
// even when a file ALSO throws uncaught after a failed check() — attach a bounded `stderrExcerpt`
// alongside it instead (present only when both FAIL lines and stderr exist), never reclassify or drop it.
//
//   "timeout"        — already fully named by `timeoutDetail` elsewhere on the row; this just labels it.
//   "assertionFailed" — this project's own `check(label, cond)` helper prints "FAIL  <label>" to stdout for
//                       every false assertion; pulling every such line names EVERY distinct failing
//                       assertion in one read of this row.
//   "testThrew"       — no FAIL line at all, but the process still exited nonzero and produced stderr: the
//                       file's own code threw/rejected (an uncaught exception, a rejected promise, a syntax
//                       error) rather than a false assertion. Node prints the thrown error's message + top
//                       stack frames to stderr, which is what actually named the peer's root cause.
//   "unclassified"    — nonzero exit, no FAIL line, no stderr at all: genuinely nothing to classify from.
//
// Card 3a9e5a18: this project's own `check(label, cond)` helper (see this file's header) does NOT throw on
// a failed assertion — it increments a counter and the test keeps running — so a failing run's stdout can
// (and routinely does) carry PASSING checks after the first failure. `FAIL_LINE_RE` is the single shared
// pattern for "this stdout line names a failing assertion"; `computeFailureTail` below reuses it rather
// than re-deriving its own, weaker "last line of stdout" notion of what to surface.
const FAIL_LINE_RE = /^FAIL\s\s/;

export function classifyFailureDetail({ status, stdout, stderr }) {
  if (status === "timeout") return { failureType: "timeout", messages: [], truncated: false };

  const failLines = (stdout ?? "").split("\n")
    .filter((l) => FAIL_LINE_RE.test(l))
    .map((l) => l.replace(FAIL_LINE_RE, "").trim());
  const stderrLines = (stderr ?? "").split("\n").map((l) => l.trim()).filter((l) => l.length > 0);

  if (failLines.length) {
    const result = boundFailureMessages("assertionFailed", failLines);
    if (stderrLines.length) {
      const excerpt = boundMessageList(stderrLines, FAILURE_DETAIL_STDERR_EXCERPT_MAX_MESSAGES, FAILURE_DETAIL_STDERR_EXCERPT_MAX_CHARS);
      result.stderrExcerpt = excerpt.messages;
      if (excerpt.truncated) result.truncated = true;
    }
    return result;
  }

  if (stderrLines.length) return boundFailureMessages("testThrew", stderrLines);

  return { failureType: "unclassified", messages: [], truncated: false };
}

// The single line of a failing run's OWN stdout/stderr worth surfacing inline on its `FAILURES:` bullet
// line. Extracted to its own pure function (card 5e3ebc80) so a test can drive it — and the epilogue
// renderer below that consumes its output — directly against a REAL `spawnWithTimeout` result, without
// re-deriving this formula a second time and risking the two copies drifting apart.
//
// Card 3a9e5a18: prefers a FAIL line over a blind last line of stdout — `check()` doesn't throw on
// failure, so a run failing an early assertion can still print later PASSING ones. Falls back to the
// previous blind-last-line behaviour only when stdout carries no FAIL line at all.
//
// @decision 49bb1e7f — within ONE file's stream, headline the FIRST FAIL line (root cause), never the
// last (cascade symptom); does NOT revisit done card 52bc5d52's cross-file "first is arbitrary" finding.
export function computeFailureTail(stdout, stderr) {
  const stdoutLines = stdout.split("\n").filter(Boolean);
  const failLines = stdoutLines.filter((l) => FAIL_LINE_RE.test(l));
  if (failLines.length) {
    const first = failLines[0];
    return failLines.length > 1 ? `${first} (+${failLines.length - 1} more)` : first;
  }
  return stdoutLines.slice(-1)[0] || stderr.split("\n").filter(Boolean).slice(-1)[0];
}

// Card 5e3ebc80: names WHAT KIND of nonzero termination a failing run had — a numeric exit code, an
// OS signal, or (rare) neither ever observed — so a reader of the `FAILURES:` epilogue doesn't have to
// re-derive it from `f.status`/`f.signal` by hand. Only actually printed on the zero-output branch below
// (see `buildFailureEntryLines`): the bullet line above it already shows a numeric exit code, so this
// would be pure noise there; it earns its place only where there's no captured output to show instead.
export function describeExitShape(f) {
  if (f.status === "timeout") return "timeout";
  if (typeof f.status === "number") return `exit code ${f.status}`;
  if (f.signal) return `signal ${f.signal}`;
  return "exit code null (no signal captured either)";
}

// Card 5e3ebc80: builds the `FAILURES:` epilogue lines for ONE failing run. Pure + exported so a test can
// drive it directly (including with a REAL spawnWithTimeout result reshaped into this row) without running
// the whole hermetic suite. Every non-empty-output branch is byte-identical to the code this replaced —
// the ONLY new behaviour is the explicit marker on the branch where both streams are empty/whitespace-only:
// before this card that branch emitted NOTHING, so "the child genuinely produced no output" and "we failed
// to capture the output it produced" were the same bytes on the page (see this card for the full incident).
export function buildFailureEntryLines(f) {
  const statusLabel = f.status === "timeout" && f.timeoutDetail ? `timeout (${f.timeoutDetail})` : f.status;
  const lines = [`  - ${f.name} (exit ${statusLabel}): ${f.tail ?? ""}`];
  if (f.status === "timeout") {
    lines.push(`      exit->close gap: ${f.exitToCloseGapMs != null ? `${f.exitToCloseGapMs}ms` : "n/a (child's own exit was never observed)"}`);
  }
  const hasStdout = !!f.stdout?.trim();
  const hasStderr = !!f.stderr?.trim();
  if (hasStdout) lines.push(f.stdout.trimEnd().split("\n").map((l) => `      ${l}`).join("\n"));
  if (hasStderr) lines.push(f.stderr.trimEnd().split("\n").map((l) => `      ${l}`).join("\n"));
  if (!hasStdout && !hasStderr) {
    lines.push(`      (no output captured on either stream — ${describeExitShape(f)})`);
  }
  return lines;
}

// @decision fc53ea74 — the lane-port allocator `runOne` uses for every spawned test file. Never revert to
// the old `4400 + lane` formula (card fa52f555): it collided across concurrent test-daemon.mjs invocations,
// and real test files genuinely `.listen()` on this port, so that collision was a real exposure, not theoretical.
//
// Exported (not inlined into `runOne`) so `test-daemon-port-allocation.mjs` exercises this EXACT function,
// the same way `test-daemon-discovery.mjs` already imports `discoverHermeticTests` directly rather than a
// duplicate.
export async function reserveLanePort() {
  return reserveHermeticPort();
}

// Runs one test file on a fixed pool "lane". Resolves to a result record; never rejects — a spawn
// error (including a failed port reservation, below) is captured as a failure.
async function runOne(name, lane) {
  const file = path.join(TEST_DIR, `${name}.mjs`);
  if (!fs.existsSync(file)) return { name, ok: true, skipped: true };

  const home = fs.mkdtempSync(path.join(os.tmpdir(), `loom-td-${name}-`));
  tmpRoots.push(home);
  // Card fc53ea74: reserveLanePort() is a real async OS call (net.createServer().listen(0)) and
  // CAN reject (e.g. resource exhaustion) — catch it here so a reservation failure degrades to an ordinary
  // failed-result record, matching this function's own documented never-rejects contract, instead of
  // throwing out of runOne and crashing the whole suite run.
  const reserveStartTs = Date.now();
  let port;
  try {
    port = await reserveLanePort();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const endTs = Date.now();
    return {
      name, ok: false, status: null, stdout: "", stderr: `reserveLanePort() failed: ${message}`, signal: null,
      lane, startTs: reserveStartTs, endTs, durationMs: endTs - reserveStartTs,
      failureDetail: { failureType: "port-reservation-failed", messages: [], truncated: false },
    };
  }

  // Card 17069e7e: Date.now() (not performance.now()) to match the existing NDJSON schema's
  // startTs/endTs, which the standalone investigation script (test/census/lib.mjs's `runOneTimed`)
  // already stamps this same way.
  const startTs = Date.now();
  const timeoutMs = await resolveEffectiveTimeoutMs(name);
  // Card dd6e713d: the codex-real-spawn family (CODEX_REAL_SPAWN_SET, the single source of truth in
  // test/_codex-real-spawn-lock.mjs) is the ONE engine-spawning set this harness already schedules
  // ALWAYS-ON (see CODEX_REAL_SPAWN_PHASE_POOL_SIZE above) — a pre-existing, intentional behavior this
  // card preserves rather than changes (see docs/decisions/dd6e713d-real-engine-spawn-opt-in.md). Every
  // other real-engine-spawning file (test/_real-engine-spawn-basenames.mjs's
  // REAL_ENGINE_SPAWN_BASENAMES minus this set) is either underscore-excluded or NOT_HERMETIC, so it is
  // never selected/spawned by this function at all — this env var is therefore supplied ONLY for a
  // codex-family member, never for anything else, and nothing about WHICH files get selected changes.
  const { CODEX_REAL_SPAWN_SET } = await import("../test/_codex-real-spawn-lock.mjs");
  const r = await spawnWithTimeout(process.execPath, [file], {
    timeoutMs,
    // Card d1e10795: LOOM_REAL_HOME carries the harness's own (real) LOOM_HOME through to the spawned
    // child ADDITIVELY — LOOM_HOME itself stays overridden to `home` (the per-test throwaway temp dir,
    // load-bearing hermetic isolation, unchanged). A test file that writes its OWN diagnostic telemetry
    // (mirroring this script's own appendGateTimingRow/GATE_TIMING_NDJSON pattern) needs the REAL home,
    // not the isolated one, to produce anything durable — see memory
    // `instrument-inside-test-reads-isolated-loom-home` for the bug this closes.
    // Card 2365cc22: LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1 — central backstop. Any test file that spawns a
    // REAL dist/index.js daemon with `...process.env` in its own env object (every one of them does)
    // inherits this, so the real Setup Assistant first-run auto-launch (setup/first-run.ts) can never
    // fire a real claude spawn under the gate even for a future test that forgets its own explicit
    // per-file flag. Each of those files ALSO sets it explicitly (defense-in-depth for `node test/X.mjs`
    // run directly, outside this harness, which never sees this env block at all) — see
    // first-run-suppress-guard.mjs, which enforces the explicit per-file side of this.

    // Card d5432aff: PSModuleAnalysisCachePath, win32-only, only when not already ambient-set — closes
    // the ~14% of test files that never import test/_guard.mjs (which sets the same var as a fallback
    // for a direct `node test/x.mjs` run, see that file's own doc). Scoped to a subdir of THIS child's
    // own per-test `home` tmpdir — already pushed onto `tmpRoots` and removed at the end of the run below,
    // so this needs no separate cleanup of its own.
    env: {
      ...process.env, LOOM_HOME: home, LOOM_REAL_HOME: LOOM_HOME, LOOM_PORT: String(port), LOOM_TEST: "1", LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1",
      // Card 5eace211 (Code Review, CRITICAL): mirrors the LOOM_HOME override immediately above —
      // `...process.env` just inherited this runner process's own AMBIENT `LOOM_PROJECT_WORK_ROOT` (a
      // human may set this, per Decision 2 in docs/decisions/5eace211-project-work-dir-sibling-root.md,
      // to point at the REAL shared root every project's caches live under). Without this override, every
      // spawned test child inherits that real value, and any test that mutates `PROJECTS_WORK_ROOT`
      // (paths.ts) — cleanup, `ensureProjectWorkDir` — mutates the human's real root instead of its own.
      // An empty string is falsy to `paths.ts`'s `process.env.LOOM_PROJECT_WORK_ROOT || <derived default>`,
      // so this forces every child to derive its own root as a sibling of `home` (the per-test temp dir)
      // — never a per-child value of our own to compute, unlike `LOOM_HOME`/`LOOM_REAL_HOME` above.
      LOOM_PROJECT_WORK_ROOT: "",
      ...(process.platform === "win32" && !process.env.PSModuleAnalysisCachePath
        ? { PSModuleAnalysisCachePath: path.join(home, "ps-module-analysis-cache", "ModuleAnalysisCache") }
        : {}),
      // Card dd6e713d: see this function's own comment above `CODEX_REAL_SPAWN_SET` — supplies the
      // real-engine-spawn opt-in ONLY to the codex-real-spawn family, so its pre-existing always-on
      // schedule keeps working unchanged under the new structural refusal in test/_real-engine-opt-in.mjs.
      ...(CODEX_REAL_SPAWN_SET.has(name) ? { LOOM_ALLOW_REAL_ENGINE: "1" } : {}),
    },
  });
  const endTs = Date.now();

  if (r.errored) {
    // Byte-identical shape to before this card: a spawn error never carried a `tail` or the
    // exit/close instrumentation fields (they're meaningless when the child never even started).
    // Card 237aa3a9: `failureDetail` IS added here, unlike those — the spawn-error message (captured onto
    // `r.stderr` by `spawnWithTimeout`'s own error handler) is the single most useful diagnostic available
    // for exactly this case, not a meaningless one.
    // Card 5e3ebc80: `signal` IS also added here (unlike the fields the first sentence above names) —
    // shape-consistency with the non-errored return below, even though it's always null in this branch
    // (the child never started, so the 'exit' event that would populate it never fired either).
    return {
      name, ok: false, status: r.status, stdout: r.stdout, stderr: r.stderr, signal: r.exitSignal ?? null,
      lane, startTs, endTs, durationMs: endTs - startTs,
      failureDetail: classifyFailureDetail({ status: r.status, stdout: r.stdout, stderr: r.stderr }),
    };
  }
  return {
    name,
    ok: r.ok,
    status: r.status,
    stdout: r.stdout, stderr: r.stderr,
    // Card 5e3ebc80: carried through so the FAILURES: epilogue's zero-output marker can name a signal kill
    // (vs. a numeric exit code) — see `describeExitShape`. `r.exitSignal` is captured off the child's own
    // 'exit' event (spawnWithTimeout), which fires even when a signal, not a numeric code, is why it died.
    signal: r.exitSignal ?? null,
    tail: r.ok ? undefined : computeFailureTail(r.stdout, r.stderr),
    // Card 237aa3a9: `undefined` (never computed) on a pass — JSON.stringify drops the key entirely, so a
    // passing row carries no `failureDetail` key at all (see the module-header doc above for why that
    // matters — key PRESENCE, not a valued-but-false field, is the failure signal).
    failureDetail: r.ok ? undefined : classifyFailureDetail({ status: r.status, stdout: r.stdout, stderr: r.stderr }),
    lane, startTs, endTs, durationMs: endTs - startTs,
    // Card e26f3199 DoD-2: exitAt/closeAt/exitToCloseGapMs are recorded for EVERY completed (non-errored)
    // run — real numbers on a normal pass too, not just a timeout. That's deliberate, not incidental: a
    // pass's own exit->close gap is a free population baseline for how often a grandchild holds the pipe
    // open AT ALL, across the whole suite, on every gate run — data neither the card nor a one-off
    // investigation could otherwise get. `timeoutDetail` alone is genuinely timeout-only (null otherwise —
    // see the FAILURES: printer below, which only reads it when status is "timeout").
    exitAt: r.exitAt, closeAt: r.closeAt, exitToCloseGapMs: r.exitToCloseGapMs, timeoutDetail: r.timeoutDetail,
  };
}

// A fixed number of lanes each pull the next unclaimed test off a shared cursor — bounded concurrency,
// a freshly OS-reserved port per file (see runOne), and every file still runs to completion regardless
// of earlier failures.
function makeCursor(length) {
  let next = 0;
  return () => (next < length ? next++ : null);
}

// `gateTimingCtx` ({runIndex, runUid}) is the SAME join key the write-ahead "run-start" row and the
// eventual "run-summary" row share (see the isMain block below) — passed in rather than read from a
// module-level var so a future test can drive this function with a synthetic ctx.
async function runLane(lane, names, nextIndex, results, completionTimestamps, gateTimingCtx) {
  for (let idx = nextIndex(); idx !== null; idx = nextIndex()) {
    const name = names[idx];
    const result = await runOne(name, lane);
    results[idx] = result;
    // Card e6e55f7a: this PASS/FAIL line marks a completion event; `completionTimestamps` records it so
    // the descriptive max-gap line (UNDETERMINED as a stall verdict — see card b6ab2521 and
    // `formatMaxGapLine`) has data to describe. Recorded regardless of pass/fail.
    completionTimestamps.push(performance.now());
    // Card e26f3199: the same "exit timeout (<detail>)" wording the FAILURES: block below uses, so a
    // timeout's real exit status is visible in the live streaming output too, not only the end-of-run
    // summary.
    const statusLabel = result.status === "timeout" && result.timeoutDetail ? `timeout (${result.timeoutDetail})` : result.status;
    console.log(`${result.ok ? "PASS" : "FAIL"}  ${result.name}${result.ok ? "" : `  (exit ${statusLabel})`}`);
    // Card 05056168: flush THIS file's row the moment it completes, rather than batching every row into a
    // loop that only ran after the whole suite finished (the original defect — a SIGKILLed run never
    // reached that loop, so nothing was written even for files that had already completed). Same row shape
    // as before this card. `appendGateTimingRow` itself never throws (see its own doc) — relied on here
    // exactly as the old post-run loop relied on it, with no per-call wrapping.
    appendGateTimingRow(GATE_TIMING_NDJSON, {
      kind: "file",
      runIndex: gateTimingCtx.runIndex,
      runUid: gateTimingCtx.runUid,
      name: result.name,
      startTs: result.startTs ?? null,
      startTsIso: result.startTs != null ? new Date(result.startTs).toISOString() : null,
      endTs: result.endTs ?? null,
      endTsIso: result.endTs != null ? new Date(result.endTs).toISOString() : null,
      durationMs: result.durationMs ?? null,
      ok: result.ok,
      status: result.status ?? null,
      skipped: !!result.skipped,
      lane: result.lane ?? null,
      // Card e26f3199 DoD-1/2: exitAt/closeAt/exitToCloseGapMs are recorded for EVERY completed run — real
      // numbers on a normal PASS too, not just a timeout (that's deliberate: it's a free population
      // baseline for how often a grandchild holds the pipe open at all, across the whole suite, every gate
      // run — data this card couldn't otherwise get). `null` (JSON-present, never omitted) only on the
      // errored path, where the child never even started and there's nothing to measure. `timeoutDetail`
      // alone is genuinely timeout-only (null otherwise), and it's what keeps the discriminator readable
      // even past the merge gate's own bounded ~4KB output tail.
      exitAt: result.exitAt ?? null,
      closeAt: result.closeAt ?? null,
      exitToCloseGapMs: result.exitToCloseGapMs ?? null,
      timeoutDetail: result.timeoutDetail ?? null,
      // Card 237aa3a9: `result.failureDetail` is `undefined` on every passing/skipped row (both `runOne`
      // return paths only compute it when `!ok`) — passed straight through, NEVER defaulted to `null`,
      // so `JSON.stringify` drops the key entirely on a pass and it is only ever PRESENT on a failing row.
      // See the module-header doc above for why that key-presence contract matters.
      failureDetail: result.failureDetail,
    });
  }
}

// Guard the actual run behind a main-module check: an out-of-band harness (test/census/*) needs to
// import this file's NOT_HERMETIC export without ALSO triggering a full 585-test run as a side effect
// of that import — importing a bare top-level script otherwise runs unconditionally. `node
// scripts/test-daemon.mjs` (the real gate entry point) is unaffected by this — argv[1] resolves to this
// same file there, so the guard is true and behavior is unchanged.
//
// This guard is the single highest-blast-radius line in the repo: if it is EVER false on the real gate
// invocation, the merge gate runs ZERO tests and exits 0 — a silent green indistinguishable from a real
// pass, verified only by directly running the real invocation and watching test output appear (neither a
// correct guard nor a totally broken one is otherwise distinguishable — both look like a green gate).
// Two defences: (1) compare RESOLVED REAL paths (`fs.realpathSync.native`), never raw URL strings —
// normalises drive-letter case/8.3 short-name components/symlinks-and-junctions, all concrete ways a
// raw string compare can silently diverge on Windows; (2) a same-basename-but-different-resolved-path
// mismatch fails loudly and
// non-zero, never silently falls through (a genuinely different importer, e.g. the census harness, stays
// silent on purpose).
// @decision b122c7d4 — a THROWN `realpathSync.native` resolution on either side is its own loud failure
// state, never folded into "not main": letting both sides go null would also suppress defence (2)'s
// mismatch branch, a silent skip with no output at all.
function resolveReal(p) {
  try { return { path: fs.realpathSync.native(p), threw: false }; } catch { return { path: null, threw: true }; }
}
const selfResolved = resolveReal(fileURLToPath(import.meta.url));
const argvResolved = process.argv[1] ? resolveReal(process.argv[1]) : { path: null, threw: false };
const selfPath = selfResolved.path;
const argvPath = argvResolved.path;
const isMain = selfPath !== null && argvPath !== null && selfPath === argvPath;
const resolutionThrew = selfResolved.threw || argvResolved.threw;

if (isMain) {
  // Card 05724a32: validate argv FIRST, before any discovery work, and FAIL CLOSED — an unrecognized flag
  // is a hard error, never a warn-then-proceed, because a warning that scrolls past on a run which then
  // takes ~20 minutes is the bug with extra text, not a fix.
  const cliMode = classifyCliArgs(process.argv.slice(2));

  if (cliMode.mode === "help") {
    console.log([
      "Usage: node scripts/test-daemon.mjs [--count | --list | --help]",
      "                                    [--only=name,name | --only-file=path] [--exclude=name,name]",
      "                                    [--concurrency=N]",
      "                                    [--codex-real-spawn | --no-codex-real-spawn]",
      "",
      "  (no flags)             run the full hermetic daemon suite — this is what the merge gate,",
      "                         package.json's test:daemon, and CI/release all invoke; unaffected by",
      "                         any flag below unless you actually pass one",
      "  --count                print discovery counts only (no tests run)",
      "  --list                 alias for --count",
      "  --only=a,b             run ONLY these discovered hermetic test(s), by bare name",
      "  --only-file=path       same as --only=, but the comma-separated name list is replaced with a",
      "                         newline-separated FILE — use this instead of --only= when the selection",
      "                         is large enough to risk the OS command-line length limit (mutually",
      "                         exclusive with --only=)",
      "  --exclude=a,b          run every discovered hermetic test EXCEPT these, by bare name",
      "  --concurrency=N        override the pool size for just this invocation (still clamped to",
      "                         the MAX_CONCURRENCY ceiling); LOOM_GATE_TEST_CONCURRENCY still applies",
      "                         when this is omitted",
      "  --codex-real-spawn     run ONLY the codex real-spawn family (CODEX_REAL_SPAWN_BASENAMES —",
      "                         see test/_codex-real-spawn-lock.mjs, the single source of truth for",
      "                         its membership); equivalent to --only=<that list>, but always derived",
      "                         from the array itself, never a hardcoded copy",
      "  --no-codex-real-spawn  run every discovered hermetic test EXCEPT the codex real-spawn family;",
      "                         equivalent to --exclude=<that list>, same array-derived guarantee",
      "                         (mutually exclusive with each other and with --only=/--exclude=)",
      "  --help, -h             print this usage and exit",
    ].join("\n"));
    process.exit(0);
  }
  if (cliMode.mode === "error") {
    console.error(`❌ test-daemon.mjs: unrecognized argument(s): ${cliMode.unrecognized.join(", ")}`);
    console.error(`   Supported flags: ${[...KNOWN_CLI_FLAGS].sort().join(", ")}`);
    console.error("   Refusing to fall through to a full suite run on an unrecognized argument — run with --help for usage.");
    process.exit(1);
  }

  // Card fa52f555 Part 1: a `--count`/`--list` invocation does discovery ONLY — no test spawns — so a
  // manager can read the authoritative number without paying for a full run. Read here, before any of the
  // loud discovery-integrity refusals below, so those refusals also cover this mode (a count computed over
  // a broken discovery state would itself be a lie).
  const countOnly = cliMode.mode === "count";

  if (DISCOVERY_VIOLATIONS.length) {
    // Card b122c7d4's positive-control scenario: a file under test/ that is neither underscore-prefixed
    // nor test-shaped. Refuse loudly and name it, rather than silently spawning it (a false pass) or
    // silently dropping it (a false negative) — either would be indistinguishable from a clean run.
    console.error(`❌ test-daemon.mjs: ${DISCOVERY_VIOLATIONS.length} file(s) under test/ are neither underscore-prefixed helpers nor test-shaped (no check(/assert/throw new Error/process.exit(1) marker) — refusing to silently run or silently drop them:`);
    for (const v of DISCOVERY_VIOLATIONS) console.error(`   - ${v}`);
    console.error("   Rename it with a leading underscore if it's a helper, or give it a real assertion if it's a test.");
    process.exit(1);
  }
  if (HERMETIC.length === 0) {
    // A second, independent silent-green trap: even with isMain correctly true, an empty discovered set
    // (a TEST_DIR/glob bug) would otherwise fall through to "0/0 passed" — indistinguishable from a real
    // green. "Ran nothing" and "everything passed" must never share an exit code.
    console.error("❌ test-daemon.mjs: discovered ZERO hermetic test files — refusing to report a green suite that ran nothing.");
    process.exit(1);
  }

  // Card fa52f555 Part 2: a test-shaped file inside fixtures/ or census/ is structurally invisible to the
  // checks above (they both derive from `walkMjsFiles`, which never descends into an EXCLUDED_DIR_NAMES
  // subtree) — so it runs never and silently. Refuse loudly, naming every undeclared one, before a single
  // test spawns; a legitimately manual/out-of-band file must carry a reasoned marker (see
  // `findExcludedDirTestShapedFiles`'s own doc comment) to be exempted.
  const excludedDirCheck = findExcludedDirTestShapedFiles(TEST_DIR);
  if (excludedDirCheck.violations.length) {
    console.error(`❌ test-daemon.mjs: ${excludedDirCheck.violations.length} test-shaped file(s) under an EXCLUDED_DIR_NAMES subtree (fixtures/, census/) would NEVER run — the discovery walk never descends there, so these are silently dead, not covered by this gate:`);
    for (const v of excludedDirCheck.violations) console.error(`   - ${v}`);
    console.error("   Rename it with a leading underscore if it's a helper, add `// loom:not-a-test: <reason>` if it only trips the heuristic (a lib/stub/fixture, not a real test), or `// loom:gate-exempt: <reason>` if it's a real test deliberately run manually / out of band. A marker with no reason does not count.");
    process.exit(1);
  }
  // Card 12bdea9e's reasoning applied one layer in: an exemption with no standing echo decays silently.
  // Print the declared set on EVERY run (pass or fail, `--count` or not) so it stays auditable rather than
  // implicitly trusted forever.
  if (excludedDirCheck.declared.gateExempt.length || excludedDirCheck.declared.notATest.length) {
    console.log(`ℹ excluded-dir test-shaped files, declared (gate-exempt: ${excludedDirCheck.declared.gateExempt.length}, not-a-test: ${excludedDirCheck.declared.notATest.length}):`);
    for (const rel of excludedDirCheck.declared.gateExempt) console.log(`   - [gate-exempt] ${rel}`);
    for (const rel of excludedDirCheck.declared.notATest) console.log(`   - [not-a-test] ${rel}`);
  }

  if (countOnly) {
    const rawAll = walkAllMjsFiles(TEST_DIR).length;
    const walked = walkMjsFiles(TEST_DIR);
    const excludedDirFilesCount = rawAll - walked.length;
    const underscoreExcludedCount = walked.filter(isUnderscoreExcluded).length;
    console.log(`\nDiscovery breakdown for ${TEST_DIR}:`);
    console.log(`  all .mjs under test/ (raw walk, no exclusions): ${rawAll}`);
    console.log(`  excluded — under fixtures/ or census/ (never walked): ${excludedDirFilesCount}`);
    console.log(`  excluded — underscore-prefixed path segment: ${underscoreExcludedCount}`);
    console.log(`  excluded — NOT_HERMETIC (needs a live daemon/claude, run manually): ${NOT_HERMETIC_NAMES.length}`);
    console.log(`  discovery violations (neither helper nor test-shaped): ${DISCOVERY_VIOLATIONS.length}`);
    console.log(`  → hermetic test files this gate will run: ${HERMETIC.length}`);
    // Card fa52f555: `--count` exists to REPLACE a hand-rolled tracked-file count, so it must not print a
    // confident number while a known git-vs-walk drift condition sits undetected — but this mode is for a
    // fast read, so a drift here is a WARNING, not the fatal refusal the real run enforces below.
    try {
      const gitAudit = auditDiscoveryAgainstGit(TEST_DIR);
      if (gitAudit.inGitNotWalked.length || gitAudit.walkedNotInGit.length) {
        console.warn(`⚠ git-vs-walk drift detected — this count may not reflect what the real gate run would see: ${gitAudit.inGitNotWalked.length} git-tracked file(s) unseen by the walk, ${gitAudit.walkedNotInGit.length} walked file(s) untracked by git.`);
      }
    } catch (err) {
      console.warn(`⚠ could not run the git-vs-walk audit (non-fatal in --count mode): ${err.message}`);
    }
    process.exit(0);
  }

  // Card e7bcb0df DoD 6: the cross-check must actually run in the real gate path, not just exist as an
  // importable function — so it runs here, unconditionally, before a single test spawns.
  let gitAudit;
  try {
    gitAudit = auditDiscoveryAgainstGit(TEST_DIR);
  } catch (err) {
    console.error(`❌ test-daemon.mjs: could not verify the discovery walk against git — refusing to trust an unverified allowlist: ${err.message}`);
    process.exit(1);
  }
  if (gitAudit.inGitNotWalked.length) {
    console.error(`❌ test-daemon.mjs: ${gitAudit.inGitNotWalked.length} git-tracked .mjs file(s) under test/ were never seen by the discovery walk — naming them:`);
    for (const rel of gitAudit.inGitNotWalked) console.error(`   - ${rel}`);
    console.error("   The walk under-discovers relative to git — refusing to report a green gate that may have silently skipped real tests.");
    process.exit(1);
  }
  if (gitAudit.walkedNotInGit.length) {
    console.warn(`⚠ test-daemon.mjs: ${gitAudit.walkedNotInGit.length} .mjs file(s) seen by the discovery walk are untracked by git (fine for a local run; invisible to the merge gate's own tracked-files-only check): ${gitAudit.walkedNotInGit.join(", ")}`);
  }

  // @decision 3791b14e — this import must stay a LAZY, call-site `await import()` inside `isMain`, never
  // module-top: a top-level static import broke git/worktrees.ts's two dynamic-import-based loaders
  // (gate `39331d61`) by throwing before a fixture repo lacking this file could even be caught.
  const { CODEX_REAL_SPAWN_BASENAMES, CODEX_REAL_SPAWN_SET } = await import("../test/_codex-real-spawn-lock.mjs");

  // Card 6185fbfc: resolve --only=/--exclude= against the discovered set, fail loudly on an unknown name
  // or an empty resulting selection (never silently run nothing). `SELECTED` is the SAME array reference
  // as `HERMETIC` when neither flag is given, so the zero-argv default path — package.json's test:daemon,
  // ci.yml, release.yml, the merge gate itself — prints no extra line and behaves byte-identically to
  // before this card. Card ce02e7e5: `resolveSelectionForCliMode` ALSO resolves the
  // `--codex-real-spawn`/`--no-codex-real-spawn` presets here, from `CODEX_REAL_SPAWN_BASENAMES` above —
  // every other cliMode shape (plain --only=/--exclude=, or neither) is byte-identical to the old direct
  // `resolveSelection` call it replaces.
  // Card cee17efe: resolve --only-file= into an ordinary `only` list BEFORE calling
  // resolveSelectionForCliMode — the fs read happens exactly once, here, so the pure resolver below never
  // touches disk itself (classifyCliArgs's own mutual-exclusion check above already guarantees cliMode.only
  // is null whenever onlyFilePath is set, so this assignment can never silently clobber a real --only=).
  let effectiveCliMode = cliMode;
  if (cliMode.onlyFilePath) {
    let onlyFileContent;
    try {
      onlyFileContent = fs.readFileSync(cliMode.onlyFilePath, "utf8");
    } catch (err) {
      console.error(`❌ test-daemon.mjs: could not read --only-file= path "${cliMode.onlyFilePath}": ${err.message}`);
      process.exit(1);
    }
    effectiveCliMode = { ...cliMode, only: parseOnlyFileNames(onlyFileContent) };
  }
  const selectionResult = resolveSelectionForCliMode(HERMETIC, effectiveCliMode, CODEX_REAL_SPAWN_BASENAMES);
  if (selectionResult.error) {
    console.error(`❌ test-daemon.mjs: ${selectionResult.error}`);
    process.exit(1);
  }
  const SELECTED = selectionResult.selected;
  if (SELECTED !== HERMETIC) {
    console.log(`ℹ selection active: running ${SELECTED.length}/${HERMETIC.length} discovered hermetic test files (--only/--exclude${cliMode.codexRealSpawnPreset ? "/--codex-real-spawn preset" : ""} applied)`);
  }
  // Card 3791b14e: split off the real-codex-spawn family FIRST, unconditionally — before the
  // ISOLATED_REAL_SPAWN_PHASE_ENABLED-gated split below even sees the selection. `nonCodexSelected`
  // (not `SELECTED`) feeds that split so a codex real-spawn file can never ALSO land in `concurrentNames`
  // and run a second time. Preserves relative order (`.filter`), same discipline as the split below.
  const codexRealSpawnNames = SELECTED.filter((name) => CODEX_REAL_SPAWN_SET.has(name));
  const nonCodexSelected = SELECTED.filter((name) => !CODEX_REAL_SPAWN_SET.has(name));
  if (codexRealSpawnNames.length) {
    console.log(`ℹ codex real-spawn phase: running ${codexRealSpawnNames.length} real-codex-spawn file(s) first and sequentially (pool size ${CODEX_REAL_SPAWN_PHASE_POOL_SIZE}, always-on, independent of ISOLATED_REAL_SPAWN_PHASE_ENABLED below): ${codexRealSpawnNames.join(", ")}`);
  }
  // Card 0f0816e2: split the REMAINDER (nonCodexSelected), preserving each subset's own relative order,
  // into the isolated sequential phase (ISOLATED_REAL_SPAWN_SET) and everything else (the ordinary
  // concurrent pool below, unchanged). A `--only=` selection that excludes every isolated basename
  // legitimately yields an empty `isolatedNames` — phase 1 below is skipped entirely in that case, not an
  // error. Gated on ISOLATED_REAL_SPAWN_PHASE_ENABLED (default OFF — see that constant's own doc for the
  // measured cost): disabled, `isolatedNames` is always empty and `concurrentNames === nonCodexSelected`,
  // so dispatch below is byte-identical to the original flat-pool-only behavior MINUS whatever the codex
  // real-spawn split above already carved out.
  const isolatedNames = ISOLATED_REAL_SPAWN_PHASE_ENABLED ? nonCodexSelected.filter((name) => ISOLATED_REAL_SPAWN_SET.has(name)) : [];
  const concurrentNames = ISOLATED_REAL_SPAWN_PHASE_ENABLED ? nonCodexSelected.filter((name) => !ISOLATED_REAL_SPAWN_SET.has(name)) : nonCodexSelected;
  if (isolatedNames.length) {
    console.log(`ℹ isolated phase: running ${isolatedNames.length} real-spawn/daemon-boot-heavy file(s) first and sequentially (pool size ${ISOLATED_PHASE_POOL_SIZE}): ${isolatedNames.join(", ")}`);
  }
  // Card 6185fbfc: --concurrency=N overrides the pool size for just this invocation (still clamped to
  // MAX_CONCURRENCY), leaving LOOM_GATE_TEST_CONCURRENCY-derived POOL_SIZE untouched when omitted — so
  // the zero-argv default path's concurrency is exactly what it was before this card.
  const EFFECTIVE_POOL_SIZE = cliMode.concurrency != null
    ? Math.max(1, Math.min(cliMode.concurrency, MAX_CONCURRENCY))
    : POOL_SIZE;

  // Card f273ebb9: reap orphaned `loom-*` temp dirs left behind by a PRIOR run's force-killed process tree
  // (see gate-runner.ts's killGateProcessTree — a taskkill /T /F on timeout or cancel bypasses this
  // runner's own tmpRoots cleanup below, and every mid-flight test file's cleanup too, regardless of how
  // well that file's own cleanup is written). Runs automatically here, once, before any test spawns — so
  // nobody is ever asked to run this by hand (a human was asked to approve this pattern twice already, on
  // 2026-08-06 and 2026-08-24). Age-gated + `loom-*`-scoped + bounded — see temp-reaper.mjs's own header
  // for why each of those is load-bearing. Best-effort: a reaper problem must never fail the suite it runs
  // ahead of, so only log the summary, never throw.
  try {
    const reapSummary = reapStaleLoomTempDirs(os.tmpdir());
    if (reapSummary.reaped > 0 || reapSummary.errors.length > 0) {
      console.log(`ℹ temp-reaper: reaped ${reapSummary.reaped}/${reapSummary.candidates} stale loom-* temp dir(s) (skipped ${reapSummary.skippedTooYoung} too-young, ${reapSummary.skippedOverCap} over this run's cap)${reapSummary.errors.length ? `; ${reapSummary.errors.length} error(s): ${reapSummary.errors.join("; ")}` : ""}`);
    }
  } catch (err) {
    console.warn(`⚠ temp-reaper failed (non-fatal): ${err.message}`);
  }
  sweepOrphanedDiskProbeFiles();

  // Card e6e55f7a: sample only around the actual test run, never during --count/--help/error paths above.
  // `runInstrumentedSuite` seeds the gap series with the run's own start (so a long stall BEFORE the
  // first completion is captured too, not just gaps between completions) and, on a genuine harness crash,
  // prints the two lines itself (labelled partial) before rethrowing — see that function's own comment.
  const RSS_SAMPLE_INTERVAL_MS = 5000;
  // Card 0f0816e2 (extended by 3791b14e): one local array per phase — `results` (below) is assigned once
  // ALL THREE phases have completed, by concatenating these in codex-then-isolated-then-concurrent order.
  // Downstream code only ever filters/counts `results` or checks name membership via a Set, so this
  // concatenation order has no effect on any existing assertion.
  const codexRealSpawnResults = new Array(codexRealSpawnNames.length);
  const isolatedResults = new Array(isolatedNames.length);
  const concurrentResults = new Array(concurrentNames.length);
  let results = [];
  // Card 17069e7e: wall-clock bounds for the gate-timing run-summary row + human summary below — captured
  // around the WHOLE instrumented run (lane execution + tmp cleanup + the executed-set assertion), not just
  // the lane dispatch, so it reads as "how long this gate run's test phase actually took" end to end.
  const gateTimingRunStartTs = new Date().toISOString();
  const gateTimingRunStartEpoch = Date.now();
  const gateTimingHostBefore = cheapHostSnapshot();
  // Card 90678ee9 DoD-5: computed once (SELECTED is fixed for the whole run) and stamped on both the
  // write-ahead row and the run-summary row, same pattern as testCount below.
  const gateTimingTestSourceBytes = computeTestSourceBytes(TEST_DIR, SELECTED);
  // Card 6185fbfc reviewer note: a bare Date.now() run key collides across two gates admitted in the same
  // millisecond (maxConcurrentGates >= 2) — the exact defect card f5421d27 found in
  // test/deploy-staleness.mjs's fixture names. `runIndex` stays numeric (Date.now()) for schema
  // compatibility with the existing investigation NDJSON; `runUid` adds process.pid so two concurrent gate
  // runs on this host can never share a join key, even if they start in the same ms. Card 05056168 moved
  // this computation HERE, before any test spawns, so the write-ahead row below and every incremental
  // per-file row (see runLane) share the same join key the eventual run-summary row will also carry.
  const gateTimingRunIndex = gateTimingRunStartEpoch;
  const gateTimingRunUid = `${gateTimingRunStartEpoch}-${process.pid}`;
  // Card 05056168: the WRITE-AHEAD record — appended BEFORE the first test spawn, so it is the one row a
  // SIGKILL of this whole process cannot defeat. `selected` is the full run set; a reader pairs this row
  // with the run-summary row sharing `runUid` (its absence means the run never terminated normally) and can
  // name the file(s) in flight at kill time via `neverCompletedFiles(selected, <names with a "file" row>)`.
  try {
    appendGateTimingRow(GATE_TIMING_NDJSON, {
      kind: "run-start",
      runIndex: gateTimingRunIndex,
      runUid: gateTimingRunUid,
      // Card 937bdb18: same source + same omit-when-unset discipline as the run-summary row's own opId
      // (see gateTimingOpId's own doc) — this is the row a SIGKILL/timeout cannot defeat, so it's the one
      // that must carry the id for a killed run to stay attributable at all; run-summary never gets
      // written for that run.
      opId: gateTimingOpId(),
      runStartTs: gateTimingRunStartTs,
      poolSize: EFFECTIVE_POOL_SIZE,
      testCount: SELECTED.length,
      // Card 0f0816e2 DoD-3: additive fields — an OLDER reader simply lacks these keys (same additivity
      // convention as every other field on this row). Per the convention `1ec2e353` established for this
      // row family (see gate-timing-band.ts's own `testCount` doc), an on-disk key already present here is
      // NEVER renamed to disclose a new unit/semantic — `poolSize` above keeps its on-disk name and keeps
      // meaning "the pool size for whatever ran in the ordinary concurrent pool", now phase 2 rather than
      // the whole run; that narrowing is disclosed in this comment, not in the key name. These two keys are
      // new, so they're named plainly from the start: how many files ran in the isolated sequential phase,
      // and at what pool size — together with `poolSize`/`testCount` above, a later reader can tell an
      // isolated-phase run (isolatedPhaseFileCount > 0) from a flat pre-card run (key absent).
      isolatedPhaseFileCount: isolatedNames.length,
      isolatedPhasePoolSize: ISOLATED_REAL_SPAWN_PHASE_ENABLED ? ISOLATED_PHASE_POOL_SIZE : 0,
      // Card 3791b14e: same additive-field convention as the isolatedPhase* pair above, for the SEPARATE,
      // always-on codex real-spawn phase — UNCONDITIONAL (no flag), so codexRealSpawnPhasePoolSize is
      // CODEX_REAL_SPAWN_PHASE_POOL_SIZE whenever any such file was selected, never gated to 0 the way
      // isolatedPhasePoolSize is when its own flag is off.
      codexRealSpawnPhaseFileCount: codexRealSpawnNames.length,
      codexRealSpawnPhasePoolSize: codexRealSpawnNames.length ? CODEX_REAL_SPAWN_PHASE_POOL_SIZE : 0,
      testSourceBytes: gateTimingTestSourceBytes,
      selected: SELECTED.slice(),
      hostBefore: gateTimingHostBefore,
    });
  } catch (err) {
    // Belt-and-suspenders only — appendGateTimingRow itself never throws (see its own doc); this guards the
    // (trivial, should-never-throw) row construction, same posture as the post-run block below.
    console.warn(`⚠ gate-timing write-ahead record failed (non-fatal): ${err.message}`);
  }
  // Card a496166a DoD-0 (REMAINING WORK): periodic host-load sampling for the WHOLE duration of a gate
  // run, not just a before/after bracket — the piece §DoD-0b names as missing: a single point-in-time
  // sample can't tell a fast run and a slow run apart. Rides the SAME timer `runInstrumentedSuite` already
  // runs for RSS sampling below (no second interval, no new harness) via its `onSample` hook. Each tick
  // writes an ADDITIVE "host-sample" NDJSON row (own `kind`, joined by the SAME `runUid` every other row
  // in this run already carries) — existing consumers filter by `kind` and silently ignore one they don't
  // recognize (see the header comment above GATE_TIMING_NDJSON), so this cannot break
  // compute-sum-wall-slack.mjs or any other reader of this file.
  const gateTimingHostSampler = createHostLoadSampler();
  const gateTimingHostBusySamples = [];
  // Card afd51f5d: parallel array to gateTimingHostBusySamples, same null-exclusion convention — see
  // diskProbeWriteMs's own doc for what this measures and why.
  const gateTimingDiskProbeSamples = [];
  // Card ec2d154b: parallel array to the two above, but NEVER null-filtered — every tick records a real
  // freeMemMB reading (unlike cpuBusyPct's first-tick null or an occasional failed disk probe), so this
  // array's own length is what computeHostLoadAggregates uses as sampleCount. Feeds ONLY that aggregate;
  // the per-tick "host-sample" row already carries its own freeMemMB field independently, unchanged.
  const gateTimingFreeMemMBSamples = [];
  let gateTimingHostSampleIndex = 0;
  const onHostSample = () => {
    try {
      const busyPct = gateTimingHostSampler.sample();
      if (busyPct !== null) gateTimingHostBusySamples.push(busyPct);
      const diskProbeMs = diskProbeWriteMs(DISK_PROBE_FILE, DISK_PROBE_BUF);
      if (diskProbeMs !== null) gateTimingDiskProbeSamples.push(diskProbeMs);
      const freeMemMB = Math.round(os.freemem() / 1e6);
      gateTimingFreeMemMBSamples.push(freeMemMB);
      appendGateTimingRow(GATE_TIMING_NDJSON, {
        kind: "host-sample",
        runIndex: gateTimingRunIndex,
        runUid: gateTimingRunUid,
        sampleIndex: gateTimingHostSampleIndex++,
        ts: new Date().toISOString(),
        // Date.now()-derived, not performance.now() — matches this NDJSON schema's existing startTs/endTs
        // convention (see the runOne comment above): these rows are joined and read as wall-clock epoch
        // timestamps against the run-start/run-summary rows, never used for an in-process pass/fail
        // assertion a monotonic clock would matter for.
        elapsedMs: Date.now() - gateTimingRunStartEpoch,
        // SAMPLED DELTA, never cumulative — see cpuBusyPctDelta's own doc for why that distinction is
        // load-bearing here. null on the sampler's first tick (no prior reading to delta against yet).
        cpuBusyPct: busyPct,
        freeMemMB,
        totalMemMB: Math.round(os.totalmem() / 1e6),
        // Card afd51f5d DoD-1/2/3: disk-I/O signal, additive on this existing row kind — an OLDER row (or
        // any reader that predates this field) simply lacks the key; every reader here already destructures
        // by name rather than assuming a fixed field set (DoD-6). null on a failed probe, never fabricated.
        diskProbeMs,
      });
    } catch {
      // Best-effort, same posture as appendGateTimingRow itself (which never throws on its own) — this
      // guards the (should-never-throw) os.cpus()/os.freemem()/diskProbeWriteMs reads feeding it. A
      // sampling failure must never affect this gate's own pass/fail or exit code.
    }
  };
  const { rssTracker, completionTimestamps } = await runInstrumentedSuite(async (completionTimestamps) => {
    const gateTimingCtx = { runIndex: gateTimingRunIndex, runUid: gateTimingRunUid };

    // Card 3791b14e: PHASE 0 — the real-codex-spawn family (CODEX_REAL_SPAWN_SET) runs FIRST and fully to
    // completion, at CODEX_REAL_SPAWN_PHASE_POOL_SIZE (1), UNCONDITIONALLY (no flag gates this, unlike
    // Phase 1 below) — so no two of these files ever compete with each other, or with anything else, for
    // the box. Reuses the SAME runLane/runOne machinery as every other phase; only the pool size and the
    // input set differ. Skipped entirely (no lanes started) when a `--only=` selection excludes every
    // codex real-spawn basename.
    if (codexRealSpawnNames.length) {
      const codexRealSpawnCursor = makeCursor(codexRealSpawnNames.length);
      await Promise.all(
        Array.from({ length: Math.min(CODEX_REAL_SPAWN_PHASE_POOL_SIZE, codexRealSpawnNames.length) }, (_, lane) => runLane(lane, codexRealSpawnNames, codexRealSpawnCursor, codexRealSpawnResults, completionTimestamps, gateTimingCtx)),
      );
    }

    // Card 0f0816e2 DoD-1: PHASE 1 — the isolated real-spawn/daemon-boot-heavy set (ISOLATED_REAL_SPAWN_SET
    // above) runs next and fully to completion, at ISOLATED_PHASE_POOL_SIZE (1) — so none of these files
    // ever compete with a concurrent sibling for the box. Reuses the SAME runLane/runOne machinery as the
    // ordinary pool below; only the pool size and the input set differ. Skipped entirely (no lanes started)
    // when a `--only=` selection excludes every isolated basename.
    if (isolatedNames.length) {
      const isolatedCursor = makeCursor(isolatedNames.length);
      await Promise.all(
        Array.from({ length: Math.min(ISOLATED_PHASE_POOL_SIZE, isolatedNames.length) }, (_, lane) => runLane(lane, isolatedNames, isolatedCursor, isolatedResults, completionTimestamps, gateTimingCtx)),
      );
    }

    // PHASE 2 — everything else, in the existing pool, exactly as before this card (same EFFECTIVE_POOL_SIZE
    // computation, just bounded by the remaining file count instead of SELECTED.length).
    const concurrentCursor = makeCursor(concurrentNames.length);
    await Promise.all(
      Array.from({ length: Math.min(EFFECTIVE_POOL_SIZE, concurrentNames.length) }, (_, lane) => runLane(lane, concurrentNames, concurrentCursor, concurrentResults, completionTimestamps, gateTimingCtx)),
    );
    results = codexRealSpawnResults.concat(isolatedResults).concat(concurrentResults);

    // Best-effort cleanup of the per-test temp homes (WAL handles may briefly hold a few on Windows).
    // Reuses _tmp-fixture.mjs's proven-correct bounded retry WITH A REAL DELAY between attempts — the
    // ad hoc version this replaced retried 5x with ZERO delay, which cannot outlast a transient
    // EBUSY/EPERM handle (5 synchronous attempts complete in microseconds; see _tmp-fixture.mjs's own
    // CORRECTION 1) and was the single largest contributor to the %TEMP% fixture-dir leak (card a1f72ab8;
    // ~1,067 loom-td-* dirs/14d, the largest of any family — one per test file per full-suite run, since
    // this loop's own retry could never actually succeed against a transient lock).
    for (const root of tmpRoots) cleanupPathSync(root);
    // Card fc53ea74: best-effort removal of this process's own pid-qualified DISK_PROBE_FILE (see its own
    // doc) — never grown, so a plain bounded-retry remove is enough; no second helper needed.
    cleanupPathSync(DISK_PROBE_FILE);

    // Card b122c7d4 DoD #1: assert the executed PATH SET against the discovered allowlist, by path, never
    // by count — a count (e.g. `results.length === SELECTED.length`) can't distinguish "ran the right
    // files" from "ran the wrong files, same tally" (`runOne`'s own `fs.existsSync` skip path resolves
    // `ok:true` without ever spawning anything). Named, not just counted, so a future divergence is
    // diagnosable from this output alone.
    const executedNames = new Set(results.filter((r) => !r.skipped).map((r) => r.name));
    const notExecuted = SELECTED.filter((name) => !executedNames.has(name));
    if (notExecuted.length) {
      console.error(`❌ test-daemon.mjs: ${notExecuted.length} discovered hermetic test file(s) were NOT actually executed — naming them: ${notExecuted.join(", ")}`);
      process.exit(1);
    }
  }, { sampleIntervalMs: RSS_SAMPLE_INTERVAL_MS, onSample: onHostSample });
  const gateTimingRunEndTs = new Date().toISOString();
  const gateTimingWallClockMs = Date.now() - gateTimingRunStartEpoch;

  const pass = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  // Card 9a6b1f2b: already computed for the gate-timing run-summary row below (and, by construction, always
  // equal to SELECTED.length here — the notExecuted guard above exits the process before this line runs on
  // any divergence).
  const executedCount = results.filter((r) => !r.skipped).length;

  // See collectDeclaredWarnings' own doc (above, near gateTimingOpId) for what this scans and why.
  const declaredWarnings = collectDeclaredWarnings(results);

  console.log(`\n${pass}/${SELECTED.length} hermetic daemon test files passed — all selected files executed (a skip would have exited above). (pool size ${EFFECTIVE_POOL_SIZE})`);
  // Card 12bdea9e: a test excluded here has no owner and no alarm — it decays silently and its decay
  // is invisible until someone happens to run it by hand. Naming the excluded set on EVERY gate run
  // (pass or fail) means the exclusion itself can never again go unnoticed, without paying the cost of
  // actually booting a live daemon here. Run one manually: `node dist/index.js` (some need extra env —
  // see the file's own header), then `node test/<name>.mjs` from packages/daemon.
  console.log(`ℹ NOT_HERMETIC (excluded from this gate — needs a live daemon and/or real claude; run manually, see each file's header): ${[...NOT_HERMETIC].sort().join(", ")}`);
  // Card e6e55f7a: printed on pass AND fail alike — a rejected run's numbers are as valuable as a passed
  // run's, arguably more, since rejections are disproportionately the interesting ones.
  console.log(formatRssFloorLine(rssTracker.sampleCount(), RSS_SAMPLE_INTERVAL_MS, rssTracker.floorBytes()));
  console.log(formatMaxGapLine(maxGapMs(completionTimestamps)));
  console.log(formatHostLoadSummaryLine(gateTimingHostBusySamples, RSS_SAMPLE_INTERVAL_MS));
  console.log(formatDiskProbeSummaryLine(gateTimingDiskProbeSamples, RSS_SAMPLE_INTERVAL_MS));

  // Card 17069e7e (DoD-2): per-file timing — human summary (unconditional, pass or fail, same placement as
  // the RSS/gap lines above) + a best-effort NDJSON artifact. Wrapped whole: this is observation only, and
  // must never affect this gate's own exit code — see appendGateTimingRow's own doc for why each write is
  // already individually guarded; this outer try/catch also guards the (pure, should-never-throw) summary
  // computation itself, belt-and-suspenders.
  try {
    // gateTimingHostBefore was captured BEFORE runInstrumentedSuite ran (see above) — only the "after" side
    // is taken here, so the two snapshots actually bracket the run instead of both landing post-run.
    const gateTimingHostAfter = cheapHostSnapshot();
    // Card 05056168: this "run-summary" row is what CLOSES the write-ahead "run-start" row written before
    // the first spawn (same runUid, computed once above) — its presence is the "the run terminated
    // normally" signal a reader keys on. Every per-file "file" row was already flushed incrementally in
    // runLane as each file completed, so there is no longer a post-run loop over `results` here — the
    // original defect this card fixes was exactly that loop never running when the process was SIGKILLed.
    //
    // Card ec2d154b (CR follow-up): computeHostLoadAggregates is called in its OWN try/catch, separate from
    // the row it feeds — a throw here must cost only the aggregate, never the whole run-summary row (the
    // "the run terminated normally" signal gate-timing-band.ts and the deferred-trigger nudge composition
    // both key on). Falls back to `null`, same "absent detail, not a fabricated value" posture the function
    // itself already uses for an empty sample array.
    let gateTimingHostLoadAggregates = null;
    try {
      gateTimingHostLoadAggregates = computeHostLoadAggregates(gateTimingHostBusySamples, gateTimingDiskProbeSamples, gateTimingFreeMemMBSamples);
    } catch (err) {
      console.warn(`⚠ gate-timing: hostLoadAggregates computation failed (non-fatal, row still written): ${err.message}`);
    }
    appendGateTimingRow(GATE_TIMING_NDJSON, {
      kind: "run-summary",
      runIndex: gateTimingRunIndex,
      runUid: gateTimingRunUid,
      // Card 720bb7ad DoD-3: see gateTimingOpId's own doc — omitted (not a fabricated empty string) for
      // any caller that never set LOOM_GATE_OP_ID.
      opId: gateTimingOpId(),
      // Card e2c8f5da: see gateTimingRunKind/gateTimingConcurrentCap's own docs — the measurement that
      // proposed this card had to pool gate kinds together for want of exactly these two fields.
      gateKind: gateTimingRunKind(),
      gateConcurrentCap: gateTimingConcurrentCap(),
      runStartTs: gateTimingRunStartTs,
      runEndTs: gateTimingRunEndTs,
      durationMs: gateTimingWallClockMs,
      poolSize: EFFECTIVE_POOL_SIZE,
      testCount: SELECTED.length,
      // Card 0f0816e2 DoD-3: same additive fields as the write-ahead row above — see that row's own comment
      // for the on-disk-key-never-renamed convention this follows.
      isolatedPhaseFileCount: isolatedNames.length,
      isolatedPhasePoolSize: ISOLATED_REAL_SPAWN_PHASE_ENABLED ? ISOLATED_PHASE_POOL_SIZE : 0,
      // Card 3791b14e: same additive fields as the write-ahead row's own pair above — see that row's own
      // comment for why this one is never gated to 0 by a flag.
      codexRealSpawnPhaseFileCount: codexRealSpawnNames.length,
      codexRealSpawnPhasePoolSize: codexRealSpawnNames.length ? CODEX_REAL_SPAWN_PHASE_POOL_SIZE : 0,
      testSourceBytes: gateTimingTestSourceBytes,
      executedCount,
      failedCount: failed.length,
      failedNames: failed.map((f) => f.name),
      // Card e2c8f5da: the names of every file that emitted a declared `WARN  ` line this run (see
      // `declaredWarnings` above) — e.g. codex-transcript-real-spawn's own graceful-stop exit-code
      // accommodation (`_codex-graceful-stop.mjs`). Parallels `failedNames` immediately above: a list of
      // NAMES, never the warning message text itself (that stays in this run's own console output /
      // outputTail, not duplicated onto every NDJSON row). A name can appear once even if that file
      // emitted more than one WARN line.
      warnNames: declaredWarnings.map((w) => w.name),
      hostBefore: gateTimingHostBefore,
      hostAfter: gateTimingHostAfter,
      // Card ec2d154b: per-run CPU/disk/mem aggregates over this run's OWN "host-sample" ticks — see this
      // file's header comment (search `hostLoadAggregates`) and computeHostLoadAggregates's own doc. These
      // survive gate-timing-retention.mjs's compaction (which drops the per-tick "host-sample" rows for
      // every run older than keepFullRuns) because they live on THIS row, not on the rows being dropped.
      // Computed above in its own try/catch — `null` here means the computation itself threw, not "no
      // samples" (which the function reports as a real object with null fields, not a null object).
      hostLoadAggregates: gateTimingHostLoadAggregates,
    });
    for (const line of formatGateTimingSummaryLines(results, gateTimingWallClockMs)) console.log(line);
    // Card 17069e7e (CR follow-up): ONE summary line for every write failure this run, never one per row —
    // see gateTimingWriteFailureSummary's own doc for why per-row warnings would blind a rejected gate's
    // bounded output tail.
    const gateTimingFailures = gateTimingWriteFailureSummary();
    if (gateTimingFailures.count > 0) {
      console.warn(`⚠ gate-timing: ${gateTimingFailures.count} row write(s) to ${GATE_TIMING_NDJSON} failed this run (non-fatal, not repeated per row): ${gateTimingFailures.lastMessage}`);
    }
  } catch (err) {
    console.warn(`⚠ gate-timing observability block failed (non-fatal): ${err.message}`);
  }

  // Card f8b176f7: best-effort compaction of the gate-timing NDJSON — see gate-timing-retention.mjs's own
  // doc for the full policy and why it's shaped the way it is. Runs AFTER the run-summary write above (so
  // this run's own rows are eligible to be treated as "the most recent run" immediately) and is wrapped
  // exactly like every other observability step in this block: compactGateTimingLogIfNeeded itself never
  // throws (see its own doc), this outer try/catch is belt-and-suspenders only, and a compaction miss must
  // never affect this gate's own pass/fail or exit code.
  try {
    // Lazy import (see the header comment above this file's other imports for why) — loaded here, at the
    // one real call site, rather than at module top-level.
    const { compactGateTimingLogIfNeeded } = await import("./lib/gate-timing-retention.mjs");
    const compactionResult = compactGateTimingLogIfNeeded(GATE_TIMING_NDJSON);
    if (compactionResult.compacted) {
      console.log(`ℹ gate-timing: compacted ${GATE_TIMING_NDJSON} (${compactionResult.beforeBytes} bytes, ${compactionResult.beforeRows} rows → ${compactionResult.afterRows} rows${compactionResult.droppedOldSummaries ? `, dropped ${compactionResult.droppedOldSummaries} old run-summary row(s) past the retention ceiling` : ""})`);
    } else if (compactionResult.reason === "error" || compactionResult.reason === "write-failed") {
      console.warn(`⚠ gate-timing: compaction attempt failed (non-fatal): ${compactionResult.error}`);
    }
  } catch (err) {
    console.warn(`⚠ gate-timing compaction block failed (non-fatal): ${err.message}`);
  }

  // Card 22d995ca: printed UNCONDITIONALLY — pass OR fail — and positioned here deliberately, as the LAST
  // thing this file prints before either terminal branch below (the FAILURES: epilogue + process.exit(1),
  // or the single "✅ ..." line on a clean pass). The gate step that runs this file (`gate-runner.ts`)
  // retains a bounded TRAILING ring of a step's own stdout+stderr even on a genuine PASS (`tail()`,
  // OUTPUT_TAIL_BYTES) — the queryable channel `gate_status(opId)` and the persisted full-output spill both
  // read from; placing this block as close as possible to this file's own end-of-output maximizes the
  // chance it survives whatever (if anything) the outer gate command still prints afterward. Same
  // one-string + writeFullySync discipline as the FAILURES: epilogue immediately below (card 14e733fb) —
  // a `console.log` loop's writes are exactly the ones a POSIX host could lose to a later process.exit()
  // tearing the process down before they reach the pipe.
  if (declaredWarnings.length) {
    const warningLines = ["WARNINGS:"];
    for (const w of declaredWarnings) {
      warningLines.push(`  - ${w.name}:`);
      for (const line of w.lines) warningLines.push(`      ${line}`);
    }
    writeFullySync(1, warningLines.join("\n") + "\n");
  }

  if (failed.length) {
    // @decision 45a23c27 — echo each failed test's FULL captured stdout/stderr, not just the last
    // line: a Linux-only failure shipped undiagnosable from CI output alone.
    // @decision 63664129 — this echo, front-anchored by gate-runner.ts's outputTail capture, is the
    // ONLY surface that survives for a multi-line failure detail; failingTest keeps just one line.
    // @decision 14e733fb — built into ONE string, flushed via writeFullySync, never a console.log
    // loop — POSIX process.exit() can tear the process down before async writes reach the pipe.
    // @decision e26f3199 — on a timeout, name WHICH of the two failure modes this was; a late
    // 'close' must never print the same as a genuine kill.
    // @decision 5e3ebc80 — per-entry line-building lives in buildFailureEntryLines; see its own
    // doc for what's new (the zero-output marker).
    const epilogueLines = ["FAILURES:"];
    for (const f of failed) epilogueLines.push(...buildFailureEntryLines(f));
    writeFullySync(1, epilogueLines.join("\n") + "\n");
    process.exit(1);
  }
  console.log("✅ hermetic daemon suite green — never touched prod.");
} else if (resolutionThrew) {
  // Card b122c7d4, defence 3 above: a real resolution failure is its own loud state — never fold it into
  // the silent "genuinely imported as a module" fallthrough below, which is for a DIFFERENT (successful,
  // just non-matching) resolution.
  console.error("❌ test-daemon.mjs: main-module guard could not resolve a real path on one or both sides (realpathSync.native threw) — refusing to silently skip the run.");
  console.error(`   import.meta.url resolved: ${!selfResolved.threw}`);
  console.error(`   process.argv[1] resolved: ${!argvResolved.threw}`);
  process.exit(1);
} else if (argvPath && selfPath && path.basename(argvPath).toLowerCase() === path.basename(selfPath).toLowerCase()) {
  // argv[1] has the SAME FILENAME as this script but resolved to a different real path — this is not a
  // legitimate import-for-export (that would have a different basename entirely), it is the guard
  // mismatch itself: a direct invocation whose path didn't compare equal. Fail loudly and non-zero
  // instead of silently exiting 0 with no test output — see the guard's own comment above.
  console.error("❌ test-daemon.mjs: main-module guard MISMATCH — this looks like a direct invocation, but the resolved real paths differ:");
  console.error(`   import.meta.url resolved to: ${selfPath}`);
  console.error(`   process.argv[1] resolved to: ${argvPath}`);
  console.error("   Refusing to silently report a green gate having run zero tests.");
  process.exit(1);
}
// else: genuinely imported as a module by a different script (e.g. the census harness importing
// NOT_HERMETIC) — silent and expected, no run, no exit.

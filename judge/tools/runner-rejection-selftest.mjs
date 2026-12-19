#!/usr/bin/env node
// Drives the REAL runScenarios (one real shared daemon from the built dist) with planted scenarios that leave a promise rejected with no handler:
// tier 1: the leaker is a FAIL naming the rejection, the scenario after it still runs and is judged green, and one UNHANDLED-REJECTION line names the leak;
// tier 2: a rejection that surfaces after its scenario ended fails some scenario of the run and no scenario is skipped;
// tier 3: a leak in the teardown-retry pass fails that pass (red again) instead of ending the run;
// tier 3b: a scenario that catches its own rejection late is not charged; a leak in the teardown window (the reap seam) fails the scenario and is never a teardown retry;
// tier 4 (the guard alone, in child processes): an uncaught exception is named with the running scenario and the process still exits 1, also under the output scrubber, which keeps the exit;
// an untaken leak moves to the next scenario; a leak outside any scenario is counted and run.mjs's exit composition turns it red.
// Needs packages/daemon/dist (the build), so it runs in the full-run slot after the build, with the runner teardown selftest.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runExitCode } from "../lib/run-exit.mjs";
import { S, runScenarios } from "../lib/runner.mjs";

delete process.env.JUDGE_DAEMON_CMD; // the teardown retry is refused for a daemon under judgement; this selftest drives the built TS daemon
process.env.JUDGE_KEEP_FAILURES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rrs-"));
const TIMEOUT_MS = 240000;
if (process.argv.length > 2) console.log(`selftest label: ${process.argv.slice(2).join(" ")}`); // names a seeded mutant and the tree it was seeded into
const green = (id) => S(id, `a green scenario (${id})`, [], async (c) => { c.check("planted passing check", true); });

async function run(scenarios, opts) {
  const logs = [];
  const errors = [];
  const original = console.error;
  console.error = (...a) => { errors.push(a.join(" ")); };
  try {
    const results = await Promise.race([
      runScenarios(scenarios, { log: (m) => logs.push(m), ...opts }),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`runScenarios did not finish within ${TIMEOUT_MS}ms`)), TIMEOUT_MS).unref()),
    ]);
    return { results, logs, errors, by: Object.fromEntries(results.map((r) => [r.id, r])) };
  } finally {
    console.error = original;
  }
}

// tier 1
const leaker = S("rr-leaker", "a scenario that leaves a rejected promise behind", [], async (c) => { c.check("planted passing check", true); Promise.reject(new Error("planted stray rejection")); });
const t1 = await run([green("rr-before"), leaker, green("rr-after")], {});
assert.equal(t1.results.length, 3, "tier 1: every scenario has a verdict");
assert.equal(t1.by["rr-before"].ok, true, "tier 1: the scenario before stays green");
assert.equal(t1.by["rr-leaker"].ok, false, "tier 1: the leaker fails itself");
assert.match(t1.by["rr-leaker"].error, /^unhandled rejection \(may originate in an earlier scenario\): Error: planted stray rejection/, "tier 1: with the rejection's text");
assert.equal(t1.by["rr-after"].ok, true, "tier 1: the next scenario still runs and is judged green");
assert.equal(t1.by["rr-after"].error, null, "tier 1: and carries no error");
assert.deepEqual(t1.errors.filter((l) => l.startsWith("UNHANDLED-REJECTION")), ["UNHANDLED-REJECTION during rr-leaker (previous: rr-before)"], "tier 1: one line per leak names the running and the previous scenario");

// tier 2: the rejection surfaces 50 ms after the scenario's own body ended, so it can land in that scenario's teardown or in the next scenario
const late = S("rr-late", "a scenario whose rejection surfaces after it ended", [], async (c) => { c.check("planted passing check", true); setTimeout(() => Promise.reject(new Error("planted late rejection")), 50); });
const slow = S("rr-slow", "a scenario that outlasts the late rejection", [], async (c) => { await new Promise((r) => setTimeout(r, 400)); c.check("planted passing check", true); });
const t2 = await run([late, slow, green("rr-last")], {});
assert.equal(t2.results.length, 3, "tier 2: every scenario has a verdict");
assert.equal(t2.results.filter((r) => /planted late rejection/.test(r.error ?? "")).length, 1, "tier 2: exactly one scenario is charged with the late rejection");
assert.equal(t2.results.filter((r) => !r.ok).length, 1, "tier 2: and it is the only red");
assert.equal(t2.errors.filter((l) => l.startsWith("UNHANDLED-REJECTION")).length, 1, "tier 2: one line");

// tier 3: a scenario green until its reap (the reap seam reports one stuck engine on the first attempt), whose rerun leaks
let attempt = 0;
const retried = S("rr-retried", "a scenario whose teardown retry leaks a rejection", [], async (c) => {
  c.check("planted passing check", true);
  if (++attempt > 1) Promise.reject(new Error("planted retry-pass rejection"));
});
const reap = async (_events, _from, stop) => { await stop(); return attempt === 1 ? { late: [], stuck: [4242], detail: ["planted"] } : { late: [], stuck: [], detail: [] }; };
const t3 = await run([green("rr-first"), retried], { reap });
assert.equal(attempt, 2, "tier 3: the scenario ran a second time in the retry pass");
assert.equal(t3.results.length, 2, "tier 3: the run finished");
assert.equal(t3.by["rr-retried"].ok, false, "tier 3: the retry pass fails the scenario");
assert.match(t3.by["rr-retried"].error, /unhandled rejection \(may originate in an earlier scenario\): Error: planted retry-pass rejection/, "tier 3: with the rejection's text");
assert.equal(t3.by["rr-first"].ok, true, "tier 3: the other scenario stays green");
assert.ok(t3.logs.some((l) => l.startsWith("TEARDOWN-RETRY rr-retried") && /red again: .*planted retry-pass rejection/.test(l)), "tier 3: the retry is reported red again with the text");

// tier 3b: a rejection handled late is no leak; a leak in the teardown window fails the scenario without a teardown retry
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const lateCatch = S("rr-late-catch", "a scenario that catches its own rejection late", [], async (c) => { const p = Promise.reject(new Error("planted handled rejection")); await sleepMs(30); p.catch(() => {}); await sleepMs(30); c.check("planted passing check", true); });
const t3b = await run([lateCatch], {});
assert.equal(t3b.by["rr-late-catch"].ok, true, `tier 3b: a rejection the scenario caught itself is no leak (${t3b.by["rr-late-catch"].error})`);
const teardownLeaker = S("rr-teardown-leak", "a scenario whose teardown leaks a rejection", [], async (c) => { c.check("planted passing check", true); });
const leakingReap = async (_events, _from, stop) => { await stop(); Promise.reject(new Error("planted teardown rejection")); return { late: [], stuck: [], detail: [] }; };
const t3c = await run([teardownLeaker, green("rr-after-teardown")], { reap: leakingReap });
assert.equal(t3c.by["rr-teardown-leak"].ok, false, "tier 3b: a leak in the teardown window fails the scenario");
assert.match(t3c.by["rr-teardown-leak"].error, /planted teardown rejection/, "tier 3b: with its text");
assert.deepEqual(t3c.logs.filter((l) => l.startsWith("TEARDOWN-RETRY")), [], "tier 3b: and is never a teardown retry");
assert.equal(t3c.by["rr-after-teardown"].ok, false, "tier 3b: the next scenario leaks the same way and fails too");
let reaps = 0;
const stuckAndLeakingReap = async (_events, _from, stop) => { await stop(); reaps++; if (reaps === 1) Promise.reject(new Error("planted rejection beside a stuck engine")); return reaps === 1 ? { late: [], stuck: [4242], detail: ["planted"] } : { late: [], stuck: [], detail: [] }; };
const t3d = await run([green("rr-stuck-and-leaking")], { reap: stuckAndLeakingReap });
assert.equal(t3d.by["rr-stuck-and-leaking"].ok, false, "tier 3b: a stuck engine beside a leak stays red");
assert.deepEqual(t3d.logs.filter((l) => l.startsWith("TEARDOWN-RETRY")), [], "tier 3b: and is never rerun, since a green rerun would hide the leak");

// tier 4: the guard alone
const guardUrl = new URL("../lib/rejection-guard.mjs", import.meta.url).href;
const child = (body) => spawnSync(process.execPath, ["--input-type=module", "-e", `import { guardRejections, beginScenario, endScenario, takeLeaks, orphanLeakCount } from ${JSON.stringify(guardUrl)};\nimport { runExitCode } from ${JSON.stringify(new URL("../lib/run-exit.mjs", import.meta.url).href)};\n${body}`], { encoding: "utf8", timeout: 60000 });
const uncaught = child(`await guardRejections(async () => { beginScenario("rr-boom"); setTimeout(() => { throw new Error("planted boom"); }, 0); await new Promise((r) => setTimeout(r, 2000)); console.log("RESUMED"); });`);
assert.equal(uncaught.status, 1, "tier 4: an uncaught exception still exits 1");
assert.match(uncaught.stderr, /^UNCAUGHT during rr-boom: Error: planted boom/m, "tier 4: and is named with the running scenario");
assert.doesNotMatch(uncaught.stdout, /RESUMED/, "tier 4: the process is never resumed");
const scrubUrl = new URL("../lib/scrub.mjs", import.meta.url).href;
const scrubbed = child(`const { scrubOwnOutput } = await import(${JSON.stringify(scrubUrl)}); scrubOwnOutput();\nconst slowWrite = process.stderr.write.bind(process.stderr); process.stderr.write = (chunk, ...rest) => { const done = rest.find((f) => typeof f === "function"); return done ? slowWrite(chunk, () => setTimeout(() => { console.log("FLUSHED"); done(); }, 100)) : slowWrite(chunk, ...rest); };\nawait guardRejections(async () => { beginScenario("rr-scrubbed"); setTimeout(() => { throw new Error("planted scrubbed boom"); }, 0); await new Promise((r) => setTimeout(r, 2000)); });`);
assert.equal(scrubbed.status, 1, "tier 4: under the output scrubber an uncaught exception still exits 1");
assert.match(scrubbed.stderr, /^UNCAUGHT during rr-scrubbed: Error: planted scrubbed boom/m, "tier 4: named with the running scenario");
assert.match(scrubbed.stderr, /^Error: planted scrubbed boom\s*\n\s+at /m, "tier 4: and the scrubber's own full trace is written");
assert.match(scrubbed.stdout, /FLUSHED/, "tier 4: and the scrubber's exit waits for that write (a guard that exits at once cuts it off)");
const tail = child(`const { scrubOwnOutput } = await import(${JSON.stringify(scrubUrl)}); scrubOwnOutput();\nawait guardRejections(async () => { beginScenario("rr-x"); endScenario(); await new Promise((r) => setTimeout(r, 20)); Promise.reject(new Error("planted last-turn rejection")); await Promise.resolve(); });\nconsole.log("ORPHANS=" + orphanLeakCount());\nconsole.log("EXIT=" + runExitCode({ passed: 1, total: 1, tooManyStartRetries: false, teardownRetries: 0, maxTeardownRetries: 8, orphanLeaks: orphanLeakCount() }));`);
assert.match(tail.stdout, /ORPHANS=1/, "tier 4: a rejection raised in the run's last turn is counted");
assert.match(tail.stdout, /EXIT=1/, "tier 4: and turns an otherwise green run red");
const carried = child(`await guardRejections(async () => { beginScenario("rr-a"); Promise.reject(new Error("planted untaken")); await new Promise((r) => setTimeout(r, 30)); endScenario(); beginScenario("rr-b"); console.log(JSON.stringify(await takeLeaks())); endScenario(); });`);
assert.equal(carried.status, 0, "tier 4: a leak handed to the next scenario is charged there");
assert.match(carried.stdout, /planted untaken/, "tier 4: an untaken leak moves to the next scenario");
const orphan = child(`await guardRejections(async () => { beginScenario("rr-a"); Promise.reject(new Error("planted orphan")); await new Promise((r) => setTimeout(r, 30)); endScenario(); });\nconsole.log("ORPHANS=" + orphanLeakCount());\nconsole.log("EXIT=" + runExitCode({ passed: 1, total: 1, tooManyStartRetries: false, teardownRetries: 0, maxTeardownRetries: 8, orphanLeaks: orphanLeakCount() }));`);
assert.match(orphan.stderr, /UNHANDLED-REJECTION outside any scenario: Error: planted orphan/, "tier 4: a rejection no scenario could take is named at the end of the run");
assert.match(orphan.stdout, /ORPHANS=1/, "tier 4: and counted");
assert.match(orphan.stdout, /EXIT=1/, "tier 4: and the exit composition of run.mjs turns an otherwise green run red");
assert.equal(runExitCode({ passed: 3, total: 3, tooManyStartRetries: false, teardownRetries: 0, maxTeardownRetries: 8, orphanLeaks: 0 }), 0, "tier 4: a clean run exits 0");
const runSource = fs.readFileSync(new URL("../run.mjs", import.meta.url), "utf8");
assert.match(runSource, /process\.exit\(runExitCode\(\{[^}]*orphanLeaks: orphanLeakCount\(\)/, "tier 4: run.mjs exits through that composition, counting the uncharged rejections");

fs.rmSync(process.env.JUDGE_KEEP_FAILURES_DIR, { recursive: true, force: true });
console.log("runner rejection selftest green");
process.exit(0);

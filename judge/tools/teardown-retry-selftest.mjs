#!/usr/bin/env node
// Negative controls for the teardown retry: a scenario green until its teardown is re-run once alone (a planted engine that outlives the first reap bound but
// dies within the longer one comes back green; one that never exits is red both times), a failed check or a thrown scenario is never retried, a refused
// retry (another daemon, a mutant run) runs nothing, and the retry bound fails the run.
process.env.JUDGE_SELFTEST = "1";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reapEngines } from "../lib/teardown.mjs";
import { MAX_TEARDOWN_RETRIES, retryTeardownFailures, retryTeardownIfEligible, settleTeardown, teardownOnlyFailure, teardownRetries } from "../lib/teardown-retry.mjs";
import { parseSummary, shardsExitCode } from "../lib/shards.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tdr-"));
const engineCmd = `node ${path.join(root, "bin", "node_modules", "fake-claude", "bin", "fake-claude.mjs")}`;
const kids = [];

/** One scenario run whose only variable is how long its planted engine outlives the stop and how long the reap waits, shaped as runner.mjs shapes a result. */
async function attempt(id, engineLifeMs, boundMs) {
  const kid = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${engineLifeMs})`], { stdio: "ignore", windowsHide: true });
  kids.push(kid);
  const { stuck } = await reapEngines([kid.pid], root, { boundMs, killMs: 5000, command: async () => engineCmd });
  return { id, checks: [{ ok: true }], ...settleTeardown({ ok: true, error: null, stuck, detail: [] }) };
}

try {
  const logs = [];
  const log = (m) => logs.push(m);
  const calls = [];
  const rerunWith = (engineLifeMs, boundMs) => async (id) => { calls.push(id); return [await attempt(id, engineLifeMs, boundMs)]; };

  // (a) slow exit: stuck at the 300 ms bound, gone within the isolated 8 s one
  const slow = await attempt("slow", 1500, 300);
  assert.ok(slow.teardownFailure, "a planted engine alive at the bound is a teardown failure");
  let n = teardownRetries();
  let out = await retryTeardownFailures([slow], rerunWith(1500, 8000), { allowed: true, log });
  assert.equal(out[0].ok, true, "(a) the slow-but-successful stop is green after its isolated retry");
  assert.match(out[0].retriedTeardown, /left 1 fake engine/, "(a) the first failure is kept on the result");
  assert.equal(teardownRetries(), n + 1, "(a) and counted");
  assert.match(logs.at(-1), /^TEARDOWN-RETRY slow first failure: scenario left 1 fake engine.* -> green in isolation$/, "(a) and printed with the first failure");

  // (b) a genuine leak repeats in isolation
  const leak = await attempt("leak", 60000, 300);
  assert.ok(leak.teardownFailure, "the leaking engine is a teardown failure");
  n = teardownRetries();
  out = await retryTeardownFailures([leak], rerunWith(60000, 300), { allowed: true, log });
  assert.equal(out[0].ok, false, "(b) a leak is red again after its retry");
  assert.match(logs.at(-1), /-> red again: scenario left 1 fake engine/, "(b) and says so");
  assert.equal(teardownRetries(), n + 1, "(b) the retry is counted even when red");

  // (c) a failed check, a thrown scenario and a scenario with no checks are never retried; a green one is left alone
  const failedCheck = { id: "chk", checks: [{ ok: false }], ...settleTeardown({ ok: false, error: null, stopError: "daemon still reports 1 stopped session(s) after 20000ms" }) };
  assert.equal(teardownOnlyFailure(failedCheck, false), null, "(c) a failed check that also failed its stop: not green before the teardown, no teardown failure");
  assert.equal(failedCheck.teardownFailure, null, "(c) and settleTeardown agrees");
  const green = await attempt("green", 100, 5000);
  assert.equal(green.teardownFailure, null, "control: a green teardown has no failure");
  calls.length = 0;
  out = await retryTeardownFailures([{ ...failedCheck, teardownFailure: teardownOnlyFailure(failedCheck, false) }, green], rerunWith(100, 5000), { allowed: true, log });
  assert.deepEqual(calls, [], "(c) nothing was re-run");
  assert.equal(out[0].ok, false, "(c) the failed check stays red");

  // (d) refused where a start retry is refused
  calls.length = 0;
  out = await retryTeardownFailures([slow], rerunWith(100, 5000), { allowed: false, log });
  assert.deepEqual(calls, [], "(d) a refused retry re-runs nothing");
  assert.equal(out[0], slow, "(d) and leaves the result red");

  // (f) the runner's verdict after its teardown: only a scenario green until the teardown is a teardown failure
  const stop = "daemon still reports 1 stopped session(s) after 20000ms";
  const tf = (o) => settleTeardown({ ok: false, error: null, ...o }).teardownFailure;
  assert.equal(tf({ error: "Error: boom" }), null, "(f) thrown in the body: never a teardown failure");
  assert.equal(tf({ error: "Error: no project", stopError: stop }), null, "(f) thrown in setup, then a stop error: never");
  assert.equal(tf({ stopError: stop }), null, "(f) a failed check, then a stop error: never");
  assert.equal(tf({ error: "scenario made no checks", stuck: [1] }), null, "(f) no checks, then stuck engines: never");
  const stopOnly = settleTeardown({ ok: true, error: null, stopError: stop });
  assert.deepEqual([stopOnly.ok, stopOnly.error, stopOnly.teardownFailure], [false, `teardown: ${stop}`, `teardown: ${stop}`], "(f) green until a stop timeout: a teardown failure");
  const stuckOnly = settleTeardown({ ok: true, error: null, stuck: [11, 22], detail: ["a", "b"] });
  assert.match(stuckOnly.teardownFailure, /^scenario left 2 fake engine process\(es\) alive after teardown: 11,22 \[a; b\]$/, "(f) green until engines were stuck: a teardown failure");
  const note = "the daemon exited (code 1, signal null)";
  assert.equal(settleTeardown({ ok: true, error: null, stopError: "fetch failed", daemonNote: note }).teardownFailure, null, "(f) a dead shared daemon's `fetch failed` stop error is a crash, never a teardown failure");
  assert.match(settleTeardown({ ok: true, error: null, stopError: "fetch failed", daemonNote: note }).error, /^teardown: fetch failed \| the daemon exited/, "(f) and keeps the daemon's state in the error");
  assert.equal(settleTeardown({ ok: true, error: null, stopError: "some other failure" }).teardownFailure, null, "(f) any other stop error is not a slow stop");
  assert.equal(settleTeardown({ ok: true, error: null, stopError: stop, daemonCrashed: true }).teardownFailure, null, "(f) a crashed daemon is never retried even with the slow-stop message");
  assert.equal(settleTeardown({ ok: true, error: null, stuck: [1], daemonCrashed: true }).teardownFailure, null, "(f) nor with stuck engines");
  const clean = settleTeardown({ ok: true, error: null });
  assert.deepEqual([clean.ok, clean.error, clean.teardownFailure], [true, null, null], "(f) control: a clean teardown changes nothing");
  assert.match(settleTeardown({ ok: false, error: "fetch failed", daemonNote: "the daemon exited" }).error, /fetch failed \| the daemon exited$/, "(f) the daemon's state is appended to a fetch failure");

  // (g) the runner's retry step: nothing under --bail or on a rerun; the default allowance refuses a daemon under judgement
  const red = [{ id: "s1", ok: false, error: "teardown: x", teardownFailure: "teardown: x", enginesStuck: 2, enginesLate: 1 }];
  const ran = [];
  const runOne = async (sc) => { ran.push(sc.id); return [{ id: sc.id, ok: true }]; };
  const prior = process.env.JUDGE_DAEMON_CMD;
  const step = (o) => retryTeardownIfEligible(red, [{ id: "s1" }], { retryTeardown: true, bail: false, runOne, log, ...o });
  try {
    delete process.env.JUDGE_DAEMON_CMD;
    assert.equal((await step({}))[0].ok, true, "(g) control: eligible and allowed by default, it is retried green");
    assert.deepEqual(ran, ["s1"]);
    assert.match(logs.at(-1), /\(first attempt: 2 engines stuck, 1 outlived a stop\)/, "(g) the line names the first attempt's engine counts");
    ran.length = 0;
    assert.equal((await step({ bail: true }))[0], red[0], "(g) under --bail nothing is retried");
    assert.equal((await step({ retryTeardown: false }))[0], red[0], "(g) a rerun itself never retries");
    process.env.JUDGE_DAEMON_CMD = "/x/loom-daemon";
    assert.equal((await step({}))[0], red[0], "(g) the default allowance refuses a daemon under judgement");
    assert.deepEqual(ran, [], "(g) none of those re-ran a scenario");
  } finally { if (prior === undefined) delete process.env.JUDGE_DAEMON_CMD; else process.env.JUDGE_DAEMON_CMD = prior; }

  // (e) the bound and the summary line
  const sum = parseSummary("10/12 scenarios green, 300 checks, 4 skipped, 1 engines outlived a stop, 2 engines stuck, 3 start retries, 5 teardown retries");
  assert.equal(sum.tdRetried, 5, "(e) the teardown retry count is parsed");
  assert.equal(parseSummary("10/12 scenarios green, 300 checks, 4 skipped, 1 engines outlived a stop, 2 engines stuck, 3 start retries, 5 teardown retries, 77 s wall").tdRetried, 5, "the ', N s wall' suffix does not hide the teardown retries");
  assert.equal(parseSummary("10/12 scenarios green, 300 checks, 4 skipped, 1 engines outlived a stop, 2 engines stuck, 3 start retries, 5 teardown retries (3 shards, 77 s wall)").tdRetried, 5, "nor does the sharded summary's '(N shards, N s wall)'");
  assert.equal(parseSummary("10/12 scenarios green, 300 checks, 4 skipped, 1 engines outlived a stop, 2 engines stuck, 3 start retries").tdRetried, 0, "a summary without it reads 0");
  const shard = (tdRetried) => ({ code: 0, retried: 0, tdRetried });
  assert.equal(shardsExitCode([shard(MAX_TEARDOWN_RETRIES - 3), shard(3)]), 0, "(e) retries summed to the bound pass");
  assert.equal(shardsExitCode([shard(MAX_TEARDOWN_RETRIES - 3), shard(4)]), 1, "(e) retries summed past the bound fail though each shard is under it");
} finally {
  for (const k of kids) { try { process.kill(k.pid, "SIGKILL"); } catch { /* gone */ } }
  fs.rmSync(root, { recursive: true, force: true });
}
console.log("teardown retry selftest green");

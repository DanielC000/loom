#!/usr/bin/env node
// Negative controls for the session-start retry and the kill-agent settle: only an engine killed from outside is retryable (a logged self-exit,
// an intended stop or an unrelated session never is; no retry when judging another daemon or a mutant), settleKills waits for a kill agent the
// process table can really show (counting only its own control, never host-wide), and the shard retry bound and dump pruning hold.
process.env.JUDGE_SELFTEST = "1";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { KILL_AGENT, killAgentsRunning, killsQuiet, settleKills, stopNewSessions } from "../lib/teardown.mjs";
import { Ctx } from "../lib/runner.mjs";
import { pruneFailures } from "../lib/failure-keep.mjs";
import { parseSummary, shardsExitCode } from "../lib/shards.mjs";
import { MAX_START_RETRIES, externalKill, noteRetry, retriesAllowed, retriesByScenario, startRetries } from "../lib/start-retries.mjs";

const ID = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-2222-3333-4444-555555555555";
const exitLine = (id, pid, intended = false) => `[pty] exit ${id} code=1 intended=${intended} pid=${pid}`;
const boot = { ev: "boot", pid: 700, t: 1, mcpServers: { a: `http://x/mcp/${ID}` } };

assert.deepEqual(externalKill(exitLine(ID, 50), [boot], ID), { pid: 50, enginePid: 700, pidReused: false }, "an unintended exit with no self-end event is an outside kill");
assert.equal(externalKill(exitLine(ID, 50, true), [boot], ID), null, "an intended stop is not");
assert.equal(externalKill(exitLine(OTHER, 50), [boot], ID), null, "another session's exit is not");
for (const ev of ["engine-exit", "engine-fatal"]) assert.equal(externalKill(exitLine(ID, 50), [boot, { ev, pid: 700, t: 2 }], ID), null, `a logged ${ev} is the engine's own end`);
assert.deepEqual(externalKill(exitLine(ID, 50), [{ ev: "engine-exit", pid: 700, t: 0 }, boot], ID), { pid: 50, enginePid: 700, pidReused: false }, "an earlier engine that had the same pid and exited is not this engine's own end");
const reuser = { ev: "boot", pid: 700, t: 2, mcpServers: { a: `http://x/mcp/${OTHER}` } };
assert.deepEqual(externalKill(exitLine(ID, 50), [boot, reuser, { ev: "engine-exit", pid: 700, t: 3 }], ID), { pid: 50, enginePid: 700, pidReused: false }, "another session's engine that reused this pid and ended on its own is not this engine's own end");
assert.equal(externalKill(exitLine(ID, 50), [boot, { ev: "engine-exit", pid: 700, t: 2 }, reuser], ID), null, "control: this engine's own exit before the reuse is still its own end");
assert.deepEqual(externalKill(exitLine(ID, 50), [], ID), { pid: 50, enginePid: null, pidReused: false }, "a death before any boot record is retryable");
assert.equal(externalKill(exitLine(ID, 50), [{ ev: "engine-exit", pid: 9, t: 5 }], ID, 3), null, "no boot, but an engine ended on its own after the POST: not retryable");
assert.equal(externalKill(exitLine(ID, 50), [{ ev: "engine-fatal", pid: 9, t: 5 }], ID, 3), null, "same for a fatal");
assert.deepEqual(externalKill(exitLine(ID, 50), [{ ev: "engine-exit", pid: 9, t: 1 }], ID, 3), { pid: 50, enginePid: null, pidReused: false }, "control: an engine end from before the POST does not block the retry");

assert.equal(retriesAllowed({}, ["node", "run.mjs"]), true, "the TS reference may retry");
assert.equal(retriesAllowed({ JUDGE_DAEMON_CMD: "/x/loom-daemon" }, ["node", "run.mjs"]), false, "another daemon under judgement never retries");
assert.equal(retriesAllowed({}, ["node", "run.mjs", "--mutant-run"]), false, "a mutant run never retries");

const retry = (attempt) => Ctx.prototype._retryOrThrow.call({ scenario: { id: "scn-r" } }, { kill: { pid: 50, enginePid: 700, pidReused: false }, id: ID }, attempt);
const priorCmd = process.env.JUDGE_DAEMON_CMD;
try {
  delete process.env.JUDGE_DAEMON_CMD;
  const n = startRetries();
  retry(0);
  assert.equal(startRetries(), n + 1, "control: against the TS reference the first retry is taken");
  assert.throws(() => retry(1), /again on its retry/, "and a second is not");
  process.env.JUDGE_DAEMON_CMD = "/x/loom-daemon";
  assert.throws(() => retry(0), /retry is refused/, "with JUDGE_DAEMON_CMD set the very first death fails the start");
  assert.equal(startRetries(), n + 1, "and is not counted as a retry");
} finally { if (priorCmd === undefined) delete process.env.JUDGE_DAEMON_CMD; else process.env.JUDGE_DAEMON_CMD = priorCmd; }

// the shard summary parse and the retry bound summed over the shards
const full = parseSummary("10/12 scenarios green, 300 checks, 4 skipped, 1 engines outlived a stop, 2 engines stuck, 3 start retries");
assert.deepEqual(full, { pass: 10, total: 12, checks: 300, skipped: 4, late: 1, stuck: 2, retried: 3, tdRetried: 0 }, "every field of a full summary is read");
assert.equal(parseSummary("10/12 scenarios green (stopped at first red: --bail), 300 checks, 4 skipped, 0 engines outlived a stop, 0 engines stuck, 7 start retries").retried, 7, "the bail wording does not hide the retry count");
assert.equal(parseSummary("3/3 scenarios green, 9 checks, 0 skipped").retried, 0, "a summary without the engine and retry fields reads zero");
assert.equal(parseSummary("10/12 scenarios green, 300 checks, 4 skipped, 1 engines outlived a stop, 2 engines stuck, 3 start retries, 5 teardown retries, 77 s wall").retried, 3, "the ', N s wall' suffix of an in-process summary does not hide the start retries");
assert.equal(parseSummary("10/12 scenarios green, 300 checks, 4 skipped, 1 engines outlived a stop, 2 engines stuck, 3 start retries, 5 teardown retries (3 shards, 77 s wall)").retried, 3, "nor does the sharded summary's '(N shards, N s wall)'");
assert.equal(parseSummary("RETRIED-START scn id 1"), null, "another line is not a summary");
const shard = (retried, code = 0) => ({ code, retried });
assert.equal(shardsExitCode([shard(2), shard(MAX_START_RETRIES - 2)]), 0, "retries summed to the bound pass");
assert.equal(shardsExitCode([shard(2), shard(MAX_START_RETRIES - 1)]), 1, "retries summed past the bound fail though each shard is under it");
assert.equal(shardsExitCode([shard(0, 1), shard(0)]), 1, "a red shard fails");
assert.equal(shardsExitCode([shard(0, 2), shard(MAX_START_RETRIES + 1, 1)]), 2, "a crashed shard wins");

// dumps are bounded, oldest first, and only files named like ours are touched
const dumps = fs.mkdtempSync(path.join(os.tmpdir(), "jfk-"));
try {
  const put = (name, ageMs, bytes = 10) => { const f = path.join(dumps, name); fs.writeFileSync(f, "x".repeat(bytes)); const t = new Date(Date.now() - ageMs); fs.utimesSync(f, t, t); };
  for (let i = 0; i < 6; i++) put(`scn-${1700000000000 + i}.log`, (6 - i) * 1000);
  put("notes.log", 99000);
  pruneFailures(dumps, { maxFiles: 4 });
  assert.deepEqual(fs.readdirSync(dumps).sort(), ["notes.log", ...[2, 3, 4, 5].map((i) => `scn-${1700000000000 + i}.log`)], "the newest 4 dumps stay, the oldest go, a foreign file is untouched");
  pruneFailures(dumps, { maxFiles: 50, maxBytes: 25 });
  assert.deepEqual(fs.readdirSync(dumps).sort(), ["notes.log", "scn-1700000000004.log", "scn-1700000000005.log"], "the byte cap keeps what fits, newest first");
  pruneFailures(dumps, { maxFiles: 50, maxBytes: 1 });
  assert.ok(fs.existsSync(path.join(dumps, "scn-1700000000005.log")), "the newest dump stays even when it alone is over the cap");
} finally { fs.rmSync(dumps, { recursive: true, force: true }); }
assert.equal(externalKill(`[pty-reap] ${OTHER} pid=50 trigger=hard-stop: root-verify scheduled in 1000ms\n${exitLine(ID, 50)}`, [boot], ID).pidReused, true, "an earlier session's line naming the same pid is reuse evidence");
assert.equal(externalKill(`[pty-reap] ${OTHER} pid=51 trigger=hard-stop\n${exitLine(ID, 50)}`, [boot], ID).pidReused, false, "a different pid is not");

const before = startRetries();
noteRetry("scn-a", ID, { pid: 50, enginePid: 700, pidReused: true });
noteRetry("scn-a", OTHER, { pid: 51, enginePid: null, pidReused: false });
noteRetry("scn-b", ID, { pid: 52, enginePid: 1, pidReused: false });
assert.equal(startRetries() - before, 3);
assert.deepEqual(retriesByScenario().filter(([id]) => id !== "scn-r").slice(0, 2), [["scn-a", 2], ["scn-b", 1]]);

// stopNewSessions against a fake daemon: session A is live; session B appears 600 ms after A's stop (a spawn that was in flight) and must be stopped too.
const fakeDaemon = (lateSpawn) => {
  const rows = new Map([["A", "live"]]);
  const stops = [];
  let stoppedAt = 0;
  return {
    stops,
    get: async () => ({ json: [...rows].map(([id, processState]) => ({ id, processState })) }),
    post: async (url) => {
      const id = /sessions\/(\w+)\/stop/.exec(url)[1];
      stops.push(id); rows.set(id, "exited");
      if (id === "A" && lateSpawn) { stoppedAt = Date.now(); setTimeout(() => rows.set("B", "live"), 600); }
      return { status: 200 };
    },
  };
};
const late = fakeDaemon(true);
await stopNewSessions(late, new Set(), 5000, "graceful");
assert.deepEqual(late.stops, ["A", "B"], "a session spawned after the first stop is stopped within the late-spawn window");
const plain = fakeDaemon(false);
await stopNewSessions(plain, new Set(), 5000, "graceful");
assert.deepEqual(plain.stops, ["A"], "control: with no late spawn only the first is stopped");
const t0 = Date.now();
await stopNewSessions({ get: async () => ({ json: [] }), post: async () => assert.fail("nothing to stop") }, new Set(), 5000, "graceful");
assert.ok(Date.now() - t0 < 500, "a scenario that stopped nothing does not pay the late-spawn window");

const never = async () => { throw new Error("the process table must not be queried"); };
assert.equal(await settleKills({ count: never, quiet: () => true }), true, "no kill activity for the quiet window: no query");
assert.equal(await settleKills({ count: async () => 0, quiet: () => true, force: true }), true, "a teardown that just stopped sessions queries regardless");
await assert.rejects(() => settleKills({ count: never, quiet: () => false }), /must not be queried/, "recent kill activity does query");
assert.equal(killsQuiet({ now: 100000, read: () => "90000" }), true, "a stamp older than the window is quiet");
assert.equal(killsQuiet({ now: 100000, read: () => "98000" }), false, "a fresh stamp is not");
assert.equal(killsQuiet({ now: 100000, read: () => { throw new Error("no file"); } }), false, "no marker means no claim of quiet");
for (const bad of ["", "0", "abc", "NaN", "Infinity"]) assert.equal(killsQuiet({ now: 100000, read: () => bad }), false, `a marker reading ${JSON.stringify(bad)} is not a quiet claim`);

const logged = [];
const tUnread = Date.now();
assert.equal(await settleKills({ count: async () => null, quiet: () => false, pollMs: 5, afterMs: 5, unreadableMs: 60, log: (m) => logged.push(m) }), false, "an unreadable table is given up on, not waited out");
assert.ok(Date.now() - tUnread < 1000, "and quickly, well under the 15 s bound");
assert.equal(logged.length, 1, "and logged once, not on every poll");

const counts = [2, 1, null, 0];
assert.equal(await settleKills({ count: async () => counts.shift(), quiet: () => false, pollMs: 5, afterMs: 5, log: () => {} }), true, "waits through running and unreadable counts until zero");
assert.deepEqual(counts, [], "it consumed every count up to the zero");
assert.equal(await settleKills({ count: async () => 1, quiet: () => false, pollMs: 5, afterMs: 5, boundMs: 60 }), false, "an agent that never ends is reported, not waited on forever");

if (process.platform === "win32") {
  // Hermetic: the control carries a token unique to this process, so the host's other kill agents (a live daemon, another judge) never count.
  const token = `${KILL_AGENT}-selftest-${process.pid}-${Date.now()}`;
  assert.equal(await killAgentsRunning(token), 0, "no process carries the control's token before it starts");
  const kid = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", token], { stdio: "ignore", windowsHide: true });
  try {
    let seen = 0;
    for (let i = 0; i < 20 && seen < 1; i++) { seen = (await killAgentsRunning(token)) ?? 0; if (!seen) await sleep(200); }
    assert.equal(seen, 1, "the query sees exactly the live node process carrying the token");
  } finally { kid.kill(); }
  let gone = 1;
  for (let i = 0; i < 20 && gone; i++) { gone = await killAgentsRunning(token); if (gone) await sleep(200); }
  assert.equal(gone, 0, "and sees it gone once it is killed");
}
console.log("start-retries selftest: ok");

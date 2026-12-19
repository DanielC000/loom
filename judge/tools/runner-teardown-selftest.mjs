#!/usr/bin/env node
// Drives the REAL runScenarios (a real shared daemon from the built dist) with planted scenarios, to pin how the runner wires the teardown retry:
// tier 0: the companion helpers read no ids from a daemon without the companion routes and fail loudly on a delete that does not succeed;
// tier 1 (no seam): a failed check, a thrown scenario and a scenario with no checks stay red and are never retried, a green one stays green, and no TEARDOWN-RETRY is printed;
// tier 2 (`reap` seam, one stuck engine injected after the planted scenario): the first attempt is red, exactly one isolated rerun is green and is counted, and the others are not retried;
// tier 3 (the injected reap ALWAYS reports a stuck engine): red again after exactly one retry, with no recursion.
// tier 4: a companion a shared scenario provisioned is deleted at its teardown, so a later restart of the shared daemon revives none;
// tier 5: a failed teardown is still counted, and only the scenarios after it get a fresh shared daemon (a green teardown keeps it).
// Needs packages/daemon/dist (the build), so it runs in the full-run slot after the build, with the reap selftest.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { S, runScenarios } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { companionIds, dropNewCompanions } from "../lib/teardown.mjs";
import { teardownRetries } from "../lib/teardown-retry.mjs";

delete process.env.JUDGE_DAEMON_CMD; // the retry is refused for a daemon under judgement; this selftest drives the built TS daemon
process.env.JUDGE_KEEP_FAILURES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rts-"));
const TIMEOUT_MS = 240000;

const plain = [
  S("rt-red-check", "a failed check", [], async (c) => { c.check("planted failing check", false, "planted"); }),
  S("rt-thrown", "a thrown scenario", [], async () => { throw new Error("planted throw"); }),
  S("rt-no-checks", "a scenario with no checks", [], async () => {}),
  S("rt-green", "a green scenario", [], async (c) => { c.check("planted passing check", true); }),
];

/** A reap that stops the scenario as the real one does, then reports one stuck engine while `armed()` says so; `calls` counts its invocations. */
const plantedReap = (armed, calls) => async (_readEvents, _from, stop) => {
  await stop();
  calls.n++;
  return calls.n <= 10 && armed() ? { late: [], stuck: [4242], detail: ["planted"] } : { late: [], stuck: [], detail: [] }; // a bound on the calls keeps a recursion bug an assertion, not a hang
};

async function run(scenarios, opts) {
  const logs = [];
  const results = await Promise.race([
    runScenarios(scenarios, { log: (m) => logs.push(m), ...opts }),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`runScenarios did not finish within ${TIMEOUT_MS}ms`)), TIMEOUT_MS).unref()),
  ]);
  return { results, logs, by: Object.fromEntries(results.map((r) => [r.id, r])), retryLines: logs.filter((l) => l.startsWith("TEARDOWN-RETRY")) };
}

// tier 0 (no daemon): the companion helpers on a daemon without the companion routes (the Rust one answers 404 with an error object) read no ids and do not throw
const fakeApi = (get, del = { status: 200 }) => ({ get: async () => get, del: async () => del });
for (const [label, get] of [["a 404 error object", { status: 404, json: { error: "no route" } }], ["a 200 non-array body", { status: 200, json: { configs: [] } }], ["a 200 empty body", { status: 200, json: null }], ["a 500 with a list body", { status: 500, json: [{ sessionId: "x" }] }]]) {
  assert.deepEqual(await companionIds(fakeApi(get)), [], `tier 0: ${label} yields no ids`);
  await dropNewCompanions(fakeApi(get), new Set());
}
assert.deepEqual(await companionIds(fakeApi({ status: 200, json: [{ sessionId: "a" }, { sessionId: "b" }] })), ["a", "b"], "tier 0: a 200 list yields its ids");
await assert.rejects(dropNewCompanions(fakeApi({ status: 200, json: [{ sessionId: "a" }] }, { status: 500 }), new Set()), /companion a could not be dropped \(status 500\)/, "tier 0: a delete that fails is an error");
await dropNewCompanions(fakeApi({ status: 200, json: [{ sessionId: "a" }] }, { status: 500 }), new Set(["a"])); // a companion that was there before is never touched

// tier 1
let n = teardownRetries();
const t1 = await run(plain, {});
assert.equal(t1.by["rt-red-check"].ok, false, "tier 1: a failed check stays red");
assert.equal(t1.by["rt-thrown"].ok, false, "tier 1: a thrown scenario stays red");
assert.match(t1.by["rt-thrown"].error, /planted throw/, "tier 1: with its own error");
assert.equal(t1.by["rt-no-checks"].ok, false, "tier 1: a scenario with no checks stays red");
assert.equal(t1.by["rt-green"].ok, true, "tier 1: a green scenario stays green");
for (const id of ["rt-red-check", "rt-thrown", "rt-no-checks", "rt-green"]) assert.equal(t1.by[id].retriedTeardown, undefined, `tier 1: ${id} was not retried`);
assert.deepEqual(t1.retryLines, [], "tier 1: no TEARDOWN-RETRY line");
assert.equal(teardownRetries(), n, "tier 1: no retry counted");

// tier 2: the planted teardown-only scenario gets one stuck engine on its FIRST attempt only
let armed = 0;
let ran = 0;
const planted = S("rt-teardown-only", "a scenario green until its reap", [], async (c) => { c.check("planted passing check", true); if (!ran++) armed = 1; });
const calls2 = { n: 0 };
n = teardownRetries();
const t2 = await run([...plain, planted], { reap: plantedReap(() => (armed ? (armed--, true) : false), calls2) });
assert.equal(t2.retryLines.length, 1, "tier 2: exactly one TEARDOWN-RETRY line");
assert.match(t2.retryLines[0], /^TEARDOWN-RETRY rt-teardown-only first failure: scenario left 1 fake engine.* -> green in isolation$/, "tier 2: green in isolation, naming the first failure");
assert.equal(t2.by["rt-teardown-only"].ok, true, "tier 2: the final result is green");
assert.match(t2.by["rt-teardown-only"].retriedTeardown, /scenario left 1 fake engine/, "tier 2: and keeps the first failure");
assert.equal(teardownRetries(), n + 1, "tier 2: one retry counted");
for (const id of ["rt-red-check", "rt-thrown", "rt-no-checks"]) assert.equal(t2.by[id].ok === false && t2.by[id].retriedTeardown === undefined, true, `tier 2: ${id} stays red and was not retried`);
assert.equal(t2.by["rt-green"].retriedTeardown, undefined, "tier 2: the green scenario was not retried");
assert.equal(t2.results.length, 5, "tier 2: one result per scenario");

// tier 3: the planted scenario's engine is stuck on every attempt
const calls3 = { n: 0 };
let always = false;
const leaking = S("rt-leak", "a scenario that always leaves an engine", [], async (c) => { c.check("planted passing check", true); always = true; });
n = teardownRetries();
const t3 = await run([leaking], { reap: plantedReap(() => always, calls3) });
assert.equal(t3.by["rt-leak"].ok, false, "tier 3: a leak that repeats stays red");
assert.equal(t3.retryLines.length, 1, "tier 3: exactly one retry line");
assert.match(t3.retryLines[0], /-> red again: scenario left 1 fake engine/, "tier 3: red again");
assert.equal(teardownRetries(), n + 1, "tier 3: one retry counted");
assert.equal(calls3.n, 2, "tier 3: the scenario ran twice and no more (the rerun does not retry)");

// tier 4: a companion a shared scenario provisioned is gone before the next scenario restarts the shared daemon, so the restart revives nothing of an earlier scenario
const provisioning = S("rt-provisions-a-companion", "a scenario that leaves a provisioned companion behind", [], async (c) => {
  const made = await c.api.post("/api/companion/provision", { name: c.uniq("comp") });
  c.eq("(setup) the companion was provisioned", made.status, 201);
  await waitFor(() => c.bootOf(made.json.sessionId), { what: "companion engine boot" });
});
const restarting = S("rt-restarts-the-shared-daemon", "a scenario that restarts the shared daemon", [], async (c) => {
  await c.daemon.restart();
  c.eq("no companion config of an earlier scenario survived to be revived by the boot", (await c.api.get("/api/companion/config")).json, []);
});
n = teardownRetries();
const t4 = await run([provisioning, restarting], {});
assert.equal(t4.by["rt-provisions-a-companion"].ok, true, "tier 4: the provisioning scenario is green");
assert.equal(t4.by["rt-restarts-the-shared-daemon"].ok, true, `tier 4: the restart finds no earlier companion (${t4.by["rt-restarts-the-shared-daemon"].error ?? t4.by["rt-restarts-the-shared-daemon"].checks.map((x) => x.detail)})`);
assert.deepEqual(t4.retryLines, [], "tier 4: no teardown retry");
assert.equal(teardownRetries(), n, "tier 4: none counted");

// tier 5: a scenario whose teardown fails still fails and is counted, but the NEXT scenario gets a fresh shared daemon; a green teardown keeps the daemon
const roots = {};
const rootOf = (id) => S(id, `records its daemon root (${id})`, [], async (c) => { (roots[id] ??= []).push(c.daemon.root); c.check("planted passing check", true); });
let stuckOnce = 0;
const failing = S("rt-teardown-fails", "a scenario green until its reap", [], async (c) => { if (!roots["rt-teardown-fails"]) stuckOnce = 1; (roots["rt-teardown-fails"] ??= []).push(c.daemon.root); c.check("planted passing check", true); });
n = teardownRetries();
const t5 = await run([rootOf("rt-before"), failing, rootOf("rt-after-1"), rootOf("rt-after-2")], { reap: plantedReap(() => (stuckOnce ? (stuckOnce--, true) : false), { n: 0 }) });
assert.equal(roots["rt-before"][0], roots["rt-teardown-fails"][0], "tier 5: a green teardown keeps the shared daemon");
assert.notEqual(roots["rt-after-1"][0], roots["rt-teardown-fails"][0], "tier 5: the scenario after a failed teardown gets a fresh shared daemon");
assert.equal(roots["rt-after-2"][0], roots["rt-after-1"][0], "tier 5: and the fresh one is shared again");
assert.equal(t5.retryLines.length, 1, "tier 5: the failed teardown is still reported as a TEARDOWN-RETRY");
assert.match(t5.retryLines[0], /^TEARDOWN-RETRY rt-teardown-fails /, "tier 5: for the scenario that caused it");
assert.equal(teardownRetries(), n + 1, "tier 5: and counted once");
assert.equal(t5.by["rt-after-1"].retriedTeardown, undefined, "tier 5: the scenarios after it are not retries");

fs.rmSync(process.env.JUDGE_KEEP_FAILURES_DIR, { recursive: true, force: true });
console.log("runner teardown selftest green");
process.exit(0);

// Hermetic unit test for src/lib/killNotice.ts — the words the owner reads after Kill all (card aae153f4).
//   node --experimental-strip-types packages/web/test/kill-notice.mjs
import assert from "node:assert/strict";
import { isUnanswered, killNotice } from "../src/lib/killNotice.ts";

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass++; console.log(`ok   ${name}`); } catch (e) { fail++; console.log(`FAIL ${name}\n     ${e.message.split("\n").slice(0, 4).join("\n     ")}`); }
};
const NOT_STOPPED = "Kill all does not stop managers, the Platform Lead or companions.";
const unread = (stopped) => killNotice({ answer: { stopped, incomplete: ["reading the session list failed: x"], listUnread: true } });
const incomplete = (stopped) => killNotice({ answer: { stopped, incomplete: ["retire of worker w1 failed: x"] } });

check("a complete kill states the daemon's count and is not a problem", () => {
  const n = killNotice({ answer: { stopped: 2 } });
  assert.equal(n.unfinished, false);
  assert.equal(n.text, `Kill all: stop sent to 2 workers. Orchestration is paused: nothing new starts until you press Resume. ${NOT_STOPPED}`);
  assert.deepEqual(n.details, []);
});

check("one and none are worded as such", () => {
  assert.match(killNotice({ answer: { stopped: 1 } }).text, /^Kill all: stop sent to 1 worker\. /);
  assert.match(killNotice({ answer: { stopped: 0 } }).text, /^Kill all: no running worker was found\. /);
});

check("an incomplete kill puts the action second and keeps the daemon's lines", () => {
  const n = incomplete(2);
  assert.equal(n.unfinished, true);
  assert.ok(n.text.startsWith("Kill all did not finish. Do this now: leave orchestration paused, stop any worker still shown as running, then press Kill all again. Press Resume or restart Loom only after a Kill all reports no problem."), n.text);
  assert.deepEqual(n.details, ["retire of worker w1 failed: x"]);
});

check("an unread session list has its own words, the action second", () => {
  const n = unread(2);
  assert.equal(n.unfinished, true);
  assert.ok(n.text.startsWith("Kill all could not read the session list. Do this now: leave orchestration paused and press Kill all again in a moment. Press Resume or restart Loom only after"), n.text);
});

for (const [kind, of] of [["did not finish", incomplete], ["list unread", unread]]) {
  for (const [stopped, sent] of [[0, "No stop is confirmed as sent."],[1, "Stop sent to 1 worker."], [2, "Stop sent to 2 workers."]]) {
    check(`${kind}, ${stopped}: only what was sent, may still run, no restart`, () => {
      const { text } = of(stopped);
      assert.ok(text.includes(sent), text);
      assert.match(text, /may still be running, or may start again after you press Resume\./i);
      assert.ok(text.includes("Press Resume or restart Loom only after a Kill all reports no problem."), text);
      assert.ok(text.endsWith(NOT_STOPPED), text);
      assert.doesNotMatch(text, /found no|none (was|is|were|are) |no worker (process )?(was |is )?running|it is running/i);
    });
  }
}

check("a failed request never reads as a kill that ran", () => {
  const n = killNotice({ error: "Internal Server Error" });
  assert.equal(n.unfinished, true);
  assert.ok(n.text.startsWith("Kill all may not have run."), n.text);
  assert.match(n.text, /may still be running, or may start again after you press Resume\./i);
  assert.ok(n.text.includes("Press Resume or restart Loom only after a Kill all reports no problem."), n.text);
  assert.deepEqual(n.details, ["Internal Server Error"]);
});

check("no answer at all says Loom may have stopped, and never forbids starting it", () => {
  const n = killNotice({ error: "Failed to fetch", unanswered: true });
  assert.equal(n.unfinished, true);
  assert.equal(n.text, "Loom did not answer and may have stopped. Kill all may not have run, and workers may still be running. If Loom is running, press Kill all again, and press Resume only after it reports no problem. If it has stopped, start it and press Kill all first, before anything else.");
  assert.deepEqual(n.details, ["Failed to fetch"]);
});

check("no answer is a rejected fetch or a proxy's 502/503/504, never an answered error", () => {
  assert.equal(isUnanswered(new TypeError("Failed to fetch")), true);
  for (const status of [502, 503, 504]) assert.equal(isUnanswered({ status }), true, String(status));
  for (const status of [401, 404, 429, 500, 501, 505]) assert.equal(isUnanswered({ status }), false, String(status));
  assert.equal(isUnanswered(new Error("x")), false);
});

console.log(`\n${pass} check(s) passed, ${fail} failed`);
if (fail) process.exit(1);

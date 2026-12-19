#!/usr/bin/env node
// Live control for the start retry: the first engine of a Ctx.session is killed from outside (the pid its own boot record names, never anything else) and the
// session must come up on one loud retry; a second kill must fail the start instead of retrying again.
process.env.JUDGE_SELFTEST = "1";
import assert from "node:assert/strict";
import { DaemonProcess } from "../lib/daemon.mjs";
import { Ctx } from "../lib/runner.mjs";
import { startRetries } from "../lib/start-retries.mjs";
import { setTimeout as sleep } from "node:timers/promises";

const daemon = await new DaemonProcess().start();
try {
  const ctx = new Ctx({ id: "start-retry-live-selftest" }, daemon, { updateGoldens: false });
  const agent = await ctx.agent((await ctx.project()).id);
  const killBoots = async (times) => {
    const seen = new Set(ctx.fakeEvents().filter((x) => x.ev === "boot").map((x) => x.t)); // boots by time: pids repeat
    let killed = 0;
    while (killed < times) {
      for (const e of ctx.fakeEvents().filter((x) => x.ev === "boot" && !seen.has(x.t))) { seen.add(e.t); killed++; try { process.kill(e.pid); } catch { /* already gone */ } }
      await sleep(50);
    }
  };
  const once = killBoots(1);
  const s = await ctx.session(agent.id);
  await once;
  assert.ok(s.row.reachedReadyAt, "the retried session is ready");
  assert.equal(startRetries(), 1, "exactly one loud retry");
  const twice = killBoots(2);
  await assert.rejects(() => ctx.session(agent.id), /killed from outside again on its retry/, "a second kill fails the start");
  await twice;
  assert.equal(startRetries(), 2, "the failed start still counted its one retry");
  console.log("start-retry live selftest: ok");
} finally {
  await daemon.stop();
}

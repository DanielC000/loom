#!/usr/bin/env node
// Reproduces a single-session start stall on one shared daemon: rounds of K concurrent plain sessions, each timed to its engine boot and to the daemon marking it ready.
// A session not ready within --limit ms is a stall: its fake-engine timeline and the daemon output are kept (see lib/failure-keep.mjs).
// usage: node judge/tools/session-stall-probe.mjs [--rounds 50] [--k 6] [--limit 20000]
import { DaemonProcess } from "../lib/daemon.mjs";
import { Api } from "../lib/client.mjs";
import { Ctx } from "../lib/runner.mjs";
import { keepFailure } from "../lib/failure-keep.mjs";
import { scrubOwnOutput } from "../lib/scrub.mjs";
import { startRetries } from "../lib/start-retries.mjs";
import { stopNewSessions } from "../lib/teardown.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { value: ["--rounds", "--k", "--limit"], bool: ["--ctx", "--graceful"], usage: "usage: node judge/tools/session-stall-probe.mjs [--rounds 50] [--k 6] [--limit 20000] [--ctx] [--graceful] [--help]" });

scrubOwnOutput();
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? Number(process.argv[i + 1]) : d; };
const rounds = arg("--rounds", 50), k = arg("--k", 6), limit = arg("--limit", 20000);
const viaCtx = process.argv.includes("--ctx"); // start through Ctx.session (settle before the post, one loud retry of an externally killed engine) instead of the raw REST start
const graceful =process.argv.includes("--graceful"); // control: teardown without pty.kill(), the call that forks node-pty's console-list agent
const [stopMode, stopTimeout] = graceful ? ["graceful", 60000] : ["hard", 20000];

const daemon = await new DaemonProcess().start();
const ctx = new Ctx({ id: "session-stall-probe" }, daemon, { updateGoldens: false });
const api = new Api(daemon);
const project = await ctx.project();
const agent = await ctx.agent(project.id);
const bootMs = [], readyMs = [];
let stalls = 0;
try {
  for (let r = 0; r < rounds; r++) {
    const before = new Set(((await api.get("/api/sessions")).json ?? []).map((s) => s.id));
    const t0 = Date.now();
    if (viaCtx) {
      await Promise.all(Array.from({ length: k }, async () => {
        const t = Date.now();
        try { await ctx.session(agent.id); readyMs.push(Date.now() - t); } catch (e) { stalls++; console.log(`STALL round=${r}: ${String(e.message).slice(0, 200)}`); }
      }));
      await stopNewSessions(api, before, stopTimeout, stopMode).catch((e) => console.log(`teardown: ${e.message}`));
      if (r % 10 === 9) console.log(`round ${r + 1}/${rounds}: sessions=${readyMs.length} stalls=${stalls} retries=${startRetries()}`);
      continue;
    }
    const started = await Promise.all(Array.from({ length: k }, async () => {
      const res = await api.post(`/api/agents/${agent.id}/sessions`, { role: "plain" });
      return { id: res.json?.id, t0: Date.now(), boot: null, ready: null };
    }));
    while (Date.now() - t0 < limit && started.some((s) => !s.ready)) {
      const rows = (await api.get("/api/sessions")).json ?? [];
      for (const s of started) {
        if (!s.boot && ctx.bootOf(s.id)) s.boot = Date.now() - s.t0;
        const row = rows.find((x) => x.id === s.id);
        if (!s.ready && row?.engineSessionId && row.reachedReadyAt) s.ready = Date.now() - s.t0;
      }
      await sleep(100);
    }
    for (const s of started) {
      if (s.boot !== null) bootMs.push(s.boot);
      if (s.ready !== null) readyMs.push(s.ready);
      if (s.ready === null) {
        stalls++;
        const file = keepFailure({ scenarioId: `probe-stall-${s.id.slice(0, 8)}`, error: `session ${s.id} boot=${s.boot} not ready after ${limit}ms (round ${r}, k=${k})`, daemon, events: ctx.fakeEvents() });
        console.log(`STALL round=${r} session=${s.id} boot=${s.boot} kept=${file}`);
      }
    }
    await stopNewSessions(api, before, stopTimeout, stopMode).catch((e) => console.log(`teardown: ${e.message}`));
    if (r % 10 === 9) console.log(`round ${r + 1}/${rounds}: sessions=${readyMs.length} stalls=${stalls} readyMax=${Math.max(...readyMs)}ms`);
  }
} catch (e) {
  console.log(`PROBE ABORTED: ${e.message}; daemon exited=${JSON.stringify(daemon.exited)}; stderr tail: ${daemon.stderrTail.slice(-1500)}; stdout tail: ${daemon.stdoutTail.slice(-1500)}`);
  console.log(`kept ${keepFailure({ scenarioId: "probe-aborted", error: e.message, daemon, events: ctx.fakeEvents().slice(-300) })}`);
  stalls = Math.max(stalls, 1);
} finally {
  await daemon.stop();
}
const q = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
console.log(`PROBE mode=${viaCtx ? "ctx" : "raw"} stop=${stopMode} retries=${startRetries()} rounds=${rounds} k=${k} sessions=${rounds * k} stalls=${stalls} boot p50=${q(bootMs, 0.5)} p99=${q(bootMs, 0.99)} max=${Math.max(...bootMs)} ready p50=${q(readyMs, 0.5)} p99=${q(readyMs, 0.99)} max=${Math.max(...readyMs)} (ms)`);
process.exit(stalls ? 1 : 0);

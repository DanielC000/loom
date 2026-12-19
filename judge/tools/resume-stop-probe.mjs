#!/usr/bin/env node
// Measures a hard stop's latency for fresh, explicitly resumed and restart-then-resumed fake engines on one shared daemon (card d5dcca75).
// Per session: ms from the stop POST until the daemon stops reporting it live, until the engine logs its own exit, and until its pid is gone.
// usage: node judge/tools/resume-stop-probe.mjs [--rounds 10] [--k 4] [--arms fresh,resumed,restart] [--limit 30000]
import { DaemonProcess } from "../lib/daemon.mjs";
import { Api } from "../lib/client.mjs";
import { Ctx } from "../lib/runner.mjs";
import { alive, settleKills } from "../lib/teardown.mjs";
import { scrubOwnOutput } from "../lib/scrub.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { value: ["--rounds", "--k", "--arms", "--limit"], bool: [], usage: "usage: node judge/tools/resume-stop-probe.mjs [--rounds 10] [--k 4] [--arms fresh,resumed,restart] [--limit 30000] [--help]" });
scrubOwnOutput();
const opt = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const rounds = Number(opt("--rounds", 10)), k = Number(opt("--k", 4)), limit = Number(opt("--limit", 30000));
const arms = opt("--arms", "fresh,resumed,restart").split(",");

const daemon = await new DaemonProcess().start();
const ctx = new Ctx({ id: "resume-stop-probe" }, daemon, { updateGoldens: false });
const api = new Api(daemon);
const project = await ctx.project();
const agent = await ctx.agent(project.id);
const samples = Object.fromEntries(arms.map((a) => [a, { state: [], exit: [], gone: [], slow: 0, mismatch: [] }]));

const rowsById = async () => new Map(((await api.get("/api/sessions")).json ?? []).map((s) => [s.id, s]));
const liveIds = async (ids) => { const rows = await rowsById(); return ids.filter((id) => rows.get(id)?.processState === "live"); };
const stopAll = async (ids, mode = "hard") => { for (const id of ids) await api.post(`/api/sessions/${id}/stop`, { mode }); };

async function waitStopped(ids) {
  for (const id of ids) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && (await liveIds([id])).length) await sleep(100);
  }
  await settleKills({ force: true });
}

/** Hard-stops `ids` together and returns per-session ms until not-live, engine-exit logged, pid gone (null: not within `limit`). */
async function timedStop(ids) {
  const pids = new Map(ids.map((id) => [id, ctx.bootOf(id).pid]));
  const t0 = Date.now();
  await stopAll(ids);
  const out = new Map(ids.map((id) => [id, { state: null, exit: null, gone: null }]));
  while (Date.now() - t0 < limit && [...out.values()].some((r) => r.state === null || r.exit === null || r.gone === null)) {
    const rows = await rowsById();
    const events = ctx.fakeEvents();
    for (const id of ids) {
      const r = out.get(id), now = Date.now() - t0;
      if (r.state === null && rows.get(id)?.processState !== "live") r.state = now;
      if (r.exit === null && events.some((e) => e.ev === "engine-exit" && e.pid === pids.get(id) && e.t >= t0)) r.exit = now;
      if (r.gone === null && !alive(pids.get(id))) r.gone = now;
    }
    await sleep(25);
  }
  return out;
}

const startK = async () => { const ids = []; for (let i = 0; i < k; i++) ids.push((await ctx.session(agent.id)).id); return ids; };
async function resumeAll(ids) {
  const before = new Map(ids.map((id) => [id, ctx.bootCount(id)]));
  for (const id of ids) {
    const r = await api.post(`/api/sessions/${id}/resume`, {});
    if (r.status !== 200 && r.status !== 201) throw new Error(`resume ${id} -> ${r.status}: ${String(r.text).slice(0, 200)}`);
  }
  for (const id of ids) await ctx.bootAfter(id, before.get(id));
}

/** Samples the rows against the engine pids for `ms`: the longest stretch a row read live with its engine gone, and one it read not-live with its engine alive. */
async function observe(ids, ms) {
  const pids = new Map(ids.map((id) => [id, ctx.bootOf(id).pid]));
  const worst = new Map(ids.map((id) => [id, { liveGone: 0, exitedAlive: 0, since: { liveGone: 0, exitedAlive: 0 } }]));
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const rows = await rowsById(), now = Date.now();
    for (const id of ids) {
      const w = worst.get(id), isLive = rows.get(id)?.processState === "live", isAlive = alive(pids.get(id));
      for (const [key, bad] of [["liveGone", isLive && !isAlive], ["exitedAlive", !isLive && isAlive]]) {
        if (!bad) { w.since[key] = 0; continue; }
        w.since[key] ||= now;
        w[key] = Math.max(w[key], now - w.since[key]);
      }
    }
    await sleep(25);
  }
  return worst;
}

/** `rapid`: resume the moment the daemon accepts it after a hard stop. `selfexit`: tell the resumed engine to exit at once. Both then watch rows against pids. */
async function mismatchArm(arm, ids) {
  const fresh = arm === "selfexit-fresh"; // control: the same self-exit on an engine that was never resumed
  if (!fresh) await stopAll(ids);
  const before = new Map(ids.map((id) => [id, ctx.bootCount(id)]));
  const refused = [];
  if (fresh) { /* no stop, no resume */ } else if (arm === "selfexit") await waitStopped(ids);
  else while ((await liveIds(ids)).length) await sleep(5); // a resume of a still-live session is a no-op: resume at the first moment the row reads not live
  for (const id of fresh ? [] : ids) {
    for (let attempt = 0; ; attempt++) {
      const res = await api.post(`/api/sessions/${id}/resume`, {});
      if (res.status === 200 || res.status === 201) break;
      refused.push(res.status);
      if (attempt > 200) throw new Error(`resume ${id} never accepted: ${res.status} ${String(res.text).slice(0, 160)}`);
      await sleep(25);
    }
  }
  if (!fresh) for (const id of ids) await ctx.bootAfter(id, before.get(id));
  const selfExits = arm.startsWith("selfexit");
  if (selfExits) for (const id of ids) await api.post(`/api/sessions/${id}/input`, { text: "FAKE:EXIT 0" });
  const worst = await observe(ids, selfExits ? 8000 : 4000);
  const rows = await rowsById();
  for (const id of ids) {
    const w = worst.get(id), end = rows.get(id)?.processState, pid = ctx.bootOf(id).pid;
    samples[arm].mismatch.push({ liveGoneMs: w.liveGone, exitedAliveMs: w.exitedAlive, endState: end, endAlive: alive(pid), refused: refused.length });
  }
}

try {
  for (let r = 0; r < rounds; r++) {
    for (const arm of arms) {
      const ids = await startK();
      if (arm === "rapid" || arm.startsWith("selfexit")) { await mismatchArm(arm, ids); await stopAll(ids); await waitStopped(ids); continue; }
      if (arm === "resumed") { await stopAll(ids); await waitStopped(ids); await resumeAll(ids); }
      if (arm === "restart") { await daemon.restart(); await waitStopped(ids); await resumeAll(ids); }
      const res = await timedStop(ids);
      for (const v of res.values()) {
        const s = samples[arm];
        for (const key of ["state", "exit", "gone"]) if (v[key] !== null) s[key].push(v[key]);
        if (v.state === null || v.gone === null) s.slow++;
      }
      await waitStopped(ids);
    }
    console.log(`round ${r + 1}/${rounds} ${arms.map((a) => `${a}: state max ${Math.max(0, ...samples[a].state)} gone max ${Math.max(0, ...samples[a].gone)} unsettled ${samples[a].slow}`).join(" | ")}`);
  }
} catch (e) {
  console.log(`PROBE ABORTED: ${e.stack ?? e.message}`);
  const stuck = /new engine boot of ([0-9a-f-]{36})/.exec(e.message)?.[1];
  if (stuck) {
    console.log(`row of ${stuck}: ${JSON.stringify((await rowsById()).get(stuck), ["processState", "status", "lastError", "resumability", "engineSessionId"])}`);
    console.log(`daemon lines naming it:\n${String(daemon.stdoutAll).split("\n").filter((l) => l.includes(stuck)).slice(-25).join("\n")}`);
  }
  process.exitCode = 1;
} finally {
  await daemon.stop();
}
const q = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : "-");
for (const arm of arms) {
  const s = samples[arm];
  if (s.mismatch.length) {
    const m = s.mismatch;
    console.log(`PROBE arm=${arm} n=${m.length} row-live-engine-gone max ${Math.max(...m.map((x) => x.liveGoneMs))}ms | row-not-live-engine-alive max ${Math.max(...m.map((x) => x.exitedAliveMs))}ms | end rows ${JSON.stringify(Object.fromEntries([...new Set(m.map((x) => x.endState))].map((st) => [st, m.filter((x) => x.endState === st).length])))} | end engine alive ${m.filter((x) => x.endAlive).length} | resume refusals ${m.reduce((a, x) => a + x.refused, 0)}`);
    continue;
  }
  console.log(`PROBE arm=${arm} n=${s.state.length} unsettled=${s.slow} | state ms p50=${q(s.state, 0.5)} p90=${q(s.state, 0.9)} max=${q(s.state, 1)} | exit p50=${q(s.exit, 0.5)} max=${q(s.exit, 1)} | pid gone p50=${q(s.gone, 0.5)} p90=${q(s.gone, 0.9)} max=${q(s.gone, 1)}`);
}

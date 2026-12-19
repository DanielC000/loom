#!/usr/bin/env node
// Runs the session-lifecycle sequence (the same driver, model and invariants as scenarios/seq-sessions.mjs) against an
// in-memory stand-in for the daemon, over a range of seeds, and reports how many seeds run every command kind and hold
// every invariant. It answers "does the scenario depend on picking lucky seeds?" without booting anything.
//   node judge/tools/seq-sessions-sim.mjs [firstSeed] [count]      (default 20261100, 1000)
import { lifecycle } from "../scenarios/seq-sessions.mjs";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { positional: true, usage: "usage: node judge/tools/seq-sessions-sim.mjs [firstSeed] [count] [--help]" });

const CAP = 3;

function fakeDaemon() {
  let n = 0;
  const id = () => `${(++n).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
  const workers = new Map(); // id -> { taskId, live, pid }
  const plains = new Map(); // id -> { live, pid, engineId }
  const cache = new Map(); // task -> worker id
  const placeholders = new Map(); // opId -> taskId
  let pid = 1000;
  const liveWorkers = () => [...workers].filter(([, w]) => w.live);
  const boots = new Map();
  const boot = (sid, engineId) => { boots.set(sid, { pid: ++pid, argv: ["--resume", engineId] }); };
  const orch = {
    async call(tool, args) {
      if (tool === "worker_list") {
        return { data: [...workers].map(([wid, w]) => ({ workerSessionId: wid, taskId: w.taskId, processState: w.live ? "live" : "dangling" })).concat([...placeholders].map(([op, taskId]) => ({ workerSessionId: undefined, taskId, processState: "cap-queued", opId: op }))) };
      }
      if (tool === "worker_spawn") {
        const held = liveWorkers().find(([, w]) => w.taskId === args.taskId);
        if (held) return { data: cache.get(args.taskId) === held[0] ? { workerSessionId: held[0], reused: true } : { error: `worker_spawn taskId '${args.taskId}' already has a live worker (${held[0]}); stop or recycle it before re-spawning` } };
        if (liveWorkers().length >= CAP) { const opId = id(); placeholders.set(opId, args.taskId); return { data: { error: `concurrency cap reached (${CAP})`, capQueued: { opId, taskId: args.taskId } } }; }
        const wid = id();
        workers.set(wid, { taskId: args.taskId, live: true });
        boot(wid, wid);
        cache.set(args.taskId, wid);
        return { data: { workerSessionId: wid, capacity: { cap: CAP, live: liveWorkers().length } } };
      }
      if (tool === "worker_stop") {
        if (args.opId) { placeholders.delete(args.opId); return { data: { withdrawn: true } }; }
        workers.get(args.workerSessionId).live = false;
        return { data: { stopped: true } };
      }
      if (tool === "worker_recycle") {
        const w = workers.get(args.workerSessionId);
        w.live = false;
        const wid = id();
        workers.set(wid, { taskId: w.taskId, live: true });
        boot(wid, wid);
        return { data: { newWorkerSessionId: wid } };
      }
      throw new Error(`fake daemon: ${tool}`);
    },
  };
  const sessionRows = () => [...plains].map(([sid, s]) => ({ id: sid, processState: s.live ? "live" : "exited", busy: false, engineSessionId: s.engineId }));
  const c = {
    checks: [],
    check(label, ok, detail) { this.checks.push({ label, ok: !!ok, detail }); },
    async manager() { return { p: { id: "p" }, orch }; },
    async agent() { return { id: id() }; },
    api: {
      async post(path) {
        let m;
        if (/\/tasks$/.test(path)) return { json: { id: id() } };
        if ((m = /\/api\/sessions\/(.+)\/stop$/.exec(path))) { const s = plains.get(m[1]) ?? workers.get(m[1]); s.live = false; return { status: 200 }; }
        if ((m = /\/api\/sessions\/(.+)\/resume$/.exec(path))) {
          const s = plains.get(m[1]) ?? workers.get(m[1]);
          if (!s.live) { s.live = true; boot(m[1], s.engineId ?? m[1]); }
          return { status: 200, json: { id: m[1] }, text: "" };
        }
        if ((m = /\/api\/sessions\/(.+)\/fork$/.exec(path))) { const sid = id(); plains.set(sid, { live: true, engineId: `e-${sid}` }); boot(sid, `e-${sid}`); return { status: 200, json: { id: sid }, text: "" }; }
        throw new Error(`fake daemon: POST ${path}`);
      },
      async get() { return { json: sessionRows() }; },
    },
    async session() { const sid = id(); plains.set(sid, { live: true, engineId: `e-${sid}` }); boot(sid, `e-${sid}`); return { id: sid, row: { engineSessionId: `e-${sid}` } }; },
    bootOf: (sid) => boots.get(sid),
    async idle() {},
    async sessionRow(sid) { return sessionRows().find((r) => r.id === sid) ?? { id: sid, processState: workers.get(sid)?.live ? "live" : "exited", busy: false, engineSessionId: sid }; },
  };
  // a pid is alive while the session that booted last with it is live
  const alive = (p) => { for (const [sid, b] of boots) if (b.pid === p) return !!(plains.get(sid)?.live ?? workers.get(sid)?.live); return false; };
  return { c, alive };
}

const first = Number(process.argv[2] ?? 20261100);
const count = Number(process.argv[3] ?? 1000);
let covered = 0;
let broken = 0;
const missing = new Map();
for (let seed = first; seed < first + count; seed++) {
  const { c, alive } = fakeDaemon();
  await lifecycle(seed, c, { alive, reused: () => false });
  const bad = c.checks.filter((x) => !x.ok);
  const floor = bad.find((x) => / ran \d+ commands covering all /.test(x.label));
  if (!bad.length) covered++;
  else if (floor && bad.length === 1) for (const k of /never ran: ([^;]*);/.exec(floor.detail)?.[1].split(", ") ?? []) missing.set(k, (missing.get(k) ?? 0) + 1);
  else broken++;
}
console.log(`seeds ${first}..${first + count - 1}: ${covered}/${count} run every command kind and hold every invariant; ${broken} broke an invariant${missing.size ? `; kinds missed by the rest: ${[...missing].map(([k, v]) => `${k} x${v}`).join(", ")}` : ""}`);
process.exit(covered === count ? 0 : 1);

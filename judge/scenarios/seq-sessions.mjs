// Seeded state-machine sequences over the session lifecycle: worker spawn (free task, held task, at the cap) / stop /
// recycle / resume under a manager, and plain-session start / stop / resume / fork. The model knows which sessions should
// be live; after every command the daemon's own views (worker_list, /api/sessions) and the real engine processes must
// agree with it. The driver runs 16 commands and keeps going (up to 48) until every command kind has run; a seed that
// still misses one fails (judge/tools/seq-sessions-sim.mjs measures how often that could happen).
import { waitFor } from "../lib/client.mjs";
import { Run, rng, seedsFor } from "../lib/sequence.mjs";
import { own } from "../lib/runner.mjs";
import { reuseVerdicts } from "../lib/teardown.mjs";

const SEEDS = [20261111, 20261115];
const STEPS = 16;
const CAP_STEPS = 48;
const WORKER_CAP = 3;
const PLAIN_CAP = 2;
const KINDS = ["spawn", "spawn-held", "spawn-claimed", "spawn-cap", "stop", "recycle", "resume-worker", "start-plain", "stop-plain", "resume-plain", "resume-live", "fork"];

const realAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

export async function lifecycle(seed, c, { alive = realAlive, reused = (pid) => c.pidReused(pid) } = {}) {
  const run = new Run(c, "seq-session-lifecycle", "sessions", seed);
  const g = rng(seed);
  const mgr = await c.manager();
  const plainAgent = await c.agent(mgr.p.id, "plain");
  const workerAgent = await c.agent(mgr.p.id, "wrk");
  const tasks = [];
  for (let i = 0; i < 4; i++) tasks.push((await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: `feat(judge): seq ${i}`, body: "judge body" })).json.id);
  const cached = new Map(); // task -> the worker worker_spawn last answered for it (the daemon's spawn cache, 10-minute window)
  const workers = new Map(); // id -> { task, live, stopped }
  const plains = new Map(); // id -> { live, engineId }
  const name = (id) => id.slice(0, 6);
  const liveWorkers = () => [...workers].filter(([, w]) => w.live);
  const livePlains = () => [...plains].filter(([, s]) => s.live);
  const taskLive = (t) => liveWorkers().find(([, w]) => w.task === t)?.[0];
  const freeTasks = () => tasks.filter((t) => !taskLive(t));
  const pidOf = (id) => c.bootOf(id)?.pid;
  const fleet = async () => (await mgr.orch.call("worker_list", {})).data;

  const settle = async (what) => {
    const want = async (id, live) => {
      const pid = pidOf(id);
      if (pid === undefined) return false;
      return live ? alive(pid) && !(await reused(pid)) : !alive(pid) || reused(pid);
    };
    const allWant = async () => (await Promise.all([...workers, ...plains].map(([id, s]) => want(id, s.live)))).every(Boolean);
    const verdictOf = (pid) => { const v = reuseVerdicts().filter((x) => x.pid === pid).at(-1); return v ? `reused=${v.reused},cmd=${v.cmd}` : "no-verdict"; };
    const ok = await waitFor(allWant, { what, timeoutMs: 90000 }).then(() => true, () => false);
    const rows = ok ? [] : (await c.api.get("/api/sessions")).json;
    run.inv("every session's engine process is alive exactly when the model says it is live", ok, [...workers, ...plains].map(([id, s]) => `${name(id)}:model=${s.live},proc=${pidOf(id) ? alive(pidOf(id)) : "none"},pid=${pidOf(id)},state=${rows.find((r) => r.id === id)?.processState},${verdictOf(pidOf(id))}`));
    return ok;
  };
  const settleAll = async () => { for (const [, s] of [...workers, ...plains]) s.live = false; await settle("every engine of the run stopped"); };
  const born = async (id) => {
    await waitFor(() => c.bootOf(id), { what: `engine of ${name(id)} booted` });
    await c.idle(id);
  };
  const chasingCap = () => !run.kinds.has("spawn-cap");
  const spawnArgs = (t) => ({ agentId: workerAgent.id, taskId: t, kickoffPrompt: "judge kickoff" });

  const cmds = {
    spawn: {
      w: () => (chasingCap() ? 12 : 3), when: () => freeTasks().length > 0 && liveWorkers().length < WORKER_CAP,
      run: async () => {
        const t = g.pick(freeTasks());
        run.step(`task ${tasks.indexOf(t)}`);
        const r = (await mgr.orch.call("worker_spawn", spawnArgs(t))).data;
        run.inv("a spawn on a free task starts a new worker", typeof r.workerSessionId === "string" && !workers.has(r.workerSessionId) && !r.reused, r);
        if (typeof r.workerSessionId !== "string") return;
        workers.set(r.workerSessionId, { task: t, live: true, stopped: false });
        cached.set(t, r.workerSessionId);
        await born(r.workerSessionId);
        run.inv("the spawn reports the live worker count against the cap", r.capacity?.cap === WORKER_CAP && r.capacity.live === liveWorkers().length, r.capacity);
      },
    },
    "spawn-held": {
      w: () => (chasingCap() ? 1 : 2), when: () => liveWorkers().some(([id, w]) => cached.get(w.task) === id),
      run: async () => {
        const [holder, w] = g.pick(liveWorkers().filter(([id, x]) => cached.get(x.task) === id));
        run.step(`task ${tasks.indexOf(w.task)} (live worker ${name(holder)} answered the first spawn)`);
        const r = (await mgr.orch.call("worker_spawn", spawnArgs(w.task))).data;
        run.inv("a repeat spawn on a task whose live worker was the last spawn's answer returns that worker flagged reused and starts nothing", r.workerSessionId === holder && r.reused === true, r);
      },
    },
    "spawn-claimed": {
      w: () => (chasingCap() ? 1 : 2), when: () => liveWorkers().some(([id, w]) => cached.get(w.task) !== id),
      run: async () => {
        const [holder, w] = g.pick(liveWorkers().filter(([id, x]) => cached.get(x.task) !== id));
        run.step(`task ${tasks.indexOf(w.task)} (live worker ${name(holder)} is not the cached spawn)`);
        const r = (await mgr.orch.call("worker_spawn", spawnArgs(w.task))).data;
        run.inv("a spawn on a task whose live worker is not the cached spawn is refused naming that worker, and starts nothing", r.workerSessionId === undefined && String(r.error).includes(`already has a live worker (${holder})`), r);
      },
    },
    "spawn-cap": {
      w: 4, when: () => liveWorkers().length === WORKER_CAP && freeTasks().length > 0,
      run: async () => {
        const t = g.pick(freeTasks());
        run.step(`task ${tasks.indexOf(t)} with ${WORKER_CAP} workers live`);
        const r = (await mgr.orch.call("worker_spawn", spawnArgs(t))).data;
        run.inv("a spawn at the cap is refused naming the cap and records a cap-queued intent", r.error === `concurrency cap reached (${WORKER_CAP})` && typeof r.capQueued?.opId === "string" && r.capQueued.taskId === t && r.workerSessionId === undefined, r);
        if (typeof r.capQueued?.opId !== "string") return;
        const placeholder = async () => (await fleet()).filter((row) => row.taskId === t && row.processState !== "live" && !workers.has(row.workerSessionId ?? ""));
        run.inv("the queued intent shows in worker_list as a placeholder row", (await placeholder()).length > 0, await fleet());
        const w = (await mgr.orch.call("worker_stop", { opId: r.capQueued.opId })).data;
        run.inv("the intent is withdrawn with worker_stop by op id", !w?.error, w);
        run.inv("and no placeholder row is left", (await placeholder()).length === 0, await fleet());
      },
    },
    stop: {
      w: () => (chasingCap() ? 1 : 3), when: () => liveWorkers().length > 0,
      run: async () => {
        const [id, w] = g.pick(liveWorkers());
        run.step(`worker ${name(id)}`);
        const r = (await mgr.orch.call("worker_stop", { workerSessionId: id })).data;
        run.inv("worker_stop acknowledges a live worker", r.stopped === true, r);
        w.live = false; w.stopped = true;
      },
    },
    recycle: {
      w: () => (chasingCap() ? 1 : 2), when: () => liveWorkers().length > 0,
      run: async () => {
        const [id, w] = g.pick(liveWorkers());
        run.step(`worker ${name(id)}`);
        const r = (await mgr.orch.call("worker_recycle", { workerSessionId: id, handoffSummary: "carry on" })).data;
        const next = r.newWorkerSessionId ?? r.workerSessionId ?? r.newSessionId;
        run.inv("recycling a live worker answers with a successor id that is a new session", typeof next === "string" && next !== id && !workers.has(next), r);
        if (typeof next !== "string") return;
        w.live = false;
        workers.set(next, { task: w.task, live: true, stopped: false });
        await born(next);
      },
    },
    "resume-worker": {
      w: 3, when: () => [...workers].some(([, w]) => w.stopped && !w.live && !taskLive(w.task)) && liveWorkers().length < WORKER_CAP,
      run: async () => {
        const [id, w] = g.pick([...workers].filter(([, x]) => x.stopped && !x.live && !taskLive(x.task)));
        run.step(`stopped worker ${name(id)}`);
        const before = pidOf(id);
        const r = await c.api.post(`/api/sessions/${id}/resume`, {});
        run.inv("a stopped worker on a free task resumes", r.status === 200 && r.json?.id === id, `${r.status} ${r.text.slice(0, 200)}`);
        w.live = true;
        await waitFor(() => pidOf(id) !== before, { what: `engine of ${name(id)} relaunched` });
        await c.idle(id);
      },
    },
    "start-plain": {
      w: 2, when: () => livePlains().length < PLAIN_CAP,
      run: async () => {
        run.step("a fresh session");
        const s = await c.session(plainAgent.id);
        plains.set(s.id, { live: true, engineId: s.row.engineSessionId });
        run.inv("a fresh session reports an engine id", typeof s.row.engineSessionId === "string", s.row);
      },
    },
    "stop-plain": {
      w: 2, when: () => livePlains().length > 0,
      run: async () => {
        const [id, s] = g.pick(livePlains());
        run.step(name(id));
        run.inv("a graceful stop is accepted", (await c.api.post(`/api/sessions/${id}/stop`, {})).status === 200, "status");
        s.live = false;
      },
    },
    "resume-plain": {
      w: 2, when: () => [...plains].some(([, s]) => !s.live) && livePlains().length < PLAIN_CAP,
      run: async () => {
        const [id, s] = g.pick([...plains].filter(([, x]) => !x.live));
        run.step(name(id));
        const before = pidOf(id);
        const r = await c.api.post(`/api/sessions/${id}/resume`, {});
        run.inv("a stopped session resumes", r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
        s.live = true;
        await waitFor(() => pidOf(id) !== before, { what: `engine of ${name(id)} relaunched` });
        await waitFor(async () => (await c.sessionRow(id))?.processState === "live", { what: `${name(id)} live again` });
        const boot = c.bootOf(id);
        run.inv("the relaunch carries --resume with the original engine id", boot.argv[boot.argv.indexOf("--resume") + 1] === s.engineId, boot.argv);
      },
    },
    "resume-live": {
      w: 1, when: () => livePlains().length > 0,
      run: async () => {
        const [id] = g.pick(livePlains());
        run.step(`the already-live ${name(id)}`);
        const before = pidOf(id);
        const r = await c.api.post(`/api/sessions/${id}/resume`, {});
        run.inv("resuming a live session is accepted and starts no second engine", r.status === 200 && pidOf(id) === before, `${r.status} pid ${before}->${pidOf(id)}`);
      },
    },
    fork: {
      w: 2, when: () => livePlains().length > 0 && livePlains().length < PLAIN_CAP,
      run: async () => {
        const [id, s] = g.pick(livePlains());
        run.step(name(id));
        await waitFor(async () => (await c.sessionRow(id))?.busy === false, { what: `${name(id)} idle` });
        const r = await c.api.post(`/api/sessions/${id}/fork`, {});
        run.inv("forking an idle live session starts a new session and leaves the source live", r.status === 200 && r.json?.id !== id && typeof r.json?.id === "string", `${r.status} ${r.text.slice(0, 200)}`);
        if (typeof r.json?.id !== "string") return;
        plains.set(r.json.id, { live: true, engineId: null });
        await waitFor(() => c.bootOf(r.json.id), { what: "fork engine booted" });
        await waitFor(async () => (await c.sessionRow(r.json.id))?.engineSessionId, { what: "fork engine id captured" });
        plains.get(r.json.id).engineId = (await c.sessionRow(r.json.id)).engineSessionId;
        run.inv("the fork has its own engine id", plains.get(r.json.id).engineId !== s.engineId, null);
      },
    },
  };

  const check = async () => {
    if (!(await settle("engines match the model"))) return;
    const liveNow = async () => (await fleet()).filter((w) => w.processState === "live");
    const sameAsModel = async () => JSON.stringify((await liveNow()).map((w) => w.workerSessionId).sort()) === JSON.stringify(liveWorkers().map(([id]) => id).sort());
    const converged = await waitFor(sameAsModel, { what: "worker_list matches the model", timeoutMs: 20000 }).then(() => true, () => false);
    const liveList = await liveNow();
    run.inv("worker_list shows exactly the model's live workers once the engines have settled", converged, { got: liveList.map((w) => name(w.workerSessionId)), want: liveWorkers().map(([id]) => name(id)) });
    const perTask = new Map();
    for (const w of liveList) perTask.set(w.taskId, (perTask.get(w.taskId) ?? 0) + 1);
    run.inv("at most one live worker per task", [...perTask.values()].every((n) => n <= 1), [...perTask]);
    run.inv("live workers never exceed the cap", liveList.length <= WORKER_CAP, liveList.length);
    const plainLive = async () => ((await c.api.get("/api/sessions")).json).filter((r) => r.processState === "live" && plains.has(r.id)).map((r) => r.id).sort();
    await waitFor(async () => JSON.stringify(await plainLive()) === JSON.stringify(livePlains().map(([id]) => id).sort()), { what: "/api/sessions matches the model", timeoutMs: 20000 }).catch(() => {});
    const rows = (await c.api.get("/api/sessions")).json;
    const livePlain = rows.filter((r) => r.processState === "live" && plains.has(r.id)).map((r) => r.id).sort();
    run.inv("/api/sessions reports exactly the model's live plain sessions as live", JSON.stringify(livePlain) === JSON.stringify(livePlains().map(([id]) => id).sort()), { got: livePlain.map(name), want: livePlains().map(([id]) => name(id)) });
    run.inv("the stopped plain sessions are not live", [...plains].filter(([, s]) => !s.live).every(([id]) => rows.find((r) => r.id === id)?.processState !== "live"), null);
    const ids = rows.map((r) => r.id);
    run.inv("session ids are unique", new Set(ids).size === ids.length, ids);
  };

  await check();
  await run.drive(g, cmds, STEPS, check, { cap: CAP_STEPS, boost: 30 });
  run.finish(KINDS, STEPS);
  for (const [id] of [...liveWorkers(), ...livePlains()]) await c.api.post(`/api/sessions/${id}/stop`, {});
  await settleAll();
}

export default [
  own("seq-session-lifecycle", `seeded random session lifecycle sequences (seeds ${SEEDS.join(",")}, ${STEPS}-${CAP_STEPS} commands each, every command kind per seed): worker spawn (free, held, at the cap)/stop/recycle/resume and plain start/stop/resume/fork keep one live worker per task, the cap, and engine processes in step with the model`, ["worker_spawn", "worker_stop", "worker_recycle", "worker_list", "POST /api/sessions/:id/resume", "POST /api/sessions/:id/fork", "POST /api/sessions/:id/stop"], async (c) => {
    for (const seed of seedsFor(SEEDS)) await lifecycle(seed, c);
  }),

  own("seq-finding-resume-ignores-the-task-holder", "resuming a stopped worker whose task already has another live worker is refused with a 409 naming that worker and leaves exactly one live worker on the task, as worker_spawn and worker_recycle do (findings F1, fixed upstream by 5c9b9182b, record 936dd348)", ["POST /api/sessions/:id/resume", "worker_spawn", "worker_list"], async (c) => {
    const mgr = await c.manager();
    const first = await c.worker(mgr);
    await c.idle(first.id);
    await mgr.orch.call("worker_stop", { workerSessionId: first.id });
    await waitFor(async () => (await mgr.orch.call("worker_list", {})).data.every((w) => w.processState !== "live"), { what: "the first worker stopped", timeoutMs: 40000 });
    const second = (await mgr.orch.call("worker_spawn", { agentId: first.agent.id, taskId: first.task.id, kickoffPrompt: "second" })).data;
    await c.idle(second.workerSessionId);
    const livePerTask = async () => (await mgr.orch.call("worker_list", {})).data.filter((w) => w.processState === "live" && w.taskId === first.task.id).map((w) => w.workerSessionId);
    c.eq("before the resume the second worker is the only live one on the task", await livePerTask(), [second.workerSessionId]);
    const res = await c.api.post(`/api/sessions/${first.id}/resume`, {});
    c.status("the stopped worker is refused while the task is held", res, 409);
    c.eq("the refusal names the live worker on the task and advises stopping or recycling it", String(res.json?.error).startsWith(`cannot resume this worker: its task already has a live worker (${second.workerSessionId}); stop or recycle it before resuming`), true);
    c.eq("the first worker stays stopped and the second is still the only live one on the task", [(await mgr.orch.call("worker_list", {})).data.find((w) => w.workerSessionId === first.id)?.processState !== "live", await livePerTask()], [true, [second.workerSessionId]]);
  }),
];

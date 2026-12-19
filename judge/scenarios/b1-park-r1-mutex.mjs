// B1 park round 1, section G of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference sessions/service.ts claimTaskWorktreeRefusalDetail and recycleWorker):
// a PARKED worker still owns its task: worker_spawn on that task and worker_recycle of the parked worker are refused naming it, and a stopped worker owns nothing.
// NOT covered (B2): the TS test's excludeSessionId check (the parked worker's own recycle is not blocked by its own park): worker_recycle refuses a parked worker before it reaches the claim predicate, so no black-box call passes the exclusion; the Rust unit test owns it.
import { waitFor } from "../lib/client.mjs";
import { parkAndWait, rowOf, stateOf, stopAndWait } from "../lib/park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const errorOf = (r) => r.data?.error ?? (r.isError ? JSON.stringify(r.data) : "");
const spawn = (mgr, args) => mgr.orch.call("worker_spawn", { kickoffPrompt: "judge kickoff", ...args });
const sessionsOfTask = async (c, taskId) => (await c.api.get("/api/sessions")).json.filter((s) => s.taskId === taskId).length;

export default [
  S("a-parked-worker-still-owns-its-task-so-a-spawn-on-it-and-a-recycle-of-it-are-refused-naming-it-while-a-stopped-worker-owns-nothing", "while a worker is parked, worker_spawn on its task is refused naming the parked worker and telling to unpark or stop it, worker_recycle of the parked worker is refused the same way, neither creates a session or changes the worker, and once the worker is stopped the same spawn is accepted", ["worker_park", "worker_spawn", "worker_recycle", "worker_stop", "worker_list"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("mx"), { config: { orchestration: { maxConcurrentWorkers: 4 } } }));
    const w = await idleWorker(c, mgr, "feat(judge): parked task owner");
    const live = await spawn(mgr, { agentId: w.agent.id, taskId: w.task.id.slice(0, 8) });
    c.eq("(control) before the park a spawn on the task is refused by the live worker", errorOf(live), `worker_spawn taskId '${w.task.id}' already has a live worker (${w.id}); stop or recycle it before re-spawning`);
    const parked = await parkAndWait(c, mgr, w);
    c.check("(setup) the worker is parked", parked.data?.parked === true && (await rowOf(mgr, w.id))?.parked === true);
    const state = await stateOf(c, mgr, w.id);
    const sessions = await sessionsOfTask(c, w.task.id);

    const s = await spawn(mgr, { agentId: w.agent.id, taskId: w.task.id.slice(0, 8) });
    c.eq("a spawn on the parked worker's task is refused, naming the parked worker and the two ways out", errorOf(s), `worker_spawn taskId '${w.task.id}' has a PARKED worker (${w.id}); worker_unpark or worker_stop it first`);
    const rec = await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "carry on" });
    c.eq("a recycle of the parked worker is refused, naming worker_unpark and worker_stop", errorOf(rec), "worker_recycle: this worker is PARKED; worker_unpark it first (or worker_stop it), then recycle");
    c.eq("neither call created a session or changed the parked worker", [await sessionsOfTask(c, w.task.id), await stateOf(c, mgr, w.id)], [sessions, state]);

    await mgr.orch.call("worker_unpark", { workerSessionId: w.id });
    await waitFor(async () => (await rowOf(mgr, w.id))?.processState === "live", { what: "the unparked worker live", timeoutMs: 30000 }).catch(() => null);
    await stopAndWait(c, mgr, w);
    const after = await spawn(mgr, { agentId: w.agent.id, taskId: w.task.id.slice(0, 8) });
    c.check("(control) once the worker is stopped the same spawn is accepted and creates a worker", !after.isError && typeof after.data?.workerSessionId === "string" && after.data.workerSessionId !== w.id, JSON.stringify(after.data).slice(0, 300));
  }),
];

// B1 MCP round 2: id lookups that miss (TS tests worker-notfound-didyoumean, worker-write-notfound-didyoumean, project-task-id-prefix).
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { occurrencesOf } from "../lib/notes.mjs";
import { lead } from "../lib/surfaces.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const UNKNOWN = "00000000-0000-4000-8000-0000000000aa";

export default [
  S("mcp-worker-lookups-that-miss-hint-at-the-right-id-and-never-leak-another-manager", "worker_status, worker_transcript, worker_report_get and the write tools answer an unknown id with 'no such worker session', a task id or its 8-character prefix with a did-you-mean naming the worker, another manager's worker with exactly 'not your worker', another manager's task id with no hint, and never reach the service for a miss", ["worker_status", "worker_transcript", "worker_report_get", "worker_message", "worker_stop"], async (c) => {
    const mine = await c.manager();
    const other = await c.manager();
    const w = await c.worker(mine, { title: "feat(judge): hinted worker" });
    const foreign = await c.worker(other, { title: "feat(judge): foreign worker" });
    const call = async (tool, args) => (await mine.orch.call(tool, args)).data;
    const noSuch = (id) => `no such worker session '${id}'`;
    const hint = (e) => errOf(e).includes(`did you mean worker '${w.id}'`);

    for (const tool of ["worker_status", "worker_transcript", "worker_report_get"]) {
      const unknown = await call(tool, { workerSessionId: UNKNOWN });
      c.eq(`${tool}: an unknown id is 'no such worker session', not 'not your worker'`, errOf(unknown), noSuch(UNKNOWN));
      const byTask = await call(tool, { workerSessionId: w.task.id });
      c.check(`${tool}: the worker's task id gets a did-you-mean naming the worker and the id`, hint(byTask) && errOf(byTask).includes(w.task.id), JSON.stringify(byTask).slice(0, 300));
      const byPrefix = await call(tool, { workerSessionId: w.task.id.slice(0, 8) });
      c.check(`${tool}: an 8-character prefix of the task id gets the same hint`, hint(byPrefix), JSON.stringify(byPrefix).slice(0, 300));
      const byForeignTask = await call(tool, { workerSessionId: foreign.task.id });
      c.eq(`${tool}: another manager's worker's task id is a plain miss with no hint`, errOf(byForeignTask), noSuch(foreign.task.id));
      c.check(`${tool}: and the miss names nothing of the other worker`, !JSON.stringify(byForeignTask).includes(foreign.id), JSON.stringify(byForeignTask));
      const foreignSession = await call(tool, { workerSessionId: foreign.id });
      c.eq(`${tool}: another manager's real worker reads exactly 'not your worker'`, errOf(foreignSession), "not your worker");
    }
    const own = await call("worker_status", { workerSessionId: w.id });
    c.check("control: the manager's own worker reads normally", !errOf(own), JSON.stringify(own).slice(0, 200));

    const byOwnPrefix = await call("worker_status", { workerSessionId: w.id.slice(0, 8) });
    c.check("worker_status: an 8-character prefix of the worker's own session id gets a did-you-mean naming the full id", errOf(byOwnPrefix).includes(`did you mean worker session '${w.id}'`), JSON.stringify(byOwnPrefix).slice(0, 300));
    await (await w.mcp()).call("worker_report", { status: "progress", summary: "working" });
    const reportGot = await call("worker_report_get", { workerSessionId: w.id });
    c.check("control: worker_report_get on the manager's own worker returns its report", !errOf(reportGot) && reportGot.status === "progress" && reportGot.summary === "working", JSON.stringify(reportGot).slice(0, 300));

    await c.idle(w.id);
    await c.idle(foreign.id);
    const before = c.promptsOf(w.id).length;
    const unknownMsg = await call("worker_message", { workerSessionId: UNKNOWN, message: "should go nowhere" });
    c.eq("worker_message: an unknown id is 'no such worker session'", errOf(unknownMsg), noSuch(UNKNOWN));
    const taskMsg = await call("worker_message", { workerSessionId: w.task.id, message: "should go nowhere" });
    c.check("worker_message: a task id gets the same did-you-mean", hint(taskMsg), JSON.stringify(taskMsg).slice(0, 300));
    const foreignMsg = await call("worker_message", { workerSessionId: foreign.id, message: "should go nowhere" });
    c.eq("worker_message: another manager's worker is exactly 'not your worker'", errOf(foreignMsg), "not your worker");
    const stopUnknown = await call("worker_stop", { workerSessionId: UNKNOWN });
    c.eq("worker_stop: an unknown id is 'no such worker session'", errOf(stopUnknown), noSuch(UNKNOWN));
    const stopTask = await call("worker_stop", { workerSessionId: w.task.id });
    c.check("worker_stop: a task id gets the did-you-mean", hint(stopTask), JSON.stringify(stopTask).slice(0, 300));
    const stopForeign = await call("worker_stop", { workerSessionId: foreign.id });
    c.eq("worker_stop: another manager's worker is exactly 'not your worker'", errOf(stopForeign), "not your worker");
    const stopNone = await call("worker_stop", {});
    c.eq("worker_stop still needs a worker session id or an op id", errOf(stopNone), "worker_stop requires either workerSessionId or opId");
    const WRITES = [["worker_message", { text: "hi" }], ["worker_redirect", { text: "stop" }], ["worker_set_mode", { mode: "auto" }], ["worker_recycle", { handoffSummary: "HS" }], ["worker_merge", {}], ["worker_merge_confirm", {}], ["worker_stop", {}]];
    for (const [tool, extra] of WRITES) {
      c.eq(`${tool}: an unknown id is 'no such worker session'`, errOf(await call(tool, { workerSessionId: UNKNOWN, ...extra })), noSuch(UNKNOWN));
      c.check(`${tool}: a task id gets the same did-you-mean`, hint(await call(tool, { workerSessionId: w.task.id, ...extra })));
      c.eq(`${tool}: another manager's real worker is exactly 'not your worker'`, errOf(await call(tool, { workerSessionId: foreign.id, ...extra })), "not your worker");
    }
    for (const x of [w, foreign]) await waitFor(async () => (await c.sessionRow(x.id))?.busy === false, { what: "the worker to be idle before counting" });
    c.check("none of the misses reached the real worker, which still runs unrecycled, nor the foreign worker", c.promptsOf(w.id).length === before && (await c.sessionRow(w.id))?.processState === "live" && (await c.sessionRow(foreign.id))?.processState === "live", JSON.stringify([c.promptsOf(w.id).length, before, (await c.sessionRow(w.id))?.processState, (await c.sessionRow(foreign.id))?.processState]));

    c.status("a human caps this project's workers at the one already running", await c.api.patch(`/api/projects/${mine.p.id}/config`, { config: { orchestration: { maxConcurrentWorkers: 1 } } }), 200);
    const queuedTask = (await c.api.post(`/api/projects/${mine.p.id}/tasks`, { title: "feat(judge): queued behind the cap", body: "b" })).json;
    const queuedAgent = await c.agent(mine.p.id, c.uniq("w"));
    const queued = await call("worker_spawn", { agentId: queuedAgent.id, taskId: queuedTask.id, kickoffPrompt: "k" });
    c.check("a spawn at the cap is refused and records a cap-queued intent", typeof queued.capQueued?.opId === "string", JSON.stringify(queued).slice(0, 300));
    const byCapOp = await call("worker_status", { workerSessionId: queued.capQueued?.opId });
    c.check("worker_status with the cap-queued op id says it is cap-queued and names the op id", errOf(byCapOp).includes("cap-queued") && errOf(byCapOp).includes(queued.capQueued?.opId), JSON.stringify(byCapOp).slice(0, 300));

    const real = await call("worker_message", { workerSessionId: w.id, message: "a real message" });
    c.check("control: the same tool does reach the manager's own worker", !errOf(real));
    await waitFor(() => c.promptsOf(w.id).length > before, { what: "the real message to reach the worker" });
    await waitFor(async () => (await c.sessionRow(w.id))?.busy === false, { what: "the worker to settle after the real message" });
    c.check("exactly the one real message arrived, so no earlier miss was still in flight", occurrencesOf(c.promptsOf(w.id).slice(before), "a real message") === 1 && !c.promptsOf(w.id).slice(before).some((x) => /should go nowhere|from-manager\]hi|from-manager\]stop|HS/.test(x)), JSON.stringify(c.promptsOf(w.id).slice(before).map((x) => x.slice(0, 80))));
  }),

  S("mcp-lead-project-task-tools-resolve-a-project-id-prefix", "the Lead's project_task_create, project_task_get and project_task_update accept a unique 8-character project id prefix as well as the full id, and an unknown or non-matching id is 'project not found' without creating or changing anything", ["project_task_create", "project_task_get", "project_task_update"], async (c) => {
    const L = await lead(c);
    const p = await c.project();
    const prefix = p.id.slice(0, 8);
    const created = await L.call("project_task_create", { projectId: prefix, title: "fix(judge): via prefix" });
    c.check("create by prefix lands on the project", created.projectId === p.id && !errOf(created), JSON.stringify(created).slice(0, 300));
    c.eq("create by the full id still resolves", (await L.call("project_task_create", { projectId: p.id, title: "fix(judge): exact id" })).projectId, p.id);
    const boardCount = async () => (await c.api.get(`/api/projects/${p.id}/tasks`)).json.length;
    const n = await boardCount();
    for (const bad of ["99999999", "ghost"]) {
      c.eq(`create with ${bad} is 'project not found'`, errOf(await L.call("project_task_create", { projectId: bad, title: "fix(judge): ghost" })), "project not found");
    }
    c.eq("and created no card", await boardCount(), n);
    const read = await L.call("project_task_get", { projectId: prefix, taskId: created.id });
    c.check("get by prefix reads the card", read.id === created.id && !errOf(read), JSON.stringify(read).slice(0, 200));
    c.eq("get with an unknown prefix is 'project not found'", errOf(await L.call("project_task_get", { projectId: "99999999", taskId: created.id })), "project not found");
    const moved = await L.call("project_task_update", { projectId: prefix, taskId: created.id, priority: "p0" });
    c.check("update by prefix lands and is stored", moved.priority === "p0" && !errOf(moved) && (await c.api.get(`/api/tasks/${created.id}`)).json.priority === "p0", JSON.stringify(moved).slice(0, 200));
    c.eq("update with an unknown prefix is 'project not found'", errOf(await L.call("project_task_update", { projectId: "99999999", taskId: created.id, priority: "p3" })), "project not found");
    c.eq("and the card is unchanged", (await c.api.get(`/api/tasks/${created.id}`)).json.priority, "p0");
  }),
];

// One full response per loom-orchestration tool family on the manager and the worker surface (agents, board columns, fleet, review, merge, gates,
// requests, schedules, events), pinned as goldens. Timing figures that differ every run are dropped by name at the call site.
import { S, own } from "../lib/runner.mjs";
import { expectKeys, pinCall } from "../lib/contract.mjs";

const PASS = 'node -e "process.exit(0)"';
const setCfg = (c, p, o) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: o });
const LIST_KINDS = { lastMismatch: "null|object" };
const STATUS_KINDS = { ...LIST_KINDS, turnSeq: "number|null" };
const TIMING = ["durationMs", "elapsedMs", "ageMs", "idleMs", "sinceMs"];

export default [
  own("contract-responses-orchestration-project", "the manager's agent, board column, schedule, request, escalation, event and gate-read tools answer with their full pinned response shapes", ["agent_list", "agent_get", "board_column_create", "schedule_create", "schedule_list", "requests_list", "question_ask", "question_pull", "escalation_status", "events_search", "gate_queue", "gate_history", "idle_report", "project_update"], async (c) => {
    const mgr = await c.manager();
    const o = mgr.orch;
    await pinCall(c, o, "agent-list", "agent_list", {});
    await pinCall(c, o, "agent-get", "agent_get", { agentId: mgr.agent.id });
    await pinCall(c, o, "agent-get-unknown", "agent_get", { agentId: "00000000-0000-4000-8000-000000000000" });
    await pinCall(c, o, "board-column-create", "board_column_create", { key: "review2", label: "Review 2" });
    await pinCall(c, o, "schedule-create", "schedule_create", { agentId: mgr.agent.id, cron: "0 9 * * 1", name: "contract schedule", prompt: "weekly" });
    await pinCall(c, o, "schedule-list", "schedule_list", {});
    await pinCall(c, o, "project-update", "project_update", { projectId: mgr.p.id, name: "contract project renamed" });
    await pinCall(c, o, "question-ask", "question_ask", { title: "Contract question", type: "decision", body: "Which?", options: ["a", "b"] });
    await pinCall(c, o, "question-pull", "question_pull", {});
    await pinCall(c, o, "requests-list", "requests_list", {});
    await pinCall(c, o, "escalation-status", "escalation_status", {});
    await pinCall(c, o, "events-search", "events_search", { kind: ["no_such_kind"] });
    await pinCall(c, o, "gate-queue", "gate_queue", {}, { drop: TIMING });
    await pinCall(c, o, "gate-history", "gate_history", {});
    await pinCall(c, o, "idle-report", "idle_report", { status: "working", detail: "contract" });
  }),

  S("contract-responses-orchestration-fleet-and-landing", "worker_spawn, worker_list, worker_status, the merge review, worker_merge_confirm and the worker's own run_gate, gate_status, worker_report and directive_status answer with their full pinned response shapes", ["worker_spawn", "worker_list", "worker_status", "worker_merge", "worker_merge_confirm", "run_gate", "gate_status", "worker_report", "directive_status"], async (c) => {
    const mgr = await c.manager();
    const o = mgr.orch;
    await setCfg(c, mgr.p, { gateCommand: PASS });
    await pinCall(c, o, "worker-list-empty", "worker_list", {});
    const task = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): fleet card", body: "judge body" })).json;
    const agent = await c.agent(mgr.p.id, c.uniq("w"));
    const spawn = await pinCall(c, o, "worker-spawn", "worker_spawn", { agentId: agent.id, taskId: task.id, kickoffPrompt: "contract kickoff" });
    const id = spawn.workerSessionId;
    await c.idle(id);
    const w = { id, mcp: async () => { const m = c.mcp({ id, boot: () => c.bootOf(id) }, "loom-orchestration"); await m.init(); return m; } };
    const listed = await pinCall(c, o, "worker-list", "worker_list", {}, { drop: TIMING });
    expectKeys(c, "worker_list rows", listed, LIST_KINDS);
    const status = await pinCall(c, o, "worker-status", "worker_status", { workerSessionId: id }, { drop: TIMING });
    expectKeys(c, "worker_status", status, STATUS_KINDS);
    c.eq("one worker carries the same ids in worker_spawn, worker_list and worker_status (each golden numbers ids on its own)", [listed.find((r) => r.workerSessionId === id)?.taskId, status.id, status.taskId, status.agentId, status.worktreePath], [task.id, id, task.id, agent.id, spawn.worktreePath]);
    const wm = await w.mcp();
    expectKeys(c, "directive_status", await pinCall(c, wm, "worker-directive-status", "directive_status", {}), { currentTurnSeq: "number" });
    c.commitIn(spawn.worktreePath, "f.txt", "f\n", "feat(judge): fleet commit");
    const run = await pinCall(c, wm, "worker-run-gate", "run_gate", {}, { drop: TIMING });
    await pinCall(c, wm, "worker-gate-status", "gate_status", { opId: run.opId }, { drop: TIMING });
    await pinCall(c, wm, "worker-report-done", "worker_report", { status: "done", summary: "contract summary" });
    await pinCall(c, o, "merge-review", "worker_merge", { workerSessionId: id }, { drop: TIMING });
    const confirmed = await pinCall(c, o, "merge-confirm", "worker_merge_confirm", { workerSessionId: id }, { drop: TIMING, settled: true });
    c.eq("the merge reuses the worker's own run_gate verdict: reusedOpId is that run's opId", confirmed.reusedOpId, run.opId);
    expectKeys(c, "worker_list rows after the landing", await pinCall(c, o, "worker-list-after-landing", "worker_list", {}, { drop: TIMING }), LIST_KINDS);
  }),
];

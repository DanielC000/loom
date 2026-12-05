// GET /api/gates/history over real worker_gate rows produced by run_gate: field shape, newest-first order, project filter and paging.
import { S } from "../lib/runner.mjs";
import { FAIL_CMD, PASS_CMD, gatedWorker } from "./b1-orch.mjs";

export default [
  S("e2e-gates-history-rows-filter-and-paging", "gate history lists a green and a red worker gate newest first with outcome, session, task, branch, duration and gateRan, filters by project and pages with a true total", ["GET /api/gates/history"], async (c) => {
    const mgr = await c.manager();
    const green = await gatedWorker(c, mgr, "feat(judge): hist green", PASS_CMD);
    const red = await gatedWorker(c, mgr, "feat(judge): hist red", FAIL_CMD);
    const other = await c.project();
    const hist = async (q) => (await c.api.get(`/api/gates/history${q}`)).json;
    const page = await hist(`?projectId=${mgr.p.id}`);
    c.eq("exactly this project's two runs, the red one newest", page.items.map((i) => [i.outcome, i.passed, i.sessionId, i.taskId, i.gateType, i.projectId]), [["reject", false, red.w.id, red.w.task.id, "worker", mgr.p.id], ["pass", true, green.w.id, green.w.task.id, "worker", mgr.p.id]]);
    c.eq("the page reports its true total and effective limit", [page.total, page.limit], [2, 100]);
    const [top] = page.items;
    c.eq("a run row carries the worker's branch, the op id gate_status resolves, and gateRan", [top.branch, top.opId, top.gateRan], [red.w.branch, red.run.opId, true]);
    c.check("durations are measured numbers and the end time parses", page.items.every((i) => Number.isInteger(i.durationMs) && i.durationMs >= 0 && !Number.isNaN(Date.parse(i.endedAt))), JSON.stringify(page.items.map((i) => [i.durationMs, i.endedAt])));
    c.eq("a gate that did not name a failing test has none", top.failingTest, null);
    c.eq("another project's history is empty", await hist(`?projectId=${other.id}`), { items: [], total: 0, limit: 100 });
    const one = await hist(`?projectId=${mgr.p.id}&limit=1`);
    c.eq("limit=1 returns the newest only, with the full total", [one.items.map((i) => i.sessionId), one.total, one.limit], [[red.w.id], 2, 1]);
    const next = await hist(`?projectId=${mgr.p.id}&limit=1&offset=1`);
    c.eq("offset=1 returns the older run", next.items.map((i) => i.sessionId), [green.w.id]);
    c.check("the unfiltered cross-project list includes both runs", (await hist("")).items.filter((i) => i.projectId === mgr.p.id).length === 2, "missing rows");
  }),
];

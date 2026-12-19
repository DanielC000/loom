// B1 DB round 2, what a landing writes: the column a merged card lands on, and the merge_landing_started marker a solo or batch landing leaves in the event log
// (TS tests merge-landing-column, merge-landing-started-emission). Real workers, real gate commands, the manager's own worker_merge_confirm and merge_batch; the events are read through events_search.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { own as S } from "../lib/runner.mjs";
import { soloVerdictOfOp, batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(3)"';
const git = (repo, ...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const setCfg = (c, p, o) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: o });
const doneWorker = async (c, mgr, n, file = `l${n}.txt`) => {
  const w = await c.worker(mgr, { title: `feat(judge): landing ${n}` });
  await c.idle(w.id);
  c.commitIn(w.worktreePath, file, `${n}\n`, `feat(judge): landing ${n}`);
  await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
  return w;
};
const eventsOf = async (mgr, workerId, kinds) => ((await mgr.orch.call("events_search", { sessionId: workerId, kind: kinds, limit: 50 })).data.events ?? []).slice().reverse();
const columnOf = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json.columnKey;

export default [
  S("db-merged-card-lands-on-the-merge-landing-column-or-falls-back-to-done", "a solo landing moves the card to the board's merge-landing column when the layout has one and to the terminal column when it does not, and removes the worker's worktree either way", ["worker_merge_confirm", "PUT /api/projects/:id/columns"], async (c) => {
    const withLanding = await c.manager();
    await setCfg(c, withLanding.p, { gateCommand: PASS });
    const layout = [{ key: "backlog", label: "Backlog", role: "defaultLanding" }, { key: "in_progress", label: "In Progress", role: "active" }, { key: "merged", label: "Merged", role: "mergeLanding" }, { key: "done", label: "Done", role: "terminal" }];
    c.status("(setup) a layout with a merge-landing lane", await c.api.put(`/api/projects/${withLanding.p.id}/columns`, { columns: layout }), 200);
    const a = await doneWorker(c, withLanding, "A");
    await withLanding.orch.call("worker_merge", { workerSessionId: a.id });
    const landedA = (await withLanding.orch.callSettled("worker_merge_confirm", { workerSessionId: a.id })).data;
    c.eq("the landing merged and the card sits on the merge-landing lane, not the terminal one", [landedA.merged, await columnOf(c, a.task.id)], [true, "merged"]);
    c.eq("the worker's worktree was removed", fs.existsSync(a.worktreePath), false);

    const plain = await c.manager();
    await setCfg(c, plain.p, { gateCommand: PASS });
    const roles = (await c.api.get(`/api/projects/${plain.p.id}/board`)).json.columns.map((x) => x.role);
    c.eq("(setup) the default board has no merge-landing lane", roles.includes("mergeLanding"), false);
    const b = await doneWorker(c, plain, "B");
    await plain.orch.call("worker_merge", { workerSessionId: b.id });
    const landedB = (await plain.orch.callSettled("worker_merge_confirm", { workerSessionId: b.id })).data;
    c.eq("on that board the card goes to the terminal lane and the worktree is removed", [landedB.merged, await columnOf(c, b.task.id), fs.existsSync(b.worktreePath)], [true, "done", false]);
  }),

  S("db-landing-writes-one-merge-landing-started-before-merge-done-and-none-when-refused", "a solo landing writes exactly one merge_landing_started with no branch field before its one merge_done; a landing the gate refuses writes none; a batch landing writes one per landed worker, marked as a batch, before that worker's own merge_done", ["worker_merge_confirm", "merge_batch", "events_search"], async (c) => {
    const mgr = await c.manager();
    await setCfg(c, mgr.p, { gateCommand: PASS });
    const kinds = ["merge_landing_started", "merge_done"];
    const solo = await doneWorker(c, mgr, "solo");
    await mgr.orch.call("worker_merge", { workerSessionId: solo.id });
    const landed = (await soloVerdictOfOp(c.api, solo.id));
    c.eq("the solo landing merged and reports that the gate ran",[landed.merged, landed.gateRan], [true, true]);
    const events = await eventsOf(mgr, solo.id, kinds);
    const started = events.filter((e) => e.kind === "merge_landing_started");
    c.eq("exactly one merge_landing_started was written", started.length, 1);
    c.eq("it names no branch", started[0]?.detail?.branch, undefined);
    const order = events.map((e) => e.kind);
    c.eq("it comes before the one merge_done and neither repeats", [order.indexOf("merge_landing_started") >= 0 && order.indexOf("merge_done") > order.indexOf("merge_landing_started"), order.filter((k) => k === "merge_done").length], [true, 1]);

    await setCfg(c, mgr.p, { gateCommand: FAIL });
    const refused = await doneWorker(c, mgr, "refused");
    await mgr.orch.call("worker_merge", { workerSessionId: refused.id });
    const red = (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: refused.id })).data;
    c.eq("a landing whose gate fails is refused", red.merged === true, false);
    c.eq("and it wrote no merge_landing_started", (await eventsOf(mgr, refused.id, ["merge_landing_started"])).length, 0);

    let hostCanBatch = true;
    try { git(c.knownPaths.repo, "merge-tree", "--write-tree", "HEAD", "HEAD"); } catch { hostCanBatch = false; }
    if (!hostCanBatch) { c.skip("the batch landing's markers", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    await setCfg(c, mgr.p, { gateCommand: PASS });
    const b1 = await doneWorker(c, mgr, "batch-1");
    const b2 = await doneWorker(c, mgr, "batch-2");
    const batch = (await batchResultOfLanded(mgr.orch, [b1.id, b2.id])).data;
    c.eq("the batch landed both workers", (batch.landed ?? []).map((x) => x.workerSessionId).sort(), [b1.id, b2.id].sort());
    for (const [label, w] of [["first", b1], ["second", b2]]) {
      const ev = await eventsOf(mgr, w.id, kinds);
      const marks = ev.filter((e) => e.kind === "merge_landing_started");
      const seq = ev.map((e) => e.kind);
      c.eq(`the ${label} batch worker has one merge_landing_started, marked as a batch, with no branch field`, [marks.length, marks[0]?.detail?.batch, marks[0]?.detail?.branch], [1, true, undefined]);
      c.eq(`and it comes before that worker's one merge_done`, [seq.indexOf("merge_landing_started") >= 0 && seq.indexOf("merge_done") > seq.indexOf("merge_landing_started"), seq.filter((k) => k === "merge_done").length], [true, 1]);
    }
  }),
];

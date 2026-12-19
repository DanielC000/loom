// B1 MCP round 7: gate_history field projection (TS test orchestration-fields-projection) and the merge gate provenance (merge-gate-provenance).
import { S, own } from "../lib/runner.mjs";
import { soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(3)"';
const SHA40 = /^[0-9a-f]{40}$/;
const setCfg = (c, p, o) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: o });
const gatedWorker = async (c, mgr, title, gate) => {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  c.status("(setup) the gate command is set", await setCfg(c, mgr.p, { gateCommand: gate }), 200);
  c.commitIn(w.worktreePath, "g.txt", "g\n", title);
  const wm = await w.mcp();
  const run = (await wm.call("run_gate", {})).data;
  return { w, run };
};
const doneWorker = async (c, mgr, n) => {
  const w = await c.worker(mgr, { title: `feat(judge): provenance ${n}` });
  await c.idle(w.id);
  c.commitIn(w.worktreePath, `p${n}.txt`, `${n}\n`, `feat(judge): provenance ${n}`);
  await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
  return w;
};

export default [
  own("mcp-fields-projection-gate-history-keeps-exactly-the-asked-keys-pages-from-the-full-set-and-ignores-an-unknown-name-and-never-adds-an-id", "gate_history returns the full rows by default, and with a fields list its rows carry exactly the named keys with the real values, the total and the next offset still counting the whole set, an unknown field name is silently dropped and the id is never added on its own", ["gate_history (fields)", "run_gate"], async (c) => {
    c.status("(setup) a gate cap of three, so the recorded cap is the scenario's own", await c.api.patch("/api/platform/config", { maxConcurrentGates: 3 }), 200);
    const mgr = await c.manager();
    const green = await gatedWorker(c, mgr, "feat(judge): projection green", PASS);
    const red = await gatedWorker(c, mgr, "feat(judge): projection red", FAIL);
    const call = async (args = {}) => (await mgr.orch.call("gate_history", args)).data;

    const full = await call();
    c.eq("(setup) the two runs are the whole history, newest first", full.items.map((i) => [i.outcome, i.sessionId]), [["reject", red.w.id], ["pass", green.w.id]]);
    for (const [tag, run] of [["green", green], ["red", red]]) {
      const row = full.items.find((i) => i.sessionId === run.w.id);
      c.eq(`(1) the ${tag} default row carries its worker's own branch and label`, [row?.branch, row?.workerLabel], [run.w.branch, `${run.w.agent.name} · ${run.w.task.title}`]);
      c.eq(`(1) and the gate capacity and load read off it`, [row?.gateCap, row?.concurrentGates], [3, 1]);
    }

    const proj = await call({ fields: ["outcome", "durationMs"] });
    c.eq("(2) a projection leaves the total and the next offset untouched", [proj.total, proj.nextOffset, proj.items.length], [2, null, 2]);
    c.eq("(2) every row's keys are exactly the two asked for", proj.items.map((i) => Object.keys(i).sort()), [["durationMs", "outcome"], ["durationMs", "outcome"]]);
    c.eq("(2) and the values are the real ones, newest first", proj.items.map((i) => i.outcome), ["reject", "pass"]);
    c.eq("(2) the duration is the full row's own", proj.items.map((i) => i.durationMs), full.items.map((i) => i.durationMs));

    const paged = await call({ fields: ["outcome"], limit: 1 });
    c.eq("(3) a one-row page of a projection still counts the whole set and points at the next page", [paged.total, paged.nextOffset, paged.items], [2, 1, [{ outcome: "reject" }]]);
    const second = await call({ fields: ["outcome"], limit: 1, offset: 1 });
    c.eq("(3) the second page is the older row and ends the paging", [second.total, second.nextOffset, second.items], [2, null, [{ outcome: "pass" }]]);

    const typo = await call({ fields: ["outcome", "thisFieldDoesNotExist"] });
    c.eq("(4) an unknown field name is silently ignored: only the real key remains", typo.items.map((i) => Object.keys(i)), [["outcome"], ["outcome"]]);
    c.check("(5) the id is not added on its own", proj.items.every((i) => !("id" in i)) && typo.items.every((i) => !("id" in i)), "");
  }),

  S("mcp-merge-gate-provenance-of-a-landed-card-names-the-gate-that-ran-or-the-skip-and-the-same-op-is-on-its-history-row", "with the gate off and an interval of one, the first landing is skipped and its card's mergeGate says gateRan false with the interval reason and no op or head, its history row is skipped, and the second landing runs the gate so its card's mergeGate carries the merge's own op id and the 40-hex head the gate ran on, which are the same on its history row", ["tasks_get (mergeGate)", "gate_history", "worker_merge_confirm"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) a passing gate, switched off, with an interval of one", await setCfg(c, mgr.p, { gateCommand: PASS, mergeGate: "off", mergeGateInterval: 1 }), 200);
    const T = c.mcp(mgr.sess, "loom-tasks");
    const land = async (n) => {
      const w = await doneWorker(c, mgr, n);
      c.eq(`(${n}) before its landing the card has no merge gate provenance`, (await T.call("tasks_get", { id: w.task.id })).data.mergeGate, null);
      await mgr.orch.call("worker_merge", { workerSessionId: w.id });
      const done = (await soloVerdictOfOp(c.api, w.id));
      return { w, done, task: (await T.call("tasks_get", { id: w.task.id })).data };
    };
    const first = await land(1);
    c.eq("(I) the first landing merged ungated for the interval", [first.done.merged, first.done.gateRan, first.done.skipReason], [true, false, "gate-interval"]);
    c.check("(I) the card is proven merged, the precondition of its provenance", first.task.merged && typeof first.task.merged.sha === "string", JSON.stringify(first.task.merged));
    c.eq("(I) its mergeGate says no gate ran, the interval reason, and no op or head", first.task.mergeGate, { gateRan: false, skipReason: "gate-interval", gateOpId: null, gatedTip: null });
    const hist1 = (await mgr.orch.call("gate_history", {})).data;
    const skipRow = hist1.items.find((i) => i.sessionId === first.w.id);
    c.eq("(I) its history row is skipped, did not run the gate and has no gated head", [skipRow?.outcome, skipRow?.gateRan, skipRow?.gatedTip ?? null], ["skipped", false, null]);

    const second = await land(2);
    c.eq("(G) the second landing is the periodic gated one", [second.done.merged, second.done.gateRan], [true, true]);
    const g = second.task.mergeGate;
    c.eq("(G) its mergeGate says the gate ran with no skip reason", [g?.gateRan, g?.skipReason], [true, null]);
    c.eq("(G) the op id is the merge's own", g?.gateOpId, second.done.opId);
    c.check("(G) the gated head is a full 40-hex sha", typeof g?.gatedTip === "string" && SHA40.test(g.gatedTip), String(g?.gatedTip));
    const gatedRow = (await mgr.orch.call("gate_history", {})).data.items.find((i) => i.sessionId === second.w.id);
    c.eq("(G) the passed history row carries the same op id and the same gated head", [gatedRow?.outcome, gatedRow?.gateRan, gatedRow?.opId, gatedRow?.gatedTip], ["pass", true, g.gateOpId, g.gatedTip]);
  }),
];

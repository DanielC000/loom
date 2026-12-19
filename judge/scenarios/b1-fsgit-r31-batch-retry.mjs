// fs-git B1 round 31: two more reads of the batch gate's retry (TS test batch-merge-gate-retry, L169 and L382).
// L169: a three-step gate whose second step is killed on a timeout, retried once, then resumed at the third step: the timeout wording is read through the whole resume path.
// L382: while the batch's retry runs, the manager's gate_cancel of that op is refused (a running merge gate is never cancelled).
// The gate commands and the retry stand-in on a worker's branch are fixture plants, as in rounds 29 and 30 (lib/batch-retry.mjs).
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { batchVerdictOfOp } from "../lib/verdict-of-op.mjs";
import { answerOf, batchOf, rowOf, slowFailOnceGate, statusOf, threeStepGate, timeoutKillLines, weakerPassTimeout, wrapperLine } from "../lib/batch-retry.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 2500)); };
const REFUSED = "cancelling a RUNNING merge gate is not supported — interrupting one risks leaving staged residue in the canonical checkout that fails closed and needs a HUMAN to clear it by hand before any further merge on this repo succeeds; a QUEUED merge gate can still be cancelled cleanly (nothing was ever spawned for it)";

export default [
  S("merge-batch-words-a-timeout-killed-second-step-then-resumes-the-third-and-lands-both", "a three-step gate whose second step is killed on a timeout is retried for that file, then the third step alone is run, and both branches land with the timeout wording of the weaker pass", ["merge_batch", "gate_status"], async (c) => {
    const name = "flaky-batch-mid-timeout";
    let t;
    const x = await batchOf(c, name, { mk: () => (t = threeStepGate(c, timeoutKillLines(name))) });
    if (!x) return;
    const root = `${c.daemon.root.replaceAll("\\", "/")}/`;
    c.eq("judge fixture: the three-step gate's and the retry stand-in's folders live inside the scenario's daemon root, not loose in the host temp", [t.dir, x.rs.dir].map((d) => d.startsWith(root)), [true, true]);
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const r = await answerOf(c, x, v);
    c.eq("the batch landed both branches after the retry, with the timeout wording of the weaker pass for the batch of 2", [r.ok, r.landedCount, r.retriedFile, r.retryPassed, r.retryWarning], [true, 2, name, true, weakerPassTimeout(name, 2)]);
    c.eq("the steps ran once each, in order (the resume ran the third step alone), and the retry ran once", [t.order(), x.rs.args()], [["1", "2", "3"], [`--only=${name}`]]);
    const st = await statusOf(x.f, v);
    c.eq("the settled op passed, carries the three configured steps in order and the same timeout wording", [st.outcome, (st.steps ?? []).map((s) => s.step), st.retryWarning], ["pass", t.steps, weakerPassTimeout(name, 2)]);
  }),
  S("merge-batch-refuses-the-managers-cancel-of-its-running-retry-and-still-lands-both", "while a batch's retry is running, the manager's gate_cancel of the batch op is refused with the running-merge-gate reason, and the retry then finishes and both branches land", ["merge_batch", "gate_cancel", "gate_status"], async (c) => {
    const name = "flaky-batch-cancel";
    const x = await batchOf(c, name, { mk: () => slowFailOnceGate(c, wrapperLine(name), { hold: true }), retry: () => ({ hold: true }) });
    if (!x) return;
    const call = batchVerdictOfOp(x.f.mgr.orch, x.ids).then((v) => ({ v }), (e) => ({ e }));
    await waitFor(() => x.g.started(), { what: "the batch's first gate run to start", timeoutMs: 60000 });
    x.g.go();
    await waitFor(() => x.rs.args().length > 0, { what: "the retry to start (it holds until released)", timeoutMs: 60000 });
    const running = (await x.f.mgr.orch.call("gate_queue", {})).data.running;
    dbg("running", running);
    c.eq("setup: the retry is the project's one running op, attempt 2", [running.length, running[0] && (await x.f.mgr.orch.call("gate_status", { opId: running[0].opId })).data.attempt], [1, 2]);
    const cancel = (await x.f.mgr.orch.call("gate_cancel", { opId: running[0].opId })).data;
    dbg("cancel", cancel);
    c.eq("the manager's cancel of the running retry is refused with the whole running-merge-gate reason, naming the same op", [cancel.outcome, cancel.reason, cancel.opId], ["not_cancelled", REFUSED, running[0].opId]);
    c.eq("the refused cancel left the retry running", (await x.f.mgr.orch.call("gate_status", { opId: running[0].opId })).data.state, "running");
    x.rs.go();
    const done = await call;
    if (done.e) throw done.e;
    const r = await answerOf(c, x, done.v);
    c.eq("the batch landed both branches after its retry, the gate command ran once and the retry once", [r.ok, r.landedCount, x.g.runs(), x.rs.args()], [true, 2, 1, [`--only=${name}`]]);
    const row = await rowOf(x.f, r.opId);
    c.eq("the history row of the batch passed and was never cancelled, and records the retry", [row?.passed, row?.outcome, row?.retriedFile, row?.retryPassed], [true, "pass", name, true]);
  }),
];

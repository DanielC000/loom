// fs-git B1 round 30: more of the batch gate's retry (TS test batch-merge-gate-retry: the retry keeps its own gate admission (v), the formatter's two-file and timeout-shaped wordings),
// and the one branch of the settle-note read that round 29 never ran (a call whose gate outlasts the daemon's 12 s inline wait answers pending).
// The gate commands and the retry stand-in on a worker's branch are fixture plants, as in round 29 (lib/batch-retry.mjs).
import { S, own } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { batchVerdictOfOp } from "../lib/verdict-of-op.mjs";
import { confirm, doneWorker, fixture, scriptGate } from "../lib/fsgit.mjs";
import { answerOf, batchOf, failOnce, retryAlsoFailedMany, retryAlsoFailedTimeout, rowOf, slowFailOnceGate, statusOf, timeoutKillLines, weakerPass, weakerPassMany, weakerPassTimeout, wrapperLine } from "../lib/batch-retry.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 2500)); };
const two = ["flaky-two-a", "flaky-two-b"];

export default [
  S("merge-batch-answer-read-from-the-settle-note-when-its-gate-outlasts-the-inline-wait", "a batch whose first gate run takes longer than the daemon's 12 s inline wait answers pending, and the verdict read from the manager's settle note for that op says both branches landed after the retry", ["merge_batch", "gate_status"], async (c) => {
    const name = "flaky-batch-slow";
    const x = await batchOf(c, name, { mk: () => slowFailOnceGate(c, wrapperLine(name), { ms: 14000 }) });
    if (!x) return;
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    c.eq("the call answered pending with its op id (a first gate run of 14 s outlasts the 12 s inline wait)", [v.pending, typeof v.opId], [true, "string"]);
    const r = await answerOf(c, x, v);
    c.eq("the verdict read from the settle note: the batch landed both branches", [r.ok, r.landedCount], [true, 2]);
    c.eq("the retry fields of the settled op: the retried file, that it passed, and the weaker-pass warning for 2 branches", [r.retriedFile, r.retryPassed, r.retryWarning], [name, true, weakerPass(name, 2)]);
    c.eq("the gate ran once, the retry once for the named file alone", [x.g.runs(), x.rs.args()], [1, [`--only=${name}`]]);
    const st = await statusOf(x.f, v);
    c.eq("the settled op passed and says it landed 2 branches", [st.outcome, st.batchBranchCount, st.batchLanded], ["pass", 2, true]);
  }),
  S("merge-batch-retries-two-failing-files-together-in-one-retry-and-words-the-pass-for-both", "a batch gate printing the failure line of two test files is retried for both together in one --only= retry, which passes and lands both branches with the two-file weaker-pass wording", ["merge_batch", "gate_status"], async (c) => {
    const x = await batchOf(c, two, { mk: failOnce(c, two.map(wrapperLine).join("\n")) });
    if (!x) return;
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const r = await answerOf(c, x, v);
    c.eq("the batch landed both branches and the retry ran once for both files together", [r.ok, r.landedCount, x.rs.args()], [true, 2, [`--only=${two.join(",")}`]]);
    c.eq("the answer names both files, that the retry passed, and the two-file weaker-pass wording with the batch clause", [r.retriedFile, r.retryPassed, r.retryWarning], [two.join(","), true, weakerPassMany(two, 2)]);
    const st = await statusOf(x.f, v);
    c.eq("the settled op carries the same two-file warning", [st.outcome, st.retriedFile, st.retryWarning], ["pass", two.join(","), weakerPassMany(two, 2)]);
  }),
  S("merge-batch-words-a-failed-two-file-retry-as-ruling-out-the-rest-of-the-suite-only", "a batch whose two-file retry fails too lands nothing and its warning rules out pollution from the rest of the suite only, never among the two retried files", ["merge_batch", "gate_status"], async (c) => {
    const x = await batchOf(c, two, { mk: failOnce(c, two.map(wrapperLine).join("\n"), { exit: 1 }), retry: () => ({ exit: 1 }) });
    if (!x) return;
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const r = await answerOf(c, x, v);
    await waitFor(() => x.g.runs() >= 3, { what: "the gate to run again for each branch alone", timeoutMs: 60000 });
    c.eq("the batch is refused and the retry ran once for both files together", [r.ok, x.rs.args()], [false, [`--only=${two.join(",")}`]]);
    c.eq("the answer records the retry as failed with the two-file failed-retry warning", [r.retriedFile, r.retryPassed, r.retryWarning], [two.join(","), false, retryAlsoFailedMany(two, 2)]);
    const st = await statusOf(x.f, v);
    c.eq("the settled op fails with the same warning", [st.outcome, st.retryWarning], ["fail", retryAlsoFailedMany(two, 2)]);
  }),
  S("merge-batch-words-a-passing-retry-of-a-file-killed-on-a-timeout-as-not-evidence-of-pollution", "a batch gate whose output shows one file killed on a timeout, retried once and passing, lands both branches with the timeout wording, not the generic one", ["merge_batch", "gate_status"], async (c) => {
    const name = "flaky-batch-timeout";
    const x = await batchOf(c, name, { mk: failOnce(c, timeoutKillLines(name)) });
    if (!x) return;
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const r = await answerOf(c, x, v);
    c.eq("the batch landed both branches after one retry of the named file", [r.ok, r.landedCount, r.retriedFile, r.retryPassed, x.rs.args()], [true, 2, name, true, [`--only=${name}`]]);
    c.eq("the answer's warning is the timeout wording with the batch clause", r.retryWarning, weakerPassTimeout(name, 2));
    c.check("it is not the generic weaker-pass wording", r.retryWarning !== weakerPass(name, 2));
    const st = await statusOf(x.f, v);
    c.eq("the settled op carries the same timeout wording", [st.outcome, st.retryWarning], ["pass", weakerPassTimeout(name, 2)]);
  }),
  S("merge-batch-words-a-failed-retry-of-a-file-killed-on-a-timeout-as-host-contention", "a batch gate whose output shows one file killed on a timeout, whose retry fails too, lands nothing and its warning says host contention, never the reproduces-in-isolation claim", ["merge_batch", "gate_status"], async (c) => {
    const name = "flaky-batch-timeout2";
    const x = await batchOf(c, name, { mk: failOnce(c, timeoutKillLines(name), { exit: 1 }), retry: () => ({ exit: 1 }) });
    if (!x) return;
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const r = await answerOf(c, x, v);
    await waitFor(() => x.g.runs() >= 3, { what: "the gate to run again for each branch alone", timeoutMs: 60000 });
    c.eq("the batch is refused after one retry of the named file", [r.ok, r.retriedFile, r.retryPassed, x.rs.args()], [false, name, false, [`--only=${name}`]]);
    c.eq("the answer's warning is the failed-retry timeout wording with the batch clause", r.retryWarning, retryAlsoFailedTimeout(name, 2));
    const st = await statusOf(x.f, v);
    c.eq("the settled op fails with the same timeout wording", [st.outcome, st.retryWarning], ["fail", retryAlsoFailedTimeout(name, 2)]);
  }),
  own("merge-batch-retry-keeps-its-gate-slot-so-a-merge-queued-from-another-project-waits-behind-it", "with one gate slot, a merge from a second project that queues while the batch's first gate run holds the slot is not admitted into the gap before the batch's retry: the retry runs first and the batch lands", ["merge_batch", "worker_merge_confirm", "gate_status"], async (c) => {
    const name = "flaky-batch-slot";
    c.status("one gate slot", await c.api.patch("/api/platform/config", { maxConcurrentGates: 1 }), 200);
    const other = await fixture(c, undefined, { gate: false });
    const holderGate = scriptGate(c);
    await holderGate.install(other.p);
    const holder = await doneWorker(c, other.mgr, { "holder.txt": "h\n" }, "feat(judge): holder");
    const x = await batchOf(c, name, { mk: () => slowFailOnceGate(c, wrapperLine(name), { hold: true }), retry: () => ({ probe: `${holderGate.dir}/n`, hold: true }) });
    if (!x) return;
    const root = `${c.daemon.root.replaceAll("\\", "/")}/`;
    c.eq("judge fixture: the slow gate's and the retry stand-in's folders live inside the scenario's daemon root, not loose in the host temp", [x.g.dir, x.rs.dir].map((d) => d.startsWith(root)), [true, true]);
    const call = batchVerdictOfOp(x.f.mgr.orch, x.ids).then((v) => ({ v }), (e) => ({ e }));
    await waitFor(() => x.g.started(), { what: "the batch's first gate run to start", timeoutMs: 60000 });
    const held = confirm(other.mgr, holder).then((r) => ({ r }), (e) => ({ e }));
    await waitFor(async () => (await c.api.get("/api/gates/active")).json.gates.some((e) => e.phase === "queued" && e.projectId === other.p.id), { what: "the other project's merge to queue for the gate slot", timeoutMs: 60000 });
    c.eq("setup: the other project's gate has not run while the batch's first run holds the slot", holderGate.runs(), 0);
    x.g.go();
    await waitFor(() => x.rs.args().length > 0, { what: "the retry to start (it holds until released)", timeoutMs: 60000 });
    const running = (await x.f.mgr.orch.call("gate_queue", {})).data.running;
    dbg("running", running);
    const live = running.length === 1 ? (await x.f.mgr.orch.call("gate_status", { opId: running[0].opId })).data : null;
    dbg("live", live);
    c.eq("while the retry runs it is the project's one running op, as attempt 2 with a prior time and a start (TS L380, L381)", [running.length, live?.state, live?.attempt, typeof live?.priorAttemptMs, typeof live?.attemptStartedAt], [1, "running", 2, "number", "string"]);
    x.rs.go();
    const done = await call;
    if (done.e) throw done.e;
    const r = await answerOf(c, x, done.v);
    c.eq("the batch landed both branches after its retry, the gate command ran once and the retry once (TS L378: two gate calls)", [r.ok, r.landedCount, x.g.runs(), x.rs.args()], [true, 2, 1, [`--only=${name}`]]);
    c.eq("when the retry ran, the queued merge's gate had not run yet (the retry kept its admission: 0 means not run)", x.rs.saw(), ["0"]);
    const h = await held;
    if (h.e) throw h.e;
    c.eq("the queued merge was admitted after the batch's chain ended: its gate ran once and it merged", [holderGate.runs(), h.r.merged], [1, true]);
    const row = await rowOf(x.f, r.opId);
    dbg("row", row);
    c.eq("the history row of the batch passed (never cancelled), records the retry, and a gate run with a numeric duration", [row?.passed, row?.outcome, row?.retriedFile, row?.retryPassed, row?.gateRan, typeof row?.durationMs], [true, "pass", name, true, true, "number"]);
    const settled = await statusOf(x.f, done.v);
    c.eq("the row and the settled op carry the first attempt's own time read while the retry was held, and the total span is longer (TS L233-L235)", [row?.durationMs === live?.priorAttemptMs, settled.durationMs === live?.priorAttemptMs, settled.totalDurationMs > settled.durationMs, live?.priorAttemptMs > 0], [true, true, true, true]);
  }),
];

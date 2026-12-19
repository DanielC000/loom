// B1 DB round 15, the failing half of the settle notice of a worker recycled while its own gate runs (TS test wake-auto-cancel-on-settle, L205's gate-failed alternative).
import { softWait } from "../lib/halted-recycle.mjs";
import { gateNotices, parkedOnGate, wakeNotes } from "../lib/gate-park.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("db-a-gate-failure-notice-after-a-mid-gate-worker-recycle-lands-on-the-successor-and-reaps-only-its-fallback-wake", "a worker recycled while its own gate runs, where the gate then fails: the failure notice lands on the successor once, no completion notice reaches anyone, the retired worker gets neither, and only the fallback wake is reaped", ["run_gate", "wake_me", "worker_recycle", "GET /api/sessions/:id/wakes", "GET /api/gates/active"], async (c) => {
    const { mgr, w, hold } = await parkedOnGate(c, "feat(judge): recycled mid-gate, gate fails", { exit: 1 });
    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "continue: the self-check gate is still running and will fail on its own" })).data;
    const next = recycled.newWorkerSessionId;
    c.check("(setup) the worker was recycled into a successor", typeof next === "string" && next !== w.id, JSON.stringify(recycled).slice(0, 300));
    c.eq("(setup) both wakes moved to the successor and none is left on the retired worker", [await wakeNotes(c, next), await wakeNotes(c, w.id)], [["fallback wake for the gate", "wake before the gate"], []]);
    c.eq("(setup) no gate notice has been handed to anyone yet", [gateNotices(c, next), gateNotices(c, w.id)], [{ done: 0, failed: 0 }, { done: 0, failed: 0 }]);
    await c.idle(next);
    hold.release();
    await softWait(() => gateNotices(c, next).failed >= 1, { what: "the gate's failure notice reaching the successor", timeoutMs: 30000 });
    c.eq("the failure notice reached the successor exactly once, no completion notice reached it, and the retired worker got neither", [gateNotices(c, next), gateNotices(c, w.id)], [{ done: 0, failed: 1 }, { done: 0, failed: 0 }]);
    c.eq("only the wake set before the gate started is left, on the successor", [await wakeNotes(c, next), await wakeNotes(c, w.id)], [["wake before the gate"], []]);
  }),
];

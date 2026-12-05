// B1 DB round 14, the wakes of a worker that is recycled while its own gate runs (TS test wake-auto-cancel-on-settle): the settle notice follows the recycle onto the successor.
import { waitFor } from "../lib/client.mjs";
import { softWait } from "../lib/halted-recycle.mjs";
import { openRead } from "../lib/legacy-db.mjs";
import { rowOf } from "../lib/never-started.mjs";
import { gateNotices, parkedOnGate, wakeNotes } from "../lib/gate-park.mjs";
import { own } from "../lib/runner.mjs";

const opState = (c, id) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT state FROM pending_gate_ops WHERE op_id = ?").get(id)?.state; } finally { db.close(); } };

export default [
  own("db-a-gate-completion-notice-after-a-mid-gate-worker-recycle-lands-on-the-successor-and-reaps-only-its-fallback-wake", "a worker recycled while its own gate runs hands both wakes to the successor, and the gate's completion notice lands on the successor once, never on the retired worker, and reaps only the wake set after the gate started", ["run_gate", "wake_me", "worker_recycle", "GET /api/sessions/:id/wakes", "GET /api/gates/active"], async (c) => {
    const { mgr, w, hold } = await parkedOnGate(c, "feat(judge): recycled mid-gate");
    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "continue: the self-check gate is still running and will land on its own" })).data;
    const next = recycled.newWorkerSessionId;
    c.check("(setup) the worker was recycled into a successor", typeof next === "string" && next !== w.id, JSON.stringify(recycled).slice(0, 300));
    c.eq("(setup) both wakes moved to the successor and none is left on the retired worker", [await wakeNotes(c, next), await wakeNotes(c, w.id)], [["fallback wake for the gate", "wake before the gate"], []]);
    await c.idle(next);
    hold.release();
    await softWait(() => gateNotices(c, next).done >= 1, { what: "the gate's completion notice reaching the successor", timeoutMs: 30000 });
    c.eq("the completion notice reached the successor exactly once and no failure notice reached anyone, and the retired worker got neither", [gateNotices(c, next), gateNotices(c, w.id)], [{ done: 1, failed: 0 }, { done: 0, failed: 0 }]);
    c.eq("only the wake set before the gate started is left, on the successor", [await wakeNotes(c, next), await wakeNotes(c, w.id)], [["wake before the gate"], []]);
  }),

  own("db-a-restart-sweep-of-a-surfaced-gate-op-cancels-the-fallback-wake-of-a-live-owner-and-keeps-the-one-of-a-dead-owner", "the boot sweep of two surfaced pending gate ops, one owned by a manager that is back live and one by a stopped session, orphans both ops and cancels the wake set after the gate started only for the live owner, since a notice that reaches no live recipient leaves the fallback wake as the only way back", ["POST /api/sessions/:id/stop", "GET /api/sessions/:id/wakes", "GET /api/sessions"], async (c) => {
    const mgr = await c.manager();
    const plain = await c.session((await c.agent(mgr.p.id, "plain-owner")).id);
    c.status("(setup) the second owner is stopped", await c.api.post(`/api/sessions/${plain.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await rowOf(c, plain.id))?.processState === "exited", { what: "the stopped owner leaving live", timeoutMs: 20000 });
    const started = new Date(Date.now() - 3600_000).toISOString();
    const wakeAt = new Date(Date.now() + 36000_000).toISOString();
    const created = new Date(Date.now() - 1800_000).toISOString();
    await c.daemon.killEditStart((db) => {
      const op = db.prepare("INSERT INTO pending_gate_ops (op_id, kind, key, owner_session_id, task_id, branch, started_at, state, surfaced_pending, project_id) VALUES (?,?,?,?,?,?,?,?,?,?)");
      op.run("judge-op-live", "gate", `gate:${mgr.sess.id}`, mgr.sess.id, null, null, started, "pending", 1, mgr.p.id);
      op.run("judge-op-dead", "gate", `gate:${plain.id}`, plain.id, null, null, started, "pending", 1, mgr.p.id);
      const wake = db.prepare("INSERT INTO wakes (id, session_id, wake_at, note, created_at, route) VALUES (?,?,?,?,?,NULL)");
      wake.run("judge-wake-live", mgr.sess.id, wakeAt, "fallback of the live owner", created);
      wake.run("judge-wake-dead", plain.id, wakeAt, "fallback of the dead owner", created);
    });
    await waitFor(() => opState(c, "judge-op-live") === "orphaned-by-restart" && opState(c, "judge-op-dead") === "orphaned-by-restart", { what: "the restart sweep orphaning both ops", timeoutMs: 40000 });
    const wakes = async (id) => ((await c.api.get(`/api/sessions/${id}/wakes`)).json ?? []).map((w) => w.id);
    c.eq("(setup) the live owner is back live and the stopped one is still stopped", [(await rowOf(c, mgr.sess.id))?.processState, (await rowOf(c, plain.id))?.processState], ["live", "exited"]);
    c.eq("the live owner's fallback wake was cancelled by its notice and the dead owner's is still there", [await wakes(mgr.sess.id), await wakes(plain.id)], [[], ["judge-wake-dead"]]);
  }),
];

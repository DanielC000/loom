// B1 MCP round 15: a worker or manager recycled once refuses a second recycle and spawns nothing more (TS test recycle-successor-determinism).
import { S } from "../lib/runner.mjs";

const successorsOf = async (c, id) => (await c.api.get("/api/sessions")).json.filter((s) => s.recycledFrom === id).map((s) => s.id);

export default [
  S("mcp-a-second-worker-recycle-of-the-same-worker-is-refused-and-spawns-nothing", "worker_recycle on a worker already recycled answers the already-recycled refusal, whole, creates no second successor, and leaves the first as the one session recycled from it", ["worker_recycle"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): recycled twice" });
    await c.idle(w.id);
    const first = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "handoff one — normal recycle" })).data;
    c.eq("(1) the first recycle succeeds, with a successor that is not the worker", [typeof first.newWorkerSessionId, first.newWorkerSessionId !== w.id, first.error], ["string", true, undefined]);
    c.eq("(1) exactly that successor is recycled from the worker", await successorsOf(c, w.id), [first.newWorkerSessionId]);

    const second = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "handoff two — should be refused" })).data;
    c.eq("(2) the second recycle is refused with the already-recycled reason, whole", second.error, "this worker has already been recycled — its successor is live");
    c.eq("(2) no new session was created: the first successor is still the only one recycled from the worker", await successorsOf(c, w.id), [first.newWorkerSessionId]);
  }),
  S("mcp-a-second-recycle-me-of-the-same-manager-is-refused-and-spawns-nothing", "recycle_me from a manager already recycled answers the already-recycled refusal, whole, creates no second successor, and leaves the first as the one session recycled from it", ["recycle_me"], async (c) => {
    const m = await c.manager();
    const first = (await m.orch.call("recycle_me", { continuationPrompt: "continuation one — normal recycle" })).data;
    c.check("(setup) the first recycle_me is accepted", !first.error, JSON.stringify(first).slice(0, 300));
    const made = await successorsOf(c, m.sess.id);
    c.eq("(3) exactly one session is recycled from the manager", made.length, 1);

    const second = (await m.orch.call("recycle_me", { continuationPrompt: "continuation two — should be refused" })).data;
    c.eq("(4) the second recycle_me is refused with the already-recycled reason, whole", second.error, "this manager has already been recycled — its successor is live");
    c.eq("(4) no new session was created: the first successor is still the only one", await successorsOf(c, m.sess.id), made);
  }),
];

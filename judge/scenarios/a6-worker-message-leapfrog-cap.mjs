// A.6 invariant 6, the per-entry leapfrog cap: a quiet different-sender message queued behind a manager's run is displaced by each later manager message that joins the run, but only five times;
// after that it is frozen and the next manager message is queued behind it. The queue is read from the daemon while the worker is held busy, then the drained turn order is read from the engine.
import { holdBusy, queueOf, turnsAfter } from "../lib/drain.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("worker-message-leapfrog-cap-freezes-a-quiet-message-after-five-displacements", "a human line queued behind a manager's message is pushed back by the manager's next five messages and no further: the sixth later one queues behind it and is delivered in a later turn", ["worker_message", "POST /api/sessions/:id/input", "A.6 #6 message-drain classification (leapfrog cap)"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    await holdBusy(c, w.id, "leapfrog-phase", 9000);
    const send = (t) => mgr.orch.call("worker_message", { workerSessionId: w.id, text: t });
    await send("m1");
    c.status("(setup) the quiet sender's line is queued behind the manager's first message", await c.api.post(`/api/sessions/${w.id}/input`, { text: "quiet-h1" }), 200);
    for (const t of ["m2", "m3", "m4", "m5", "m6"]) await send(t);
    const order = async () => (await queueOf(c, w.id)).map((q) => ["quiet-h1", "m1", "m2", "m3", "m4", "m5", "m6", "m7"].find((n) => q.text.endsWith(n)));
    c.eq("five later manager messages each joined the manager's run in front of the quiet line", await order(), ["m1", "m2", "m3", "m4", "m5", "m6", "quiet-h1"]);
    await send("m7");
    c.eq("the next manager message is queued behind the quiet line, which has used up its displacements", await order(), ["m1", "m2", "m3", "m4", "m5", "m6", "quiet-h1", "m7"]);
    const turns = await turnsAfter(c, w.id, "leapfrog-phase", "m7");
    const turnOf = (n) => turns.findIndex((t) => t.includes(n));
    c.check("the quiet line is delivered before the manager's last message, in a turn of its own", turnOf("quiet-h1") < turnOf("m7") && turns[turnOf("quiet-h1")].trim() === "quiet-h1", JSON.stringify(turns).slice(0, 300));
  }),
];

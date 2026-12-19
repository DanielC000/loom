// B1 MCP round 10: a worker's own delivery history (TS test directive-status), through a real manager's worker_message and a real recycle.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const flip = (label) => (label[0] === "0" ? "1" : "0") + label.slice(1);

export default [
  S("mcp-directive-status-reads-a-workers-own-deliveries-by-root-label-across-turns-and-a-recycle-and-refuses-a-malformed-root", "directive_status reads no deliveries beside a numeric currentTurnSeq on a worker never messaged, answers an error for a root that is not eight hex characters and none for a well-formed unknown one, finds a manager's message by its root label in either case and not by a different label naming the manager as sender and the worker as receiver with an earlier turn than the current one after a later message, shows a sibling worker only its own delivery, and shows a recycled successor its predecessor's delivery naming the predecessor as receiver", ["directive_status", "worker_message", "worker_recycle"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): directive history" });
    const sib = await c.worker(mgr, { title: "feat(judge): sibling directive history" });
    const wm = await w.mcp("loom-orchestration");
    const sm = await sib.mcp("loom-orchestration");
    await c.idle(w.id);
    await c.idle(sib.id);
    const ds = async (m, args = {}) => (await m.call("directive_status", args)).data;
    const send = async (id, text) => (await mgr.orch.call("worker_message", { workerSessionId: id, text })).data;

    const empty = await ds(wm);
    c.eq("(1) a worker never messaged reads no deliveries and not truncated", [empty.deliveryCount, empty.deliveries, empty.truncated], [0, [], false]);
    c.check("(1) with its own turn counter as a whole number", Number.isInteger(empty.currentTurnSeq) && empty.currentTurnSeq >= 0, JSON.stringify(empty));
    for (const bad of ["not-hex!", "abc123"]) {
      const r = await ds(wm, { root: bad });
      c.check(`(2) the root ${JSON.stringify(bad)} is refused as an error with no deliveries field`, typeof r.error === "string" && r.deliveries === undefined, JSON.stringify(r));
    }
    const unknown = await ds(wm, { root: "deadbeef" });
    c.eq("(2) a well-formed root nothing matches is an empty answer, not an error", [unknown.error, unknown.deliveryCount, unknown.deliveries], [undefined, 0, []]);

    const first = await send(w.id, "FIRST DIRECTION");
    const sibSent = await send(sib.id, "SIBLING DIRECTION");
    c.check("(setup) both messages are accepted with a message id", typeof first.msgId === "string" && typeof sibSent.msgId === "string", JSON.stringify([first, sibSent]));
    const rootOf = (msgId) => msgId.slice(0, 8);
    const seen = (m, root) => waitFor(async () => { const r = await ds(m, { root }); return r.deliveryCount === 1 ? r : null; }, { what: `the delivery of root ${root}`, timeoutMs: 30000 });
    const got = await seen(wm, rootOf(first.msgId));
    c.eq("(3) the message is found by its own root label with its message id and that root", [got.deliveries[0].msgId, got.deliveries[0].root], [first.msgId, rootOf(first.msgId)]);
    c.eq("(3) the sender is the manager and the receiver the worker itself", [got.deliveries[0].fromSession, got.deliveries[0].receivedBy], [mgr.sess.id, w.id]);
    c.check("(3) with the turn it was handed to as a whole number and a time", Number.isInteger(got.deliveries[0].turnSeq) && typeof got.deliveries[0].at === "string", JSON.stringify(got.deliveries[0]));
    const upper = await ds(wm, { root: rootOf(first.msgId).toUpperCase() });
    c.eq("(3) the same label in capitals finds the same message", upper.deliveries.map((d) => d.msgId), [first.msgId]);
    const wrong = await ds(wm, { root: flip(rootOf(first.msgId)) });
    c.eq("(3) a different label finds nothing", [wrong.error, wrong.deliveryCount], [undefined, 0]);

    const mine = await ds(wm);
    c.eq("(4) with no root the worker reads exactly its own one delivery, naming the manager as sender and itself as receiver", mine.deliveries.map((d) => [d.msgId, d.fromSession, d.receivedBy]), [[first.msgId, mgr.sess.id, w.id]]);
    const theirs = await seen(sm, rootOf(sibSent.msgId));
    c.eq("(4) the sibling reads its own delivery", theirs.deliveries.map((d) => d.msgId), [sibSent.msgId]);
    const cross = await ds(sm, { root: rootOf(first.msgId) });
    c.eq("(4) and nothing of the first worker's message even by its label", [cross.deliveryCount, cross.deliveries], [0, []]);

    await c.idle(w.id);
    const second = await send(w.id, "SECOND DIRECTION");
    await seen(wm, rootOf(second.msgId));
    await c.idle(w.id);
    const later = await ds(wm, { root: rootOf(first.msgId) });
    const latest = await ds(wm, { root: rootOf(second.msgId) });
    c.check("(5) the first delivery's turn is earlier than the worker's current turn after a later message was handled", later.deliveries[0].turnSeq < later.currentTurnSeq, JSON.stringify([later.deliveries[0].turnSeq, later.currentTurnSeq]));
    c.check("(5) and earlier than the second delivery's turn", later.deliveries[0].turnSeq < latest.deliveries[0].turnSeq, JSON.stringify([later.deliveries[0].turnSeq, latest.deliveries[0].turnSeq]));
    c.eq("(5) the unfiltered read holds both", (await ds(wm)).deliveries.map((d) => d.msgId).sort(), [first.msgId, second.msgId].sort());

    await c.idle(w.id);
    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "carry on from here" })).data;
    const next = recycled.newWorkerSessionId;
    c.check("(setup) the worker was recycled into a successor", typeof next === "string", JSON.stringify(recycled).slice(0, 300));
    await waitFor(() => c.bootOf(next), { what: "the successor booted" });
    const nm = c.mcp({ id: next, boot: () => c.bootOf(next) }, "loom-orchestration");
    await nm.init();
    const inherited = await ds(nm, { root: rootOf(first.msgId) });
    c.eq("(6) the successor finds its predecessor's delivery by label naming the manager as sender and the predecessor as receiver", inherited.deliveries.map((d) => [d.msgId, d.fromSession, d.receivedBy]), [[first.msgId, mgr.sess.id, w.id]]);
    const sibAfter = await ds(sm, { root: rootOf(first.msgId) });
    c.eq("(6) the sibling still reads nothing of that lineage", sibAfter.deliveryCount, 0);
  }),
];

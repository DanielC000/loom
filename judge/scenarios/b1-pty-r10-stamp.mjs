// B1 pty round 10, the late-delivery stamp (TS test mint-time-stamp): a message that had to wait behind other turns is delivered with `[loom:mint-time] Originally sent at <ISO>.` appended; one delivered on its own first write is not.
// Each held message is sent into a worker asleep in a long turn, so the order of turns is the engine's own: the sleeping turn ends, the next queued text drains as its own turn, then the next.
import { waitFor } from "../lib/client.mjs";
import { eventsOfManager, isIso, newestTs, sleepBusy, turnsWith } from "../lib/busy-turn.mjs";
import { S } from "../lib/runner.mjs";

const STAMP = "\n\n[loom:mint-time] Originally sent at ";
const SLEEP_MS = 25000;
const soon = (fn, what) => waitFor(fn, { what, timeoutMs: 90000 }).catch(() => undefined);
const stampOf = (turn) => {
  const at = turn.indexOf(STAMP);
  if (at < 0) return { body: turn, iso: null, count: 0 };
  const tail = turn.slice(at + STAMP.length);
  const iso = tail.endsWith(".") ? tail.slice(0, -1) : null;
  return { body: turn.slice(0, at), iso: isIso(iso) ? iso : null, count: turn.split("[loom:mint-time]").length - 1 };
};

export default [
  S("pty-message-delivered-on-its-own-first-write-carries-no-late-delivery-stamp-and-one-held-behind-two-turns-carries-the-time-it-was-sent", "a manager's worker_message to an idle worker is delivered with no mint-time stamp, one held behind only the worker's sleeping turn is delivered as the only turn of its text with none, one held behind the sleeping turn and one more turn of another sender is delivered with exactly one stamp lying between the daemon's last event before the send and the event its own call filed, and a worker_redirect held for an interrupt carries a stamp between the same two bounds", ["worker_message", "worker_redirect", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const workers = [];
    for (const title of ["delivered at once, then held behind one turn", "held behind two turns", "redirected mid-turn"]) {
      const w = await c.worker(mgr, { title: `feat(judge): ${title}` });
      await c.idle(w.id);
      workers.push(w);
    }
    const [once, twice, redirected] = workers;
    const fresh = once;
    const text = { fresh: c.uniq("MINTFRESH").toUpperCase(), once: c.uniq("MINTONCE").toUpperCase(), twice: c.uniq("MINTTWICE").toUpperCase(), mid: c.uniq("MINTMID").toUpperCase(), human: c.uniq("MINTHUMAN").toUpperCase(), redirect: c.uniq("MINTREDIR").toUpperCase() };
    const ownEvent = async (kind, w) => (await eventsOfManager(c, mgr.sess.id)).filter((e) => e.kind === kind && e.workerSessionId === w.id).at(-1)?.ts ?? null;
    const call = async (tool, kind, w, t) => { const lower = newestTs(await eventsOfManager(c, mgr.sess.id)); const r = (await mgr.orch.call(tool, { workerSessionId: w.id, text: t })).data; return { r, lower, upper: await ownEvent(kind, w) }; };
    const send = (w, t) => call("worker_message", "message_worker", w, t);

    const first = await send(fresh, text.fresh);
    c.eq("(setup) the message to the idle worker is delivered at once", first.r.delivered, true);
    await soon(() => turnsWith(c, fresh.id, text.fresh).length > 0, "the immediate message reaching the idle worker");
    await c.idle(fresh.id);

    for (const w of workers) await sleepBusy(c, w, SLEEP_MS);
    const held1 = await send(once, text.once);
    const held2Human = await c.api.post(`/api/sessions/${twice.id}/input`, { text: text.human });
    c.status("(setup) the human's text is queued behind the second worker's sleeping turn", held2Human, 200);
    const held2 = await send(twice, text.twice);
    const redirect = await call("worker_redirect", "redirect_worker", redirected, text.redirect);
    c.eq("(setup) the two messages and the redirect are all held, the redirect reporting the interrupt", [held1.r.delivered, held2.r.delivered, redirect.r.delivered, redirect.r.interrupting], [false, false, false, true]);

    await soon(() => [[once, text.once], [twice, text.twice], [redirected, text.redirect]].every(([w, t]) => turnsWith(c, w.id, t).length > 0), "the three held texts reaching their workers");
    const turn = (w, t) => turnsWith(c, w.id, t);
    const [a, b, d, e] = [turn(fresh, text.fresh), turn(once, text.once), turn(twice, text.twice), turn(redirected, text.redirect)].map((ts) => ({ n: ts.length, ...stampOf(ts[0] ?? "") }));
    c.eq("the message delivered on its own first write was delivered once and carries no stamp", [a.n, a.count], [1, 0]);
    c.eq("the message held behind only the sleeping turn was delivered once and carries no stamp", [b.n, b.count], [1, 0]);
    c.eq("the message held behind the sleeping turn and the human's turn was delivered once, as a turn after the human's, with exactly one stamp", [d.n, d.count, turnsWith(c, twice.id, text.human).length, c.promptsOf(twice.id).findIndex((t) => t.includes(text.human)) < c.promptsOf(twice.id).findIndex((t) => t.includes(text.twice))], [1, 1, 1, true]);
    c.check("the held message's stamp is a whole ISO time no earlier than the daemon's last event before the send and no later than its own", d.iso !== null && held2.lower <= d.iso && d.iso <= held2.upper, `${held2.lower} <= ${d.iso} <= ${held2.upper}`);
    c.eq("the redirect held for an interrupt was delivered once with exactly one stamp", [e.n, e.count], [1, 1]);
    c.check("the redirect's stamp is a whole ISO time no earlier than the daemon's last event before the call and no later than its own", e.iso !== null && redirect.lower <= e.iso && e.iso <= redirect.upper, `${redirect.lower} <= ${e.iso} <= ${redirect.upper}`);
  }, { own: true }),
];

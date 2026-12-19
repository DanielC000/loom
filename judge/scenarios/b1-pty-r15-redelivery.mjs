// B1 pty round 15 (TS test redelivery-parked-notice-suppression, card 085d9422): the [loom:redelivery-parked] notice a manager gets when a message to its worker could not be confirmed after every re-delivery.
// The wedge is a message carrying `FAKE:HOLD_CONFIRM <ms> FAKE:NO_TRANSCRIPT`: the fake engine reads it at once but withholds its UserPromptSubmit hook for longer than the give-up budget and writes no transcript record of it, so the daemon has neither a hook nor a transcript record of the text and gives up on every re-delivery of it until the chain parks.
// The give-up budget is the daemon's own judge seam (LOOM_GIVE_UP_*). The durable parked event of each chain is read from the orchestration events; the notice is read from the manager's own engine, after a marker turn queued behind it.
import { waitFor } from "../lib/client.mjs";
import { events } from "../lib/fsgit.mjs";
import { S } from "../lib/runner.mjs";

const ENV = { LOOM_GIVE_UP_HOLD_MS: "2000", LOOM_GIVE_UP_REMINT_LIMIT: "1", LOOM_GIVE_UP_REQUEUE_LIMIT: "1" };
const TAG = "[loom:redelivery-parked]";
const WEDGE = "FAKE:HOLD_CONFIRM 600000 FAKE:NO_TRANSCRIPT";
const parkedOf = async (c, mgr) => (await events(c, mgr, "session_message_gave_up")).filter((e) => e.detail?.outcome === "parked");
const noticesOf = (c, mgr) => c.promptsOf(mgr.sess.id).filter((p) => p.includes(TAG)).length;
const wedged = async (c) => {
  const mgr = await c.manager();
  const w = await c.worker(mgr);
  await c.idle(w.id);
  return { mgr, w };
};
const send = async (c, { mgr, w }, text) => {
  const sent = await mgr.orch.call("worker_message", { workerSessionId: w.id, text });
  c.check(`(setup) the message ${text.slice(0, 14)} is accepted`, !sent.isError, JSON.stringify(sent.data).slice(0, 200));
};
/** The parked events once `n` exist, or the ones there are when the wait ends, so a chain that never parks is a failed check on the count and not a timeout. */
const parkedBy = (c, mgr, n) => waitFor(async () => { const p = await parkedOf(c, mgr); return p.length >= n ? p : null; }, { what: `${n} parked event(s)`, timeoutMs: 150000 }).catch(() => parkedOf(c, mgr));
/** The notices the manager has been sent by the time a marker turn queued behind them has reached its engine. */
const noticesAfterMarker = async (c, mgr) => {
  const marker = c.uniq("MARK");
  c.status("(setup) a marker is queued behind any notice", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: marker }), 200);
  await waitFor(() => c.promptsOf(mgr.sess.id).some((p) => p.includes(marker)), { what: "the marker reaching the manager", timeoutMs: 60000 });
  return noticesOf(c, mgr);
};
const shape = (p) => p.map((e) => [e.detail.noticeSuppressed ?? false, e.detail.noticeSuppressedReason ?? null]);

export default [
  S("pty-message-never-confirmed-after-every-redelivery-parks-and-its-sender-is-told-once", "a worker_message whose text the worker's engine never confirms is re-delivered until its budget is spent, then recorded as parked and its manager is sent one redelivery-parked notice", ["MCP worker_message", "GET /api/orchestration/events"], async (c) => {
    const r = await wedged(c);
    await send(c, r, `${c.uniq("WEDGE")} ${WEDGE}`);
    const parked = await parkedBy(c, r.mgr, 1);
    c.eq("one chain parked, with no suppression marker", [parked.length, shape(parked)], [1, [[false, null]]]);
    c.eq("the manager was sent one redelivery-parked notice", await noticesAfterMarker(c, r.mgr), 1);
  }, { own: true, env: ENV }),

  S("pty-wedged-message-superseded-by-a-newer-directive-parks-without-a-notice-while-the-newer-one-still-gets-its-own", "a wedging message followed by a different wedging directive to the same worker parks twice, the older one with its notice suppressed as superseded, and the manager is sent one notice", ["MCP worker_message", "GET /api/orchestration/events"], async (c) => {
    const r = await wedged(c);
    await send(c, r, `${c.uniq("OLDER")} ${WEDGE}`);
    await waitFor(() => c.eventsOfBoot(c.bootOf(r.w.id)).some((e) => e.ev === "confirm-held"), { what: "the older directive reaching the engine" });
    await send(c, r, `${c.uniq("NEWER")} ${WEDGE}`);
    const parked = await parkedBy(c, r.mgr, 2);
    const sentIds = (await events(c, r.mgr, "message_worker")).map((e) => e.detail.msgId);
    c.eq("(setup) two directives were sent, the older first", sentIds.length, 2);
    const rootOf = (id) => parked.find((e) => e.detail.rootMsgId === id)?.detail;
    c.eq("each directive has a parked event of its own root, two in all, on two different roots", [!!rootOf(sentIds[0]), !!rootOf(sentIds[1]), parked.length, sentIds[0] !== sentIds[1]], [true, true, 2, true]);
    c.eq("the older one's notice is suppressed as superseded and the newer one's carries no marker", [rootOf(sentIds[0])?.noticeSuppressedReason, rootOf(sentIds[0])?.noticeSuppressed, rootOf(sentIds[1])?.noticeSuppressed ?? false], ["superseded-by-newer-directive", true, false]);
    c.eq("the manager was sent one redelivery-parked notice", await noticesAfterMarker(c, r.mgr), 1);
  }, { own: true, env: ENV }),
];

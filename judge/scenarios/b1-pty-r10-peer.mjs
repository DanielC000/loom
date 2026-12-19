// B1 pty round 10, the last-inbound stamps of a peer_message frame (TS test peer-message-inbound-stamp): the two staleness fields say when the sender's own session, and when the sender's project, last HAD a peer message delivered from the recipient's project.
// A letter still held for a busy manager is not inbound; the stamps are read from the frame the recipient's engine receives.
import { waitFor } from "../lib/client.mjs";
import { rawArrivalIndex, rawInputOf } from "../lib/engine-events.mjs";
import { isIso, sleepBusy } from "../lib/busy-turn.mjs";
import { queueOf } from "../lib/idle.mjs";
import { orchOf, successorOf } from "../lib/recycle.mjs";
import { S } from "../lib/runner.mjs";

const soon = (fn, what) => waitFor(fn, { what, timeoutMs: 90000 }).catch(() => undefined);
const frameOf = (c, id, text) => {
  const turn = c.promptsOf(id).find((t) => t.includes(text));
  if (turn === undefined) return undefined;
  const head = turn.slice(0, turn.indexOf("]\n" + text));
  const [, rest] = head.split(" · last-inbound-this-session:");
  const [thisSession, project] = (rest ?? "").split(" · last-inbound-project:");
  return { head: head.split(" · last-inbound-this-session:")[0], thisSession, project, body: turn.slice(turn.indexOf("]\n" + text) + 2) };
};
const eventsOfKind = async (c, kind) => (await c.api.get(`/api/orchestration/events?kinds=${kind}`)).json;
const link = async (c) => {
  const a = await c.manager();
  const b = await c.manager();
  c.status("(setup) the owner links the two projects", await c.api.post("/api/project-links", { projectA: a.p.id, projectB: b.p.id }), 201);
  const aOrch = c.mcp(a.sess, "loom-orchestration"); await aOrch.init();
  const bOrch = c.mcp(b.sess, "loom-orchestration"); await bOrch.init();
  await c.idle(a.sess.id);
  await c.idle(b.sess.id);
  return { a, b, aOrch, bOrch, head: (from) => `[loom:from-manager · ${from.p.name} · projectId:${from.p.id} · sessionId:${from.sess.id}` };
};

export default [
  S("pty-peer-letter-sent-before-the-sender-has-had-one-delivered-says-none-twice-and-one-sent-after-says-when-the-held-letter-drained", "a manager whose peer's letter is still held for its busy session sends a letter of its own that carries last-inbound none for its session and its project, and once the held letter has drained a third letter carries the time of the held letter's delivery event, for both its session and its project", ["peer_message", "POST /api/project-links", "POST /api/sessions/:id/input"], async (c) => {
    const { a, b, aOrch, bOrch, head } = await link(c);
    await sleepBusy(c, b.sess, 30000);
    const text = { one: c.uniq("LETTERONE").toUpperCase(), two: c.uniq("LETTERTWO").toUpperCase(), three: c.uniq("LETTERTHREE").toUpperCase() };
    const one = (await aOrch.call("peer_message", { targetProjectId: b.p.id, text: text.one })).data;
    c.eq("(setup) the first letter, A to B, is held for the busy manager", one.deliveryStatus, "queued");
    const two = (await bOrch.call("peer_message", { targetProjectId: a.p.id, text: text.two })).data;
    c.eq("(setup) the crossing letter, B to A, is delivered live to the idle manager", two.deliveryStatus, "delivered-live");
    c.eq("(setup) the first letter is still queued for B and no byte of it has reached B's engine", [JSON.stringify(await queueOf(c, b.sess.id)).includes(text.one), rawInputOf(c.eventsOfBoot(c.bootOf(b.sess.id))).includes(text.one)], [true, false]);
    await soon(() => frameOf(c, a.sess.id, text.two), "the crossing letter reaching A's engine");
    const f2 = frameOf(c, a.sess.id, text.two);
    c.eq("the crossing letter's frame says last-inbound none for B's session and none for B's project, whole, and carries its text", [f2?.head, f2?.thisSession, f2?.project, f2?.body.trim()], [head(b), "none", "none", text.two]);

    await soon(() => c.promptsOf(b.sess.id).some((t) => t.includes(text.one)), "the held letter draining to B once its sleep ends");
    const three = (await bOrch.call("peer_message", { targetProjectId: a.p.id, text: text.three })).data;
    c.eq("(setup) the third letter, B to A, is delivered live", three.deliveryStatus, "delivered-live");
    await soon(() => frameOf(c, a.sess.id, text.three), "the third letter reaching A's engine");
    const f3 = frameOf(c, a.sess.id, text.three);
    c.eq("the third letter's frame names B's own manager and carries two whole ISO times", [f3?.head, isIso(f3?.thisSession), isIso(f3?.project)], [head(b), true, true]);
    const letterOne = (await eventsOfKind(c, "cross_project_message")).find((e) => e.detail?.originProjectId === a.p.id);
    const drained = (await eventsOfKind(c, "session_message_delivered")).find((e) => e.detail?.msgId === letterOne?.detail?.msgId && !e.detail?.reason);
    c.check("(setup) the daemon filed a queueing event and, later, a delivery event for the held letter", !!letterOne && !!drained && letterOne.ts < drained.ts, JSON.stringify([letterOne?.ts, drained?.ts]));
    c.eq("both times are the time of the held letter's delivery event, not of its queueing", [f3?.thisSession, f3?.project], [drained?.ts, drained?.ts]);
    const bEvents = c.eventsOfBoot(c.bootOf(b.sess.id));
    c.check("the held letter reached B's engine only after B's sleeping turn ended", bEvents.findIndex((e) => e.ev === "sleep-end") >= 0 && rawArrivalIndex(bEvents, text.one) > bEvents.findIndex((e) => e.ev === "sleep-end"), "no sleep-end before the letter's arrival");
  }, { own: true }),

  S("pty-peer-letter-of-a-recycled-managers-successor-says-none-for-its-session-and-the-predecessors-delivery-time-for-its-project", "a manager that has had a peer's letter delivered live and then recycles has a successor whose first letter to that peer carries last-inbound none for its own session and, for its project, the time of the event the predecessor's delivery filed", ["peer_message", "recycle_me", "POST /api/project-links"], async (c) => {
    const { a, b, aOrch, bOrch, head } = await link(c);
    const text = { in: c.uniq("LETTERIN").toUpperCase(), out: c.uniq("LETTEROUT").toUpperCase() };
    const got = (await aOrch.call("peer_message", { targetProjectId: b.p.id, text: text.in })).data;
    c.eq("(setup) the letter, A to B, is delivered live to the idle predecessor", got.deliveryStatus, "delivered-live");
    await soon(() => c.promptsOf(b.sess.id).some((t) => t.includes(text.in)), "the letter reaching the predecessor's engine");
    const recycled = (await bOrch.call("recycle_me", { continuationPrompt: "successor: nothing else in flight" })).data;
    c.check("(setup) the predecessor recycles", !recycled.error, JSON.stringify(recycled).slice(0, 300));
    const next = await successorOf(c, b.sess.id);
    const nextOrch = await orchOf(c, next.id);
    const sent = (await nextOrch.call("peer_message", { targetProjectId: a.p.id, text: text.out })).data;
    c.eq("(setup) the successor's letter, B to A, is delivered", sent.deliveryStatus, "delivered-live");
    await soon(() => frameOf(c, a.sess.id, text.out), "the successor's letter reaching A's engine");
    const f = frameOf(c, a.sess.id, text.out);
    c.eq("the successor's letter names the successor, says none for its own session and carries an ISO time for its project", [f?.head, f?.thisSession, isIso(f?.project)], [`[loom:from-manager · ${b.p.name} · projectId:${b.p.id} · sessionId:${next.id}`, "none", true]);
    const filed = (await eventsOfKind(c, "cross_project_message")).filter((e) => e.detail?.originProjectId === a.p.id);
    c.eq("the project's time is the time of the event the predecessor's live delivery filed", [filed.length, f?.project], [1, filed[0]?.ts]);
  }, { own: true }),
];

// B1 pty round 13, PLANTED rows (TS test session-message-live-successor-disclosure): a session_message to a session that is still live but already has a recycle successor.
// A real recycle settles the predecessor within seconds, so the race window is built by writing the lineage link into the judge-owned DB (`recycled_from` of a real live
// session, a planted exited row where the TS test seeds a dead one); the daemon's own message routes, the Lead's session_message and the companion's, are real.
import { randomUUID } from "node:crypto";
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { occurrencesOf } from "../lib/notes.mjs";
import { own } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";

const link = (c, predId, succId) => editLive(c, (db) => {
  const hit = db.prepare("UPDATE sessions SET recycled_from = ? WHERE id = ?").run(predId, succId);
  if (hit.changes !== 1) throw new Error("the successor row was not found to link");
});
const plantExited = (c, baseId, recycledFrom) => {
  const id = randomUUID();
  editLive(c, (db) => {
    const base = db.prepare("SELECT * FROM sessions WHERE id = ?").get(baseId);
    const row = { ...base, id, engine_session_id: null, process_state: "exited", recycled_from: recycledFrom ?? null };
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO sessions (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((k) => row[k]));
  });
  return id;
};
const messageEvents = async (c, id) => (await c.api.get("/api/orchestration/events?kinds=session_message")).json.filter((e) => e.workerSessionId === id);
const successorsOf = (events) => events.map((e) => e.detail?.replacedBy ?? null);
const cards = async (c, projectId) => (await c.api.get(`/api/projects/${projectId}/tasks`)).json;
const reached = (c, id, text) => occurrencesOf(c.promptsOf(id), text);

export default [
  own("pty-session-message-to-a-live-session-that-has-a-successor-is-dropped-naming-it-and-nothing-is-delivered-redirected-or-boarded-for-the-lead-and-the-companion", "session_message to a session still live but already recycled answers dropped with replacedBy, files one audit event naming the successor, and delivers, redirects and boards nothing, from the Lead and from the companion; a dead successor's own address boards", ["session_message (loom-platform)", "session_message (companion)", "GET /api/orchestration/events"], async (c) => {
    const L = await lead(c);
    const P = await c.project();
    const agent = await c.agent(P.id);
    const live = () => c.session(agent.id);
    const pred = await live();
    const succ = await live();
    const predDead = await live();
    const predCompanion = await live();
    const succCompanion = await live();
    const ctrl = await live();
    link(c, pred.id, succ.id);
    link(c, predCompanion.id, succCompanion.id);
    const deadSucc = plantExited(c, predDead.id, predDead.id);
    const T = { pred: c.uniq("FAREWELL").toUpperCase(), dead: c.uniq("DEADLINE").toUpperCase(), board: c.uniq("BOARDED").toUpperCase(), companion: c.uniq("COMPANIONFAREWELL").toUpperCase(), ctrl: c.uniq("CONTROLONE").toUpperCase(), ctrl2: c.uniq("CONTROLTWO").toUpperCase() };

    const cardsBefore = (await cards(c, P.id)).length;
    const droppedRaw = await L.raw("session_message", { sessionId: pred.id, text: T.pred });
    c.eq("the Lead's message to the live-but-recycled session is dropped without a tool error, names the successor and carries nothing else", [droppedRaw.data, droppedRaw.isError], [{ deliveryStatus: "dropped", replacedBy: succ.id }, false]);
    c.eq("nothing was boarded for it: the project's board has the same cards", (await cards(c, P.id)).length, cardsBefore);
    const predEvents = await messageEvents(c, pred.id);
    c.eq("one session_message event was filed on the predecessor, by the Lead's session, naming the successor", [successorsOf(predEvents), predEvents.map((e) => e.managerSessionId)], [[succ.id], [L.sess.id]]);
    c.eq("and none on the successor, which a redirect would have filed", successorsOf(await messageEvents(c, succ.id)), []);

    const deadHop = await L.call("session_message", { sessionId: predDead.id, text: T.dead });
    c.eq("a live-but-recycled session whose successor is dead is dropped naming that dead successor", deadHop, { deliveryStatus: "dropped", replacedBy: deadSucc });
    const boarded = await L.call("session_message", { sessionId: deadSucc, text: T.board });
    c.eq("addressing the dead successor boards the message as one new card on the project's board", [boarded.deliveryStatus, typeof boarded.taskId, (await cards(c, P.id)).length], ["boarded", "string", cardsBefore + 1]);
    c.eq("and that card is the one the call named, carrying the message text", (await cards(c, P.id)).filter((t) => t.id === boarded.taskId).map((t) => t.body.includes(T.board)), [true]);

    const R = await rig(c, [{ capability: "session-steer", mode: "act", projectId: P.id }]);
    const cardsBeforeCompanion = (await cards(c, P.id)).length;
    const viaCompanion = await R.turn("session_message", { target: predCompanion.id, message: T.companion });
    const { note, ...answered } = viaCompanion;
    const companionResult = c.eventsOfBoot(c.bootOf(R.sid)).filter((e) => e.ev === "mcp-result" && e.tool === "session_message").at(-1)?.out?.result;
    const companionIsError = companionResult ? !!companionResult.isError : "no result";
    c.eq("the companion's message to a live-but-recycled session is dropped without a tool error, names the successor and carries nothing but a note", [answered, typeof note, companionIsError], [{ deliveryStatus: "dropped", replacedBy: succCompanion.id }, "string", false]);
    const companionEvents = await messageEvents(c, predCompanion.id);
    c.eq("one audit event on the predecessor, filed by the companion's session, naming the successor", [successorsOf(companionEvents), companionEvents.map((e) => e.managerSessionId)], [[succCompanion.id], [R.sid]]);
    c.eq("nothing was boarded for the companion's message either", (await cards(c, P.id)).length, cardsBeforeCompanion);

    const ordinary = await L.call("session_message", { sessionId: ctrl.id, text: T.ctrl });
    c.eq("an ordinary live session with no successor is delivered-live and carries no replacedBy", [ordinary.deliveryStatus, ordinary.replacedBy], ["delivered-live", undefined]);
    await waitFor(() => reached(c, ctrl.id, T.ctrl) > 0, { what: "the control message reaching its engine", timeoutMs: 30000 });
    c.eq("the control's engine got its message once and the control filed an event naming no successor", [reached(c, ctrl.id, T.ctrl), successorsOf(await messageEvents(c, ctrl.id))], [1, [null]]);
    await L.call("session_message", { sessionId: ctrl.id, text: T.ctrl2 });
    await waitFor(() => reached(c, ctrl.id, T.ctrl2) > 0, { what: "a second control message, sent after every dropped one, reaching its engine", timeoutMs: 30000 });
    const everyone = [pred, succ, predDead, predCompanion, succCompanion];
    c.eq("no dropped or boarded text reached any predecessor's or successor's engine, read after the later control message arrived", everyone.map((s) => [reached(c, s.id, T.pred), reached(c, s.id, T.dead), reached(c, s.id, T.board), reached(c, s.id, T.companion)].reduce((a, b) => a + b, 0)), everyone.map(() => 0));
    await R.close();
  }),

  own("pty-session-message-to-a-dead-session-routes-to-its-live-successor-and-a-retry-after-a-drop-is-not-a-replayed-non-delivery", "session_message to an exited session with a live successor is routed there; a dropped send is not cached, so its retry after the predecessor stopped routes, and only then is a resend a duplicate", ["session_message (loom-platform)", "POST /api/sessions/:id/stop"], async (c) => {
    const L = await lead(c);
    const P = await c.project();
    const agent = await c.agent(P.id);
    const live = () => c.session(agent.id);
    const routedBase = await live();
    const routedSucc = await live();
    const pred = await live();
    const succ = await live();
    const deadPred = plantExited(c, routedBase.id, null);
    link(c, deadPred, routedSucc.id);
    link(c, pred.id, succ.id);
    const T = { routed: c.uniq("ROUTED").toUpperCase(), retry: c.uniq("RETRY").toUpperCase() };

    const routed = await L.call("session_message", { sessionId: deadPred, text: T.routed });
    c.eq("a message to an exited session with a live successor is delivered-live, routed to that successor, with no replacedBy", [routed.deliveryStatus, routed.routedTo, routed.replacedBy], ["delivered-live", routedSucc.id, undefined]);
    await waitFor(() => reached(c, routedSucc.id, T.routed) > 0, { what: "the routed message reaching the successor's engine", timeoutMs: 30000 });
    c.eq("the successor's engine got it exactly once", reached(c, routedSucc.id, T.routed), 1);

    const first = await L.call("session_message", { sessionId: pred.id, text: T.retry });
    c.eq("the first send of the retried text, while the predecessor is still live, is dropped naming the successor and is not a duplicate", first, { deliveryStatus: "dropped", replacedBy: succ.id });
    c.status("the predecessor is stopped for real", await c.api.post(`/api/sessions/${pred.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(pred.id))?.processState !== "live", { what: "the predecessor ended", timeoutMs: 40000 });
    const retry = await L.call("session_message", { sessionId: pred.id, text: T.retry });
    c.eq("the same text again, now that the predecessor is gone, is routed to the successor and is not a replayed drop", [retry.deliveryStatus, retry.routedTo, retry.duplicate], ["delivered-live", succ.id, undefined]);
    await waitFor(() => reached(c, succ.id, T.retry) > 0, { what: "the retried message reaching the successor's engine", timeoutMs: 30000 });
    const third = await L.call("session_message", { sessionId: pred.id, text: T.retry });
    c.eq("a third identical send is the cached delivery: duplicate, same routing, and the successor still holds the text once", [third.duplicate, third.routedTo, reached(c, succ.id, T.retry)], [true, succ.id, 1]);
  }),
];

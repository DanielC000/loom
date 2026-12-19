// B1 pty round 14 (TS test platform-escalate-filed-stamp): the Lead's escalation notice states when it was filed and, read when the notice is delivered, the escalated card's column.
// The filing stamp is read against the daemon's own stamp of the card (the card is created with that same instant). The column tail is told apart from one frozen at filing by delivering a notice queued behind a busy Lead after its card was closed, and the tail's own read time must be later than the filing stamp.
// A notice whose card was deleted while it was queued carries the visible unknown marker. The usage-cap replay half of the TS test is not asserted: no judge seam shows a replay re-reading the column.
import { waitFor } from "../lib/client.mjs";
import { isIso, sleepBusy } from "../lib/busy-turn.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const TAG = "[loom:escalation]";
const FILED = " (filed ";
const AS_OF = " · column as of ";
const UNKNOWN = " · column: unknown";
const ISO_LEN = 24;

async function rig(c) {
  const home = (await c.api.get("/api/setup/home")).json;
  const lead = await c.session(home.agents[0].id, "platform");
  await c.idle(lead.id);
  const mgr = await c.manager(await c.project(c.uniq("escstamp")));
  const noteOf = (id) => notesOf(c.promptsOf(lead.id), TAG).find((n) => n.includes(`task ${id}`));
  const file = async (title) => {
    const r = (await mgr.orch.call("platform_escalate", { title, detail: `detail of ${title}`, severity: "low" })).data;
    if (!r.taskId) throw new Error(`platform_escalate failed: ${JSON.stringify(r)}`);
    return r;
  };
  const arrived = (id) => waitFor(() => noteOf(id), { what: `the notice of task ${id} reaching the Lead`, timeoutMs: 60000 });
  const card = async (id) => (await c.api.get(`/api/tasks/${id}`)).json;
  return { lead, file, arrived, card };
}
const filedOf = (note) => { const i = note.indexOf(FILED); return i < 0 ? null : note.slice(i + FILED.length, i + FILED.length + ISO_LEN); };
const tailOf = (note) => { const i = note.indexOf(AS_OF); return i < 0 ? null : { asOf: note.slice(i + AS_OF.length, i + AS_OF.length + ISO_LEN), rest: note.slice(i + AS_OF.length + ISO_LEN) }; };

export default [
  S("pty-escalation-notice-states-its-filing-instant-and-the-cards-column-read-at-delivery", "an escalation delivered to an idle Lead states the instant the card was created, and a notice queued behind a busy Lead whose card was closed meanwhile states the closed column as terminal with a read time after the filing instant", ["POST /api/tasks/:id", "GET /api/tasks/:id", "platform_escalate"], async (c) => {
    const r = await rig(c);
    const live = await r.file("an escalation delivered at once");
    const liveNote = await r.arrived(live.taskId);
    const liveCard = await r.card(live.taskId);
    c.eq("an idle Lead is handed the notice live", live.deliveryStatus, "delivered-live");
    c.eq("the notice's filing stamp is exactly the instant the card was created", [isIso(filedOf(liveNote)), filedOf(liveNote)], [true, liveCard.createdAt]);
    c.eq("its column tail names the card's own column, not terminal", [isIso(tailOf(liveNote)?.asOf), tailOf(liveNote)?.rest.startsWith(`: \`${liveCard.columnKey}\``), tailOf(liveNote)?.rest.startsWith(`: \`${liveCard.columnKey}\` (terminal)`)], [true, true, false]);

    await sleepBusy(c, r.lead, 12000);
    const queued = await r.file("an escalation delivered behind a busy turn");
    c.eq("(setup) a busy Lead is handed the notice queued", queued.deliveryStatus, "queued");
    c.eq("(setup) nothing of it has reached the Lead yet", r.lead && notesOf(c.promptsOf(r.lead.id), TAG).some((n) => n.includes(`task ${queued.taskId}`)), false);
    c.status("(setup) its card is closed while the notice waits", await c.api.post(`/api/tasks/${queued.taskId}`, { columnKey: "done" }), 200);
    const queuedNote = await r.arrived(queued.taskId);
    const tail = tailOf(queuedNote);
    c.eq("the drained notice names the closed column as terminal", tail?.rest.startsWith(": `done` (terminal)"), true);
    c.eq("and the tail's read time is a real instant after the filing instant", [isIso(tail?.asOf), isIso(filedOf(queuedNote)) && tail.asOf > filedOf(queuedNote)], [true, true]);
    c.eq("each notice carries its card's title as filed, the closed card's too", [liveNote.includes(`${live.taskId}${FILED}`) && liveNote.includes("an escalation delivered at once"), queuedNote.includes("an escalation delivered behind a busy turn")], [true, true]);
  }, { own: true }),

  S("pty-escalation-notice-of-a-card-deleted-while-queued-is-still-delivered-and-says-the-column-is-unknown", "an escalation notice queued behind a busy Lead whose card was deleted meanwhile is still delivered, with its title, the unknown-column marker and no read time", ["DELETE /api/tasks/:id", "platform_escalate"], async (c) => {
    const r = await rig(c);
    await sleepBusy(c, r.lead, 12000);
    const gone = await r.file("an escalation whose card is deleted");
    c.eq("(setup) the notice is queued", gone.deliveryStatus, "queued");
    const del = await c.api.del(`/api/tasks/${gone.taskId}`);
    c.check("(setup) its card is deleted", del.status === 200 || del.status === 204, `${del.status} ${del.text}`);
    const note = await r.arrived(gone.taskId);
    c.eq("the notice is delivered with its title and the unknown-column marker and no read time", [note.includes("an escalation whose card is deleted"), note.includes(UNKNOWN), note.includes(AS_OF)], [true, true, false]);
  }, { own: true }),
];

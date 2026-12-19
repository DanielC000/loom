// B1 pty round 13 (TS test pty-human-submit-race): a message queued while a human is typing into the terminal is not handed to the engine around the human's Enter.
// The human's line is a sleeping turn that tells the fake engine to read it at once and withhold its UserPromptSubmit hook (FAKE:HOLD_CONFIRM), so the write stays unconfirmed for as long as the judge chooses and
// the engine's own log orders what follows: the engine's `confirm-held`, the withheld hook, the end of the turn's sleep and the arrival of the queued message on the engine's stdin.
// The reconcile timer is at its floor (LOOM_RECONCILE_INTERVAL_MS, 5 s), so ticks fall inside the unconfirmed gap; the hold bound is raised far above the first scenario's length (a hook must clear the hold) and lowered in the second.
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { Feed } from "../lib/feed.mjs";
import { rawArrivalIndex } from "../lib/engine-events.mjs";
import { setCfg } from "../lib/fsgit.mjs";
import { queueOf } from "../lib/idle.mjs";
import { occurrencesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const HELD_ENV = { LOOM_HUMAN_SUBMIT_CONFIRM_HOLD_MS: "300000", LOOM_RECONCILE_INTERVAL_MS: "5000" };
const EXPIRING_ENV = { LOOM_HUMAN_SUBMIT_CONFIRM_HOLD_MS: "4000", LOOM_RECONCILE_INTERVAL_MS: "5000" };
const indexOfEv = (events, ev, from = 0) => events.findIndex((e, i) => i >= from && e.ev === ev);
const upsAfter = (events, from) => events.findIndex((e, i) => i >= from && e.ev === "hook" && e.event === "UserPromptSubmit");

async function idleWorker(c, mgr, title) {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  return w;
}
async function terminal(c, id) {
  const feed = await new Feed(`${c.daemon.wsBase}/ws/term/${id}`, wsProtocols(c.daemon.token)).open();
  c.onDone(() => feed.close());
  await feed.next((x) => x?.type === "geometry", { what: `the viewer's geometry frame for ${id}` });
  return feed;
}
const typeAndWait = async (c, feed, id, data, needle, what) => {
  feed.send({ type: "stdin", data });
  await waitFor(() => rawArrivalIndex(c.eventsOfBoot(c.bootOf(id)), needle) >= 0, { what, timeoutMs: 20000 });
};

export default [
  S("pty-message-queued-during-a-human-draft-waits-for-the-engine-to-confirm-the-humans-turn-and-a-ctrl-c-or-backspace-clear-does-not-hold-it", "a message queued while a human has a draft in the terminal stays held through the human's Enter, an unconfirmed gap with reconcile ticks in it and the human's turn, and one queued behind a Ctrl-C or backspace clear is delivered", ["worker_message", "WS /ws/term/:id stdin", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    c.status("(setup) the project may hold the four workers at once", await setCfg(c, mgr.p, { maxConcurrentWorkers: 6 }), 200);
    const [submit, ctrlC, backspace, gap] = [await idleWorker(c, mgr, "feat(judge): human submit race"), await idleWorker(c, mgr, "feat(judge): human ctrl-c clear"), await idleWorker(c, mgr, "feat(judge): human backspace clear"), await idleWorker(c, mgr, "feat(judge): message in the unconfirmed gap")];
    const tag = { human: c.uniq("RACEHUMAN").toUpperCase(), loom: c.uniq("RACELOOM").toUpperCase(), ctrlC: c.uniq("CTRLCLOOM").toUpperCase(), backspace: c.uniq("BACKSPACELOOM").toUpperCase(), gap: c.uniq("GAPHUMAN").toUpperCase(), gapLoom: c.uniq("GAPLOOM").toUpperCase(), draft: c.uniq("CTRLCDRAFT").toUpperCase(), bsDraft: c.uniq("BSDRAFT").toUpperCase() };
    const events = (w) => c.eventsOfBoot(c.bootOf(w.id));
    const send = async (w, text) => (await mgr.orch.call("worker_message", { workerSessionId: w.id, text })).data;

    const viewer = await terminal(c, submit.id);
    await typeAndWait(c, viewer, submit.id, `FAKE:SLEEP 2000 FAKE:HOLD_CONFIRM 12000 ${tag.human}`, tag.human, "the human's draft reaching the engine");
    const draftHeld = await send(submit, tag.loom);
    c.eq("(setup) a message sent while the human has a draft is not delivered and waits in the worker's queue once", [draftHeld.delivered, (await queueOf(c, submit.id)).filter((q) => q.text.includes(tag.loom)).length], [false, 1]);
    viewer.send({ type: "stdin", data: "\r" });
    await waitFor(() => indexOfEv(events(submit), "confirm-held") >= 0, { what: "the engine reading the human's line and withholding its hook", timeoutMs: 20000 });
    c.eq("right after the Enter the message is still queued once and the engine has not been handed it", [(await queueOf(c, submit.id)).filter((q) => q.text.includes(tag.loom)).length, rawArrivalIndex(events(submit), tag.loom)], [1, -1]);
    await waitFor(() => occurrencesOf(c.promptsOf(submit.id), tag.loom) > 0, { what: "the queued message reaching the worker as a turn", timeoutMs: 90000 });
    const ev = events(submit);
    const held = indexOfEv(ev, "confirm-held");
    const ups = upsAfter(ev, held);
    const sleepEnd = indexOfEv(ev, "sleep-end", held);
    const arrival = rawArrivalIndex(ev, tag.loom);
    c.check("the engine's own log orders it: it held the human's hook, then confirmed it, then ended the sleeping turn, and only then was the message on its stdin", held >= 0 && ups > held && sleepEnd > ups && arrival > sleepEnd, `held ${held}, hook ${ups}, sleep end ${sleepEnd}, arrival ${arrival}`);
    c.eq("the message was delivered once", occurrencesOf(c.promptsOf(submit.id), tag.loom), 1);

    c.status("(setup) the Ctrl-C worker is told to ignore Ctrl-C, so the engine outlives the byte", await c.api.post(`/api/sessions/${ctrlC.id}/input`, { text: "FAKE:IGNORE_INT" }), 200);
    await waitFor(async () => events(ctrlC).some((e) => e.ev === "prompt" && e.prompt === "FAKE:IGNORE_INT") && (await c.sessionRow(ctrlC.id))?.busy === false, { what: "the Ctrl-C worker armed and idle again", timeoutMs: 30000 });
    const ctrlCViewer = await terminal(c, ctrlC.id);
    await typeAndWait(c, ctrlCViewer, ctrlC.id, `half typed ${tag.draft}`, tag.draft, "the draft before the Ctrl-C reaching the engine");
    c.eq("(setup) a message sent behind that draft is not delivered", (await send(ctrlC, tag.ctrlC)).delivered, false);
    ctrlCViewer.send({ type: "stdin", data: "\x03" });
    await waitFor(() => occurrencesOf(c.promptsOf(ctrlC.id), tag.ctrlC) > 0, { what: "the message reaching the worker after the draft was cleared with Ctrl-C", timeoutMs: 60000 }).catch(() => null);
    c.eq("the message queued behind a Ctrl-C-cleared draft was delivered once, after the engine had seen the Ctrl-C byte, though the hold bound is five minutes", [occurrencesOf(c.promptsOf(ctrlC.id), tag.ctrlC), indexOfEv(events(ctrlC), "ctrl-c-byte") >= 0 && indexOfEv(events(ctrlC), "ctrl-c-byte") < rawArrivalIndex(events(ctrlC), tag.ctrlC)], [1, true]);

    const backViewer = await terminal(c, backspace.id);
    await typeAndWait(c, backViewer, backspace.id, tag.bsDraft, tag.bsDraft, "the draft before the backspaces reaching the engine");
    c.eq("(setup) a message sent behind that draft is not delivered", (await send(backspace, tag.backspace)).delivered, false);
    backViewer.send({ type: "stdin", data: "\x7f".repeat(tag.bsDraft.length) });
    await waitFor(() => occurrencesOf(c.promptsOf(backspace.id), tag.backspace) > 0, { what: "the message reaching the worker after the draft was backspaced to empty", timeoutMs: 60000 }).catch(() => null);
    c.eq("the message queued behind a draft backspaced to empty was delivered once, though the hold bound is five minutes", occurrencesOf(c.promptsOf(backspace.id), tag.backspace), 1);

    const gapViewer = await terminal(c, gap.id);
    gapViewer.send({ type: "stdin", data: `FAKE:SLEEP 2000 FAKE:HOLD_CONFIRM 12000 ${tag.gap}\r` });
    await waitFor(() => indexOfEv(events(gap), "confirm-held") >= 0, { what: "the engine reading the human's line and withholding its hook", timeoutMs: 20000 });
    c.eq("(setup) a message that arrives after the Enter, while the engine has not confirmed, is not delivered", (await send(gap, tag.gapLoom)).delivered, false);
    await waitFor(() => occurrencesOf(c.promptsOf(gap.id), tag.gapLoom) > 0, { what: "the message reaching the worker as a turn", timeoutMs: 90000 });
    const gapEv = events(gap);
    const gapHeld = indexOfEv(gapEv, "confirm-held");
    const gapUps = upsAfter(gapEv, gapHeld);
    const gapSleepEnd = indexOfEv(gapEv, "sleep-end", gapHeld);
    const gapArrival = rawArrivalIndex(gapEv, tag.gapLoom);
    c.check("a message that arrived in the unconfirmed gap reached the engine's stdin only after the human's hook and the end of the human's turn", gapHeld >= 0 && gapUps > gapHeld && gapSleepEnd > gapUps && gapArrival > gapSleepEnd, `held ${gapHeld}, hook ${gapUps}, sleep end ${gapSleepEnd}, arrival ${gapArrival}`);
  }, { own: true, env: HELD_ENV }),

  S("pty-message-queued-behind-a-human-turn-whose-hook-never-confirms-is-delivered-once-the-hold-bound-expires", "a message queued behind a human's Enter whose UserPromptSubmit hook is withheld for 30 s reaches the engine after the 4 s hold bound expires and before the hook", ["worker_message", "WS /ws/term/:id stdin"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const w = await idleWorker(c, mgr, "feat(judge): hold bound expiry");
    const tag = { human: c.uniq("EXPIRYHUMAN").toUpperCase(), loom: c.uniq("EXPIRYLOOM").toUpperCase() };
    const events = () => c.eventsOfBoot(c.bootOf(w.id));
    const viewer = await terminal(c, w.id);
    viewer.send({ type: "stdin", data: `FAKE:HOLD_CONFIRM 30000 ${tag.human}\r` });
    await waitFor(() => indexOfEv(events(), "confirm-held") >= 0, { what: "the engine reading the human's line and withholding its hook", timeoutMs: 20000 });
    const sent = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: tag.loom })).data;
    c.eq("the message sent behind the unconfirmed Enter is not delivered at once, with the hold bound at 4 s", sent.delivered, false);
    await waitFor(() => rawArrivalIndex(events(), tag.loom) >= 0, { what: "the held message reaching the engine's stdin once the hold bound expired", timeoutMs: 25000 }).catch(() => null);
    await waitFor(() => occurrencesOf(c.promptsOf(w.id), tag.loom) > 0, { what: "the message reaching the worker as a turn", timeoutMs: 90000 });
    const ev = events();
    const held = indexOfEv(ev, "confirm-held");
    c.check("the message reached the engine's stdin after it withheld the human's hook and before it sent that hook", rawArrivalIndex(ev, tag.loom) > held && rawArrivalIndex(ev, tag.loom) < upsAfter(ev, held), `held ${held}, arrival ${rawArrivalIndex(ev, tag.loom)}, hook ${upsAfter(ev, held)}`);
    c.eq("and it was delivered once", occurrencesOf(c.promptsOf(w.id), tag.loom), 1);
  }, { own: true, env: EXPIRING_ENV }),
];

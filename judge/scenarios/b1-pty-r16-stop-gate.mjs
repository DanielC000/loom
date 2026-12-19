// B1 pty round 16 (TS test resume-after-rate-limit-stop-gate, L90-L98 and L131-L135): the human's rate-limit clear on a parked session replays the turn the cap killed, unless the session is being stopped, when the replay is held and never typed into the dying engine.
// The park is the weekly-cap reply of round 15 (PLANTED transcript line, the engine's own clean Stop). The engine is told to ignore Ctrl-C first, so a graceful stop keeps it live for the whole escalation window.
// The drain-held half (TS L105-L119) is not reached: both holdDrain writers (service.ts) set drainHeld and stopping in one synchronous step with no await between, so "drainHeld, not stopping" is never observable over the wire.
import { waitFor } from "../lib/client.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { ignoreCtrlC } from "../lib/park.mjs";
import { S } from "../lib/runner.mjs";
import { appendAssistantReply } from "../lib/usage.mjs";

const SLEEP_MS = 4000;
const CAP_REPLY = "You've hit your weekly limit \u00b7 resets 5pm (America/Los_Angeles).";
const events = (c, id) => c.eventsOfBoot(c.bootOf(id));
const typedCount = (c, id, line) => rawInputOf(events(c, id)).split(line).length - 1;
const sleeps = (c, id) => events(c, id).filter((e) => e.ev === "sleep-start").length;
const pendingText = async (c, id) => JSON.stringify((await c.api.get(`/api/sessions/${id}/queue`)).json.pending);

/** A live session that ignores Ctrl-C, parked on a weekly cap after one turn whose line is `line`. */
async function parked(c, label) {
  const p = await c.project();
  const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq(label), startupPrompt: "judge kickoff" })).json;
  const s = await c.session(agent.id);
  await c.idle(s.id);
  await ignoreCtrlC(c, s.id);
  const line = `FAKE:SLEEP ${SLEEP_MS} ${c.uniq(label).toUpperCase()}`;
  c.status("(setup) the sleeping turn is sent", await c.api.post(`/api/sessions/${s.id}/input`, { text: line }), 200);
  await waitFor(() => events(c, s.id).some((e) => e.ev === "sleep-start" && sleeps(c, s.id) >= 1), { what: "the engine inside its turn" });
  appendAssistantReply(c, s.id, (await c.sessionRow(s.id)).engineSessionId, CAP_REPLY);
  await waitFor(async () => { const r = await c.sessionRow(s.id); return !!r.rateLimitedUntil && r.busy === false; }, { what: "the session parked and idle", timeoutMs: 30000 });
  c.eq("(setup) the killed turn was typed once and the engine slept once", [typedCount(c, s.id, line), sleeps(c, s.id)], [1, 1]);
  return { s, line };
}

export default [
  S("pty-rate-limit-clear-on-a-parked-session-that-is-being-stopped-holds-the-killed-turn-and-types-nothing-while-an-unstopped-one-replays-it", "POST /api/sessions/:id/rate-limit/clear on a session parked by a weekly cap replays its killed turn into the engine, but on a session whose graceful stop is under way it answers 200, types nothing and holds the turn in the queue", ["POST /api/sessions/:id/rate-limit/clear", "POST /api/sessions/:id/stop", "GET /api/sessions/:id/queue"], async (c) => {
    const control = await parked(c, "clearctl");
    c.status("the clear of the session not being stopped is accepted", await c.api.post(`/api/sessions/${control.s.id}/rate-limit/clear`, {}), 200);
    await waitFor(() => typedCount(c, control.s.id, control.line) === 2 && sleeps(c, control.s.id) === 2, { what: "the control's killed turn typed a second time and slept again" });
    c.eq("the control's engine started a second sleep and the park is lifted", [sleeps(c, control.s.id), !!(await c.sessionRow(control.s.id)).rateLimitedUntil], [2, false]);

    const stopped = await parked(c, "clearstop");
    c.status("(setup) the parked session is stopped gracefully", await c.api.post(`/api/sessions/${stopped.s.id}/stop`, {}), 200);
    c.eq("(setup) the stop is under way: the session is still live", (await c.sessionRow(stopped.s.id)).processState, "live");
    c.status("the clear of the session being stopped is accepted", await c.api.post(`/api/sessions/${stopped.s.id}/rate-limit/clear`, {}), 200);
    c.eq("the killed turn is held in the queue and the park is lifted", [(await pendingText(c, stopped.s.id)).includes(stopped.line), !!(await c.sessionRow(stopped.s.id)).rateLimitedUntil], [true, false]);
    await waitFor(async () => (await c.sessionRow(stopped.s.id))?.processState !== "live", { what: "the stopped session's engine ending", timeoutMs: 60000 });
    c.eq("the killed turn was never typed again and the engine never started a second sleep", [typedCount(c, stopped.s.id, stopped.line), sleeps(c, stopped.s.id)], [1, 1]);
  }, { own: true }),
];

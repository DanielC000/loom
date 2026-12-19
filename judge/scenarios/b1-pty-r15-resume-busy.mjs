// B1 pty round 15 (TS test resume-after-rate-limit-busy-guard): the human's rate-limit clear on a session that was never parked and is mid-turn must not type its last prompt again as a second turn.
// The turn is a FAKE:SLEEP line, so the prompt a second submit would type is the sleep line itself and shows in the engine's raw input at once.
import { waitFor } from "../lib/client.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { S } from "../lib/runner.mjs";

const SLEEP_MS = 4000;

export default [
  S("pty-rate-limit-clear-on-a-busy-session-that-was-never-parked-types-nothing-again", "POST /api/sessions/:id/rate-limit/clear on a session in the middle of an ordinary turn answers 200 and neither types its last prompt a second time nor queues anything, so the turn ends once and the session goes idle", ["POST /api/sessions/:id/rate-limit/clear", "POST /api/sessions/:id/input", "GET /api/sessions/:id/queue"], async (c) => {
    const p = await c.project();
    const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq("busyclear"), startupPrompt: "judge kickoff" })).json;
    const s = await c.session(agent.id);
    await c.idle(s.id);
    const events = () => c.eventsOfBoot(c.bootOf(s.id));
    const sleepLine = `FAKE:SLEEP ${SLEEP_MS}`;
    c.status("(setup) the sleeping turn is sent", await c.api.post(`/api/sessions/${s.id}/input`, { text: sleepLine }), 200);
    await waitFor(() => events().some((e) => e.ev === "sleep-start"), { what: "the engine inside its turn" });
    c.eq("(setup) the session is busy and not parked", [(await c.sessionRow(s.id)).busy, !!(await c.sessionRow(s.id)).rateLimitedUntil], [true, false]);
    c.status("the clear is accepted", await c.api.post(`/api/sessions/${s.id}/rate-limit/clear`, {}), 200);
    await waitFor(() => events().some((e) => e.ev === "sleep-end"), { what: "the engine ends its turn", timeoutMs: 30000 });
    await waitFor(async () => (await c.sessionRow(s.id)).busy === false, { what: "the session idle after the turn's Stop", timeoutMs: 15000 }).catch(() => null);
    const after = await c.sessionRow(s.id);
    c.eq("the sleep line was typed once and the engine started one sleep", [rawInputOf(events()).split(sleepLine).length - 1, events().filter((e) => e.ev === "sleep-start").length], [1, 1]);
    c.eq("the session is idle with nothing queued", [after.busy, (await c.api.get(`/api/sessions/${s.id}/queue`)).json.pending.length], [false, 0]);
  }, { own: true }),
];

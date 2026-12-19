// B1 pty round 14 (TS test pty-rate-limit-park-drain L130/L132): a message sent to a session parked by a usage cap while NOTHING is queued.
// Only an empty queue reaches the idle-submit path of the daemon's enqueueStdin, so this is the state in which the park flag in that path's eligibility test is the guard that holds the message; the park scenario always has messages queued and never reaches it.
// The cap is a StopFailure hook inside a FAKE:SLEEP turn; the message is sent after the engine's sleep ended and before the watcher's resume.
import { postHook, waitFor } from "../lib/client.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { S } from "../lib/runner.mjs";

const SLEEP_MS = 9000;
const CAP_AHEAD_S = 30;
const queueLen = async (c, id) => (await c.api.get(`/api/sessions/${id}/queue`)).json.pending.length;

export default [
  S("pty-usage-cap-park-with-an-empty-queue-holds-a-message-sent-while-parked-until-the-killed-turn-is-replayed", "a session parked by a usage cap with nothing queued holds a message sent while parked, and types it only after the resume has typed the killed turn again", ["POST /api/internal/hook", "POST /api/sessions/:id/input", "GET /api/sessions/:id/queue"], async (c) => {
    c.status("(setup) a zero reset buffer", await c.api.patch("/api/platform/config", { config: { rateLimit: { resetBufferMs: 0 } } }), 200);
    const p = await c.project();
    const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq("parkempty"), startupPrompt: "judge kickoff" })).json;
    const s = await c.session(agent.id);
    await c.idle(s.id);
    const events = () => c.eventsOfBoot(c.bootOf(s.id));
    const raw = () => rawInputOf(events());
    const sleepLine = `FAKE:SLEEP ${SLEEP_MS}`;
    const msg = c.uniq("SENTWHILEPARKEDEMPTY");
    c.status("(setup) the sleep line is sent", await c.api.post(`/api/sessions/${s.id}/input`, { text: sleepLine }), 200);
    await waitFor(() => events().some((e) => e.ev === "sleep-start"), { what: "the engine inside the killed turn" });
    const token = c.hookToken({ boot: () => c.bootOf(s.id) });
    c.eq("(setup) the cap is accepted", (await postHook(c.daemon, s.id, { hook_event_name: "StopFailure", error: "rate_limit", resetsAt: Math.floor(Date.now() / 1000) + CAP_AHEAD_S }, token)).status, 200);
    c.check("(setup) the session is parked", !!(await c.sessionRow(s.id)).rateLimitedUntil, JSON.stringify(await c.sessionRow(s.id)));
    await waitFor(() => events().some((e) => e.ev === "sleep-end"), { what: "the killed turn's engine ends its sleep", timeoutMs: 30000 });
    await waitFor(async () => (await c.sessionRow(s.id)).busy === false, { what: "the session row idle after the killed turn's Stop", timeoutMs: 30000 });
    const parked = await c.sessionRow(s.id);
    c.eq("(setup) the session row is idle and still parked once the killed turn has stopped", [parked.busy, !!parked.rateLimitedUntil], [false, true]);
    c.eq("(setup) nothing is queued", await queueLen(c, s.id), 0);
    c.status("(setup) the message is sent while parked", await c.api.post(`/api/sessions/${s.id}/input`, { text: msg }), 200);
    c.eq("a message sent to a parked session with an empty queue is queued", await queueLen(c, s.id), 1);
    await waitFor(() => raw().includes(msg), { what: "the held message reaches the engine after the resume", timeoutMs: 120000 });
    const bytes = raw();
    const replay = bytes.indexOf(sleepLine, bytes.indexOf(sleepLine) + 1);
    c.check("the held message is typed after the replay of the killed turn", replay > 0 && bytes.indexOf(msg) > replay, `${replay} ${bytes.indexOf(msg)}`);
  }, { own: true, env: { LOOM_RATE_LIMIT_WATCH_INTERVAL_MS: "5000" } }),
];

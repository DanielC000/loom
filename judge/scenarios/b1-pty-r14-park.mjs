// B1 pty round 14 (TS test pty-rate-limit-park-drain): a usage-cap park holds the session's queue and replays the interrupted turn before anything queued.
// The killed turn is a FAKE:SLEEP the engine is inside when the StopFailure hook arrives, two messages are queued behind it and a third arrives while parked, with the cap's reset far enough off that the engine's own Stop, and the daemon's reconcile timer, come first.
// Every claim is read as the ORDER of what reached the engine's stdin (the engine logs it on arrival), so a guard that let a queued message out early shows as that message arriving before the replay, with no wait to anchor an absence on.
// The TS test reads one reference; newer primary commits that carry a parked session's restart-surviving queue are not in this reference and are not asserted.
import { postHook, waitFor } from "../lib/client.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { S } from "../lib/runner.mjs";

const SLEEP_MS = 9000;
const CAP_AHEAD_S = 30;
const queueLen = async (c, id) => (await c.api.get(`/api/sessions/${id}/queue`)).json.pending.length;
const at = (raw, needle, from = 0) => raw.indexOf(needle, from);

export default [
  S("pty-usage-cap-park-holds-queued-messages-and-replays-the-killed-turn-before-them", "a session parked by a usage cap while inside a turn keeps the two messages queued behind it and one sent while parked out of the engine until the resume, which types the killed turn again first and then the three in order, each once", ["POST /api/internal/hook", "POST /api/sessions/:id/input", "GET /api/sessions/:id/queue", "PATCH /api/platform/config"], async (c) => {
    c.status("(setup) a zero reset buffer", await c.api.patch("/api/platform/config", { config: { rateLimit: { resetBufferMs: 0 } } }), 200);
    const p = await c.project();
    const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq("park"), startupPrompt: "judge kickoff" })).json;
    const s = await c.session(agent.id);
    await c.idle(s.id);
    const events = () => c.eventsOfBoot(c.bootOf(s.id));
    const raw = () => rawInputOf(events());
    const sleepLine = `FAKE:SLEEP ${SLEEP_MS}`;
    const M = { one: c.uniq("QUEUEDONE"), two: c.uniq("QUEUEDTWO"), three: c.uniq("SENTWHILEPARKED") };
    const post = async (text) => c.status(`(setup) ${text.slice(0, 20)} is sent`, await c.api.post(`/api/sessions/${s.id}/input`, { text }), 200);

    await post(sleepLine);
    await waitFor(() => events().some((e) => e.ev === "sleep-start"), { what: "the engine inside the killed turn" });
    await post(M.one);
    await post(M.two);
    c.eq("(setup) both messages are queued behind the turn", await queueLen(c, s.id), 2);
    const token = c.hookToken({ boot: () => c.bootOf(s.id) });
    c.eq("(setup) the cap is accepted", (await postHook(c.daemon, s.id, { hook_event_name: "StopFailure", error: "rate_limit", resetsAt: Math.floor(Date.now() / 1000) + CAP_AHEAD_S }, token)).status, 200);
    c.check("(setup) the session is parked", !!(await c.sessionRow(s.id)).rateLimitedUntil, JSON.stringify(await c.sessionRow(s.id)));
    c.eq("the park leaves the two queued messages queued", await queueLen(c, s.id), 2);

    await waitFor(() => events().some((e) => e.ev === "sleep-end"), { what: "the killed turn's engine ends its sleep", timeoutMs: 30000 });
    await post(M.three);
    c.eq("a message sent while parked joins the held queue", await queueLen(c, s.id), 3);
    c.check("(setup) the session is still parked", !!(await c.sessionRow(s.id)).rateLimitedUntil, JSON.stringify(await c.sessionRow(s.id)));

    await waitFor(() => raw().includes(M.three), { what: "the held messages reach the engine after the resume", timeoutMs: 120000 });
    const bytes = raw();
    const first = at(bytes, sleepLine);
    const replay = at(bytes, sleepLine, first + 1);
    c.check("the killed turn is typed exactly twice, the second time by the resume", first >= 0 && replay > first && at(bytes, sleepLine, replay + 1) < 0, `${first} ${replay}`);
    const order = [M.one, M.two, M.three].map((m) => at(bytes, m));
    c.check("every held message is typed once, none before the replay", order.every((i, k) => i > replay && at(bytes, [M.one, M.two, M.three][k], i + 1) < 0), JSON.stringify(order));
    c.check("and in the order they were sent", order[0] < order[1] && order[1] < order[2], JSON.stringify(order));
    c.eq("the queue is empty once they were typed", await queueLen(c, s.id), 0);
  }, { own: true, env: { LOOM_RATE_LIMIT_WATCH_INTERVAL_MS: "5000" } }),
];

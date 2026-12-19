// B1 pty round 15 (TS test usage-limit-weekly-sentinel, PART 2): a weekly or account usage cap is answered by the engine as an ordinary reply followed by a clean Stop, not a StopFailure.
// PLANTED: the engine's reply is a line the scenario appends to the engine's transcript while its turn sleeps (no route writes the engine's words); the clean Stop is the engine's own, when its sleep ends.
// A message queued behind the busy turn shows whether the session parked: a parked session holds it, an ordinary one types it.
import { waitFor } from "../lib/client.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { S } from "../lib/runner.mjs";
import { appendAssistantReply } from "../lib/usage.mjs";

const SLEEP_MS = 4000;
const CAP_REPLY = "You've hit your weekly limit \u00b7 resets 5pm (America/Los_Angeles).";
const PROSE_REPLY = "Once you hit your weekly limit the retry counter resets 5 items later.";
const pendingText = async (c, id) => JSON.stringify((await c.api.get(`/api/sessions/${id}/queue`)).json.pending);

/** One turn that ends with `reply` as the engine's last words, with `follow` queued behind it; resolves with the facts read once the turn's Stop was handled. */
async function turnEndingWith(c, reply, follow, settled) {
  const p = await c.project();
  const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq("weekly"), startupPrompt: "judge kickoff" })).json;
  const s = await c.session(agent.id);
  await c.idle(s.id);
  const events = () => c.eventsOfBoot(c.bootOf(s.id));
  c.status("(setup) the sleeping turn is sent", await c.api.post(`/api/sessions/${s.id}/input`, { text: `FAKE:SLEEP ${SLEEP_MS}` }), 200);
  await waitFor(() => events().some((e) => e.ev === "sleep-start"), { what: "the engine inside its turn" });
  appendAssistantReply(c, s.id, (await c.sessionRow(s.id)).engineSessionId, reply);
  c.status("(setup) the follow-up is sent behind the busy turn", await c.api.post(`/api/sessions/${s.id}/input`, { text: follow }), 200);
  c.check("(setup) the follow-up waits in the queue behind the busy turn", (await pendingText(c, s.id)).includes(follow), await pendingText(c, s.id));
  await waitFor(() => events().some((e) => e.ev === "sleep-end"), { what: "the engine ends its turn", timeoutMs: 30000 });
  await waitFor(settled(s.id), { what: "the daemon's handling of the turn's Stop", timeoutMs: 30000 }).catch(() => null);
  const row = await c.sessionRow(s.id);
  return { s, row, queued: await pendingText(c, s.id), typed: rawInputOf(events()).includes(follow) };
}

export default [
  S("pty-weekly-usage-cap-reply-with-a-clean-stop-parks-the-session-and-holds-its-queue", "an engine reply saying it hit the weekly limit and when it resets, ended by a clean Stop, parks the session the way a StopFailure cap does: it is idle with a park deadline and the message queued behind its turn is held, not typed", ["POST /api/sessions/:id/input", "GET /api/sessions/:id/queue"], async (c) => {
    const follow = c.uniq("HELDBEHINDCAP");
    const r = await turnEndingWith(c, CAP_REPLY, follow, (id) => async () => !!(await c.sessionRow(id)).rateLimitedUntil);
    c.eq("the session is parked and idle", [!!r.row.rateLimitedUntil, r.row.busy], [true, false]);
    c.eq("the message queued behind the turn is still queued and was not typed", [r.queued.includes(follow), r.typed], [true, false]);
  }, { own: true }),

  S("pty-weekly-limit-prose-without-a-reset-clock-time-is-an-ordinary-reply-and-its-queue-drains", "an engine reply that mentions hitting the weekly limit but gives no reset clock time does not park the session: the message queued behind its turn is typed and the session holds no park deadline", ["POST /api/sessions/:id/input", "GET /api/sessions/:id/queue"], async (c) => {
    const follow = c.uniq("DRAINEDAFTERPROSE");
    const r = await turnEndingWith(c, PROSE_REPLY, follow, (id) => async () => rawInputOf(c.eventsOfBoot(c.bootOf(id))).includes(follow));
    c.eq("the follow-up reached the engine and left the queue", [r.typed, r.queued.includes(follow)], [true, false]);
    c.eq("the session holds no park deadline", !!r.row.rateLimitedUntil, false);
  }, { own: true }),
];

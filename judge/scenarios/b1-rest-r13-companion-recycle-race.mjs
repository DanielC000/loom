// B1 REST round 13, two recycles of one exhausted companion arriving together (TS test companion-recycle-rest, the controller's serialization chain, driven through the route): the second must run after the first and find the mark cleared.
import { rig } from "../lib/companion.mjs";
import { waitFor } from "../lib/client.mjs";
import { sleeping } from "../lib/engine-events.mjs";
import { S } from "../lib/runner.mjs";
import { appendPromptTooLong } from "../lib/usage.mjs";

const NOT_EXHAUSTED = { error: "this companion's context is not exhausted — recycle is only available to recover an exhausted companion (nothing was changed)" };

export default [
  S("rest-companion-recycle-of-an-exhausted-companion-posted-twice-together-recycles-once-and-refuses-the-second-as-not-exhausted", "two recycle POSTs for one exhausted companion sent together answer one 200 and one 409 with the whole not-exhausted text, start exactly one fresh engine, and leave the companion live on it", ["POST /api/companion/:sessionId/recycle"], async (c) => {
    const R = await rig(c);
    c.onDone(() => R.close());
    const sid = R.sid;
    const first = c.bootOf(sid);
    await waitFor(async () => (await c.sessionRow(sid))?.busy === false, { what: "the companion idle after its kickoff turn" });
    R.say("FAKE:SLEEP 60000");
    await waitFor(async () => sleeping(c.eventsOfBoot(first)) && (await c.sessionRow(sid))?.busy === true, { what: "the companion inside its sleep turn and busy" });
    appendPromptTooLong(c, sid, (await c.sessionRow(sid)).engineSessionId);
    await waitFor(async () => typeof (await c.sessionRow(sid))?.contextExhaustedAt === "string", { what: "the context watcher marking the busy companion exhausted", timeoutMs: 40000 });

    const recycle = () => c.api.post(`/api/companion/${sid}/recycle`, {});
    const both = (await Promise.all([recycle(), recycle()])).map((r) => ({ status: r.status, json: r.json })).sort((a, b) => a.status - b.status);
    c.eq("(1) one of the two is a 200 for the companion's session and the other the whole 409 not-exhausted text", [both.map((r) => r.status), both[0].json?.sessionId, both[1].json], [[200, 409], sid, NOT_EXHAUSTED]);
    const fresh = await c.bootAfter(sid, 1);
    c.eq("(1) exactly one fresh engine was started, a different process than the first, and the companion is live on it", [c.bootCount(sid), fresh.pid !== first.pid, c.bootOf(sid).pid === fresh.pid, (await c.sessionRow(sid))?.processState], [2, true, true, "live"]);
  }, { own: true, env: { LOOM_CONTEXT_WATCH_INTERVAL_MS: "5000" } }),
];

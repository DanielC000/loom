// B1 REST round 11, the companion recycle route (TS test companion-recycle-rest, its REST legs 1 and 2): POST /api/companion/:sessionId/recycle, with the exhaustion mark set by the daemon's own context watcher reading the engine's "prompt is too long" rejection from its transcript while the companion is busy (a 5 s watcher tick).
import { randomUUID } from "node:crypto";
import { rig } from "../lib/companion.mjs";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";
import { appendPromptTooLong } from "../lib/usage.mjs";

const NOT_EXHAUSTED = { error: "this companion's context is not exhausted — recycle is only available to recover an exhausted companion (nothing was changed)" };
const PREAMBLE = "[loom:companion-recycled]";

export default [
  S("rest-companion-recycle-answers-the-session-on-an-exhausted-companion-and-refuses-an-unknown-a-non-companion-and-a-healthy-one-without-touching-the-engine", "the recycle route answers 404 for an unknown session and 400 for a plain one and 409 with the not-exhausted text for a healthy companion, each starting no engine, and for a companion the context watcher marked exhausted from its transcript answers 200 with the session, starts one fresh engine whose first prompt leads with the recycle preamble and clears the mark, after which a second recycle is the 409 again and the fresh engine is left running", ["POST /api/companion/:sessionId/recycle", "GET /api/sessions"], async (c) => {
    const R = await rig(c);
    c.onDone(() => R.close());
    const sid = R.sid;
    const plain = await c.session((await c.agent((await c.project()).id)).id);
    const recycle = (id) => c.api.post(`/api/companion/${id}/recycle`, {});
    const first = c.bootOf(sid);
    const boots = () => c.bootCount(sid);
    const live = async () => (await c.sessionRow(sid))?.processState;

    c.eq("(setup) the companion has one engine and is live", [boots(), await live()], [1, "live"]);
    const unknown = await recycle(randomUUID());
    c.eq("(2) an unknown session id is a 404 with its message", [unknown.status, unknown.json], [404, { error: "session not found" }]);
    const plainBoots = c.bootCount(plain.id);
    const wrongRole = await recycle(plain.id);
    c.eq("(2) a plain session is a 400 naming the role", [wrongRole.status, wrongRole.json], [400, { error: "not a companion (assistant-role) session" }]);
    c.eq("(2) neither refusal started or stopped an engine: the companion and the plain session each still have their one boot and are live", [boots(), c.bootCount(plain.id), plainBoots, await live(), (await c.sessionRow(plain.id))?.processState], [1, 1, 1, "live", "live"]);

    await waitFor(async () => (await c.sessionRow(sid))?.busy === false, { what: "the companion idle after its kickoff turn" });
    const healthy = await recycle(sid);
    c.eq("(1) a companion whose context is not exhausted is a 409 whose whole text says nothing was changed", [healthy.status, healthy.json], [409, NOT_EXHAUSTED]);
    c.eq("(1) and its engine was left alone: one boot, still live", [boots(), await live()], [1, "live"]);

    R.say("FAKE:SLEEP 60000");
    let busySince = 0;
    await waitFor(async () => { const hit = c.eventsOfBoot(first).some((e) => e.ev === "sleep-start") && (await c.sessionRow(sid))?.busy === true; if (hit && !busySince) busySince = Date.now(); return hit; }, { what: "the companion inside its sleep turn and busy" });
    const R2 = await rig(c);
    c.onDone(() => R2.close());
    await waitFor(async () => (await c.sessionRow(R2.sid))?.busy === false, { what: "the second companion idle after its kickoff turn" });
    R2.say("FAKE:SLEEP 60000");
    await waitFor(async () => c.eventsOfBoot(c.bootOf(R2.sid)).some((e) => e.ev === "sleep-start") && (await c.sessionRow(R2.sid))?.busy === true, { what: "the second companion inside its sleep turn and busy" });
    await waitFor(() => Date.now() - busySince >= 7000, { what: "the first companion busy for seven seconds, so a watcher that marks on busy duration alone would already have marked it", timeoutMs: 20000, intervalMs: 250 });
    appendPromptTooLong(c, R2.sid, (await c.sessionRow(R2.sid)).engineSessionId);
    const second = await waitFor(async () => { const r = await c.sessionRow(R2.sid); return typeof r?.contextExhaustedAt === "string" ? r : null; }, { what: "the context watcher marking the second companion exhausted", timeoutMs: 40000 }).catch(() => null);
    c.check("(1 anchor) the watcher ticked after the first companion went busy: a second busy companion given the rejection record is marked", typeof second?.contextExhaustedAt === "string", JSON.stringify(second?.contextExhaustedAt ?? null));
    const after = await c.sessionRow(sid);
    c.eq("(1 setup) the first companion, busy through that tick with no rejection record in its transcript, is not marked exhausted", [after?.busy, after?.contextExhaustedAt ?? null], [true, null]);
    appendPromptTooLong(c, sid, (await c.sessionRow(sid)).engineSessionId);
    const marked = await waitFor(async () => { const r = await c.sessionRow(sid); return typeof r?.contextExhaustedAt === "string" ? r : null; }, { what: "the context watcher marking the busy companion exhausted", timeoutMs: 40000 }).catch(() => null);
    c.check("(1 setup) the watcher marked the busy companion exhausted before any recycle: the mark reads back on the session row", typeof marked?.contextExhaustedAt === "string", JSON.stringify(marked?.contextExhaustedAt ?? null));
    const done = await recycle(sid);
    c.eq("(1) an exhausted companion recycles: 200 echoing its session id and the session, live", [done.status, done.json?.sessionId, done.json?.session?.id, done.json?.session?.processState], [200, sid, sid, "live"]);
    c.eq("(1) the exhaustion mark is already cleared when the 200 returns, before the fresh engine has taken a turn (the spawn's own startup-prompt busy edge would clear it too), and the session is live", [(await c.sessionRow(sid))?.contextExhaustedAt ?? null, await live()], [null, "live"]);
    const fresh = await c.bootAfter(sid, 1);
    c.eq("(1) one fresh engine was started, a different process than the first", [boots(), fresh.pid !== first.pid], [2, true]);
    await waitFor(() => c.eventsOfBoot(fresh).some((e) => e.ev === "prompt"), { what: "the fresh engine taking its first prompt" });
    c.eq("(1) the fresh engine's first prompt is its startup prompt and leads with the recycle preamble", c.eventsOfBoot(fresh).find((e) => e.ev === "prompt")?.prompt?.includes(PREAMBLE), true);

    const again = await recycle(sid);
    c.eq("(1) a second recycle right after is the same 409 and starts nothing: the fresh engine is the only new boot and is still the live one", [again.status, again.json, boots(), c.bootOf(sid).pid === fresh.pid, await live()], [409, NOT_EXHAUSTED, 2, true, "live"]);
  }, { own: true, env: { LOOM_CONTEXT_WATCH_INTERVAL_MS: "5000" } }),
];

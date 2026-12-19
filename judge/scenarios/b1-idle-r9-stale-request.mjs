// B1 idle round 9: the stale-Request watchdog (TS test idle-watcher-stale-request, card 99d41588): a Request still pending past orchestration.staleRequestMinutes draws one request_escalated event.
// The reference resolves the threshold from the project config but the strict project config schemas do not list the key (orchestrationOverride, mcp/platform.ts:262, which projectConfigOverrideSchema at :612 uses; an uncollected draft run saw the config route answer 400 Unrecognized key), so the 1440-minute default applies and a real wait is a day.
// The judge therefore PLANTS the ages (an editLive write of questions.created_at, the state a day of waiting would leave); it is not a product route. The watcher ticks at its five-second floor and the wait is anchored on the event.
// The rows that must stay quiet are planted first and the stale one last, so the pass that escalates it has already seen every other row.
import { waitFor } from "../lib/client.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { S } from "../lib/runner.mjs";

// With `kinds` set the route ignores managerId and answers daemon-wide (gateway/server.ts:1441-1447); the scenario's own daemon and the questionId keys below are what scope these reads.
const eventsOf = async (c) => ((await c.api.get("/api/orchestration/events?kinds=request_escalated")).json ?? []);
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();

export default [
  S("stale-request-escalation-planted", "a Request planted as pending for 1500 minutes draws one request_escalated event naming it and its age, while an answered one of the same age, a pending one of 1400 minutes and a fresh one draw none", ["question_ask", "POST /api/questions/:id/answer", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const ask = async (title) => {
      const r = (await mgr.orch.call("question_ask", { title, body: `body of ${title}` })).data;
      if (typeof r?.questionId !== "string") throw new Error(`question_ask failed: ${JSON.stringify(r)}`);
      return r.questionId;
    };
    const [stale, answered, under, fresh] = [await ask("pending past the threshold"), await ask("answered, same age"), await ask("pending just under the threshold"), await ask("fresh")];
    c.status("(setup) one Request is answered", await c.api.post(`/api/questions/${answered}/answer`, { note: "ok" }), 200);
    const plant = (id, minutes) => editLive(c, (db) => db.prepare("UPDATE questions SET created_at = ? WHERE id = ?").run(ago(minutes), id));
    plant(answered, 1500);
    plant(under, 1400);
    plant(stale, 1500);
    const escalated = await waitFor(async () => { const e = (await eventsOf(c)).filter((x) => x.detail?.questionId === stale); return e.length ? e : undefined; }, { what: "the request_escalated event of the stale Request", timeoutMs: 60000 }).catch(() => []);
    c.eq("the stale Request drew one request_escalated event naming its title, aged 1500 or 1501 minutes", escalated.map((e) => [e.detail.title, [1500, 1501].includes(e.detail.ageMinutes)]), [["pending past the threshold", true]]);
    c.eq("no other Request was escalated: not the answered one, the 1400-minute one or the fresh one", (await eventsOf(c)).map((e) => e.detail?.questionId).filter((id) => [answered, under, fresh].includes(id)), []);
  }, { own: true, env: { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" } }),
];

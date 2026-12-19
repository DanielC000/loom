// B1 idle round 11: the stale-Request watchdog beyond round 9's single escalation (TS test idle-watcher-stale-request, card 99d41588): the burst, the once-only stamp, the cancelled Request and the busy asker.
// Like round 9 the ages are PLANTED (an editLive write of questions.created_at): the state a day of waiting would leave, not a product route and not a test seam. The cancelled state is NOT planted: the human dismiss route sets it (round 12). The watcher ticks at its five-second floor.
// The three stale Requests are planted in one write so one pass sees them all; the once-only read is anchored on a later marker Request's event (its pass has by then rescanned the earlier ones).
import { waitFor } from "../lib/client.mjs";
import { holdManager } from "../lib/idle.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { S } from "../lib/runner.mjs";

// With `kinds` set the route ignores managerId and answers daemon-wide (gateway/server.ts:1441-1447); the scenario's own daemon and the questionId keys below are what scope these reads.
const eventsOf = async (c) => ((await c.api.get("/api/orchestration/events?kinds=request_escalated")).json ?? []);
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();

export default [
  S("stale-requests-of-a-busy-asker-escalate-as-one-event-each-in-one-pass-once-only-and-a-cancelled-one-never", "three Requests planted as pending past the threshold while their asker is mid-turn each draw exactly one request_escalated event, all from one pass, a later marker Request escalates without re-firing them, and a planted cancelled Request of the same age draws none", ["question_ask", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const ask = async (title) => {
      const r = (await mgr.orch.call("question_ask", { title, body: `body of ${title}` })).data;
      if (typeof r?.questionId !== "string") throw new Error(`question_ask failed: ${JSON.stringify(r)}`);
      return r.questionId;
    };
    const burst = [await ask("burst one"), await ask("burst two"), await ask("burst three")];
    const cancelled = await ask("cancelled and old");
    const marker = await ask("later marker");
    const of = async (id) => (await eventsOf(c)).filter((e) => e.detail?.questionId === id);

    await holdManager(c, mgr, 40000);
    c.status("(setup) the Request is dismissed through the human dismiss route", await c.api.post(`/api/questions/${cancelled}/dismiss`, { reason: "no longer needed" }), 200);
    const dismissed = await c.api.get(`/api/questions/${cancelled}`);
    c.status("(setup) the dismissed Request is readable", dismissed, 200);
    c.eq("(setup) the route left it cancelled", dismissed.json.state, "cancelled");
    // PLANTED: only the ages (an editLive write of questions.created_at) are written by hand; the cancelled state above came from the dismiss route.
    editLive(c, (db) => {
      burst.forEach((id, i) => db.prepare("UPDATE questions SET created_at = ? WHERE id = ?").run(ago(3000 - i * 500), id));
      db.prepare("UPDATE questions SET created_at = ? WHERE id = ?").run(ago(5000), cancelled);
    });
    const firsts = await waitFor(async () => { const e = (await Promise.all(burst.map(of))).map((x) => x[0]); return e.every(Boolean) ? e : undefined; }, { what: "the request_escalated events of the three stale Requests", timeoutMs: 60000 }).catch(() => []);
    c.eq("(1) each of the three stale Requests drew its own event, read by its own id", firsts.map((e) => e?.detail?.title), ["burst one", "burst two", "burst three"]);
    c.eq("(1) all three came from one pass of the watcher (one timestamp)", new Set(firsts.map((e) => e?.ts)).size, 1);
    c.eq("(1) the asker was still mid-turn when they fired", (await c.sessionRow(mgr.sess.id)).busy, true);

    editLive(c, (db) => db.prepare("UPDATE questions SET created_at = ? WHERE id = ?").run(ago(2000), marker));
    await waitFor(async () => ((await of(marker)).length ? true : undefined), { what: "the request_escalated event of the later marker Request", timeoutMs: 60000 });
    c.eq("(2) after a later pass escalated the marker, each earlier Request still has exactly one event", (await Promise.all(burst.map(async (id) => (await of(id)).length))), [1, 1, 1]);
    c.eq("(3) the dismissed Request, planted as old as any, drew no event, and is still cancelled", [(await of(cancelled)).length, (await c.api.get(`/api/questions/${cancelled}`)).json.state], [0, "cancelled"]);
  }, { own: true, env: { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" } }),
];

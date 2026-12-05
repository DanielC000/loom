// B1 REST round 13, the day buckets, the thirty-day window and the retention prune of the session usage history (TS test usage-samples, its byDay, since and prune legs): samples PLANTED in the judge-owned DB, since no route writes one for a past day.
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const DAY = 86_400_000;
const noon = (daysAgo) => { const d = new Date(Date.now() - daysAgo * DAY); d.setUTCHours(12, 0, 0, 0); return d.toISOString(); };
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const totals = (rows) => ({ samples: rows.length, inputTokens: rows.reduce((n, r) => n + r.i, 0), outputTokens: rows.reduce((n, r) => n + r.o, 0), costUsd: r6(rows.reduce((n, r) => n + r.cost, 0)) });
const shape = (t) => ({ samples: t.samples, inputTokens: t.inputTokens, outputTokens: t.outputTokens, costUsd: r6(t.costUsd) });
const days = (rows) => [...new Set(rows.map((r) => r.ts.slice(0, 10)))].sort().map((day) => ({ day, ...totals(rows.filter((r) => r.ts.slice(0, 10) === day)) }));
const dayShape = (b) => ({ day: b.day, ...shape(b) });

export default [
  own("rest-usage-history-buckets-by-day-keeps-a-thirty-day-window-and-the-tick-prunes-past-the-configured-retention", "with samples of six past days planted, GET /api/usage/sessions/history buckets them by day in ascending order with same-day samples summed, the default window leaves out samples older than thirty days while a wider since includes them, and after the sampler's first tick with a thirty-day retention and a sixty-second interval configured the samples older than the retention are gone from the wide read and the rest are unchanged", ["GET /api/usage/sessions/history", "PATCH /api/platform/config"], async (c) => {
    const p = await c.project(c.uniq("usage-days"));
    const agent = await c.agent(p.id, "agent");
    c.status("(setup) the sampler is configured to tick every sixty seconds and keep thirty days", await c.api.patch("/api/platform/config", { config: { usageSampleIntervalMs: 60000, usageSampleRetentionDays: 30 } }), 200);

    const rows = [
      { id: "judge-d1a", sid: "judge-sess-a", ts: noon(1), i: 100, o: 10, cost: 0.5 },
      { id: "judge-d1b", sid: "judge-sess-a", ts: noon(1), i: 50, o: 5, cost: 0.25 },
      { id: "judge-d3", sid: "judge-sess-b", ts: noon(3), i: 200, o: 20, cost: 1 },
      { id: "judge-d20", sid: "judge-sess-b", ts: noon(20), i: 300, o: 30, cost: 1.5 },
      { id: "judge-d40", sid: "judge-sess-c", ts: noon(40), i: 400, o: 40, cost: 2 },
      { id: "judge-d100", sid: "judge-sess-c", ts: noon(100), i: 800, o: 80, cost: 4 },
    ];
    await c.daemon.killEditStart((db) => {
      const ins = db.prepare("INSERT INTO session_usage_samples (id,session_id,project_id,agent_id,model,ts,input_tokens,output_tokens,cache_creation_tokens,cache_read_tokens,cost_usd) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
      for (const r of rows) ins.run(r.id, r.sid, p.id, agent.id, "claude-sonnet-4-5", r.ts, r.i, r.o, 0, 0, r.cost);
    });

    const read = async (since) => (await c.api.get(`/api/usage/sessions/history?projectId=${p.id}${since ? `&since=${encodeURIComponent(new Date(Date.now() - since * DAY).toISOString())}` : ""}`)).json;
    const recent = rows.filter((r) => r.ts >= new Date(Date.now() - 30 * DAY).toISOString());
    const before = await read();
    c.eq("(1) the default window holds the four samples of the last thirty days, summed", shape(before.totals), totals(recent));
    c.eq("(2) byDay is one bucket per day, ascending, the two samples of one day summed", before.byDay.map(dayShape), days(recent));
    const perSession = (list) => [...new Set(list.map((r) => r.sid))].map((sid) => ({ sessionId: sid, role: null, ...totals(list.filter((r) => r.sid === sid)) })).sort((a, b) => b.costUsd - a.costUsd);
    c.eq("(2b) bySession still reports a session whose row no longer exists, with a null role, ranked by cost", before.bySession.map((s) => ({ sessionId: s.sessionId, role: s.role, ...shape(s) })), perSession(recent));
    const wide = await read(200);
    c.eq("(3) a since of two hundred days back includes the planted samples older than thirty days", [shape(wide.totals), wide.byDay.map(dayShape)], [totals(rows), days(rows)]);

    const pruned = await waitFor(async () => { const w = await read(200); return w.totals.samples === recent.length ? w : null; }, { what: "the sampler's first tick pruning the samples past the retention", timeoutMs: 85000 }).catch(() => null);
    c.eq("(4) after the first tick the wide read holds only the samples within the thirty-day retention", pruned ? [shape(pruned.totals), pruned.byDay.map(dayShape)] : null, [totals(recent), days(recent)]);
    c.eq("(4) the default window is unchanged by the prune", shape((await read()).totals), totals(recent));
  }),
];

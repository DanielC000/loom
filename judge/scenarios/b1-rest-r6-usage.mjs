// B1 REST round 6, the session usage history read (TS test usage-samples): the judge writes the engine transcripts' usage lines itself, the sessions' exits sample them, and GET /api/usage/sessions/history aggregates what the samples hold.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const MODEL = "claude-sonnet-4-5";
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const money = (row) => ({ ...row, costUsd: r6(row.costUsd) });
const line = (id, usage) => JSON.stringify({ type: "assistant", uuid: `u-${id}`, timestamp: new Date().toISOString(), message: { id, model: MODEL, role: "assistant", content: [{ type: "text", text: "judge" }], usage } }) + "\n";

export default [
  own("rest-usage-sessions-history-aggregates-the-exit-samples-by-project-agent-day-and-session-and-clamps-its-window", "after three sessions of two projects append usage lines to their own engine transcripts and exit, GET /api/usage/sessions/history reports each breakdown with its exact token sums, cost and cache hit ratio, counts a repeated message id once, ranks by cost, narrows to a project, answers an empty window with zeroed totals and a null ratio, and adds the task partition only for a project that exists", ["GET /api/usage/sessions/history", "POST /api/sessions/:id/stop"], async (c) => {
    const pa = await c.project(c.uniq("usage-a"));
    const pb = await c.project(c.uniq("usage-b"));
    const alpha = await c.agent(pa.id, "alpha");
    const beta = await c.agent(pa.id, "beta");
    const gamma = await c.agent(pb.id, "gamma");
    const sessions = {};
    for (const [key, agent] of [["alpha", alpha], ["beta", beta], ["gamma", gamma]]) sessions[key] = await c.session(agent.id);
    const append = (s, text) => {
      const row = s.row;
      const file = path.join(c.daemon.sandboxHome, ".claude", "projects", row.cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${row.engineSessionId}.jsonl`);
      fs.appendFileSync(file, text);
    };
    const first = line("msg-a1", { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 200, cache_read_input_tokens: 8000 });
    append(sessions.alpha, first + first + line("msg-a2", { input_tokens: 2000, output_tokens: 1000 }));
    append(sessions.beta, line("msg-b1", { input_tokens: 400, output_tokens: 100, cache_creation_input_tokens: 100, cache_read_input_tokens: 400 }));
    append(sessions.gamma, line("msg-g1", { input_tokens: 10000, output_tokens: 2000 }));
    const day0 = new Date().toISOString().slice(0, 10);
    for (const s of Object.values(sessions)) c.status("(setup) the session is stopped", await c.api.post(`/api/sessions/${s.id}/stop`, { mode: "hard" }), 200);
    const read = async (query = "") => (await c.api.get(`/api/usage/sessions/history${query}`)).json;
    const all = await waitFor(async () => { const h = await read(); return h.totals?.samples >= 3 ? h : null; }, { what: "the three exit samples", timeoutMs: 30000 });
    const seenAt = Date.now();
    const day1 = new Date(seenAt).toISOString().slice(0, 10);

    const A = { samples: 2, inputTokens: 3400, outputTokens: 1600, cacheCreationTokens: 300, cacheReadTokens: 8400, costUsd: r6(0.03465 + 0.003195), cacheHitRatio: 8400 / (8400 + 300 + 3400) };
    const B = { samples: 1, inputTokens: 10000, outputTokens: 2000, cacheCreationTokens: 0, cacheReadTokens: 0, costUsd: 0.06, cacheHitRatio: 0 };
    const total = { samples: 3, inputTokens: 13400, outputTokens: 3600, cacheCreationTokens: 300, cacheReadTokens: 8400, costUsd: r6(0.03465 + 0.003195 + 0.06), cacheHitRatio: 8400 / (8400 + 300 + 13400) };
    c.eq("(1) the totals carry the token sums with the repeated message id counted once, the priced cost and the cache hit ratio", money(all.totals), total);
    c.eq("(1) byProject lists the dearer project first with its name and the same measures", all.byProject.map(money), [{ projectId: pb.id, projectName: pb.name, ...B }, { projectId: pa.id, projectName: pa.name, ...A }]);
    const agentRow = (agent, project, m) => ({ agentId: agent.id, agentName: agent.name, projectId: project.id, projectName: project.name, ...m });
    const alphaM = { samples: 1, inputTokens: 3000, outputTokens: 1500, cacheCreationTokens: 200, cacheReadTokens: 8000, costUsd: 0.03465, cacheHitRatio: 8000 / (8000 + 200 + 3000) };
    const betaM = { samples: 1, inputTokens: 400, outputTokens: 100, cacheCreationTokens: 100, cacheReadTokens: 400, costUsd: 0.003195, cacheHitRatio: 400 / (400 + 100 + 400) };
    c.eq("(1) byAgent ranks by cost and names each agent with its owning project", all.byAgent.map(money), [agentRow(gamma, pb, B), agentRow(alpha, pa, alphaM), agentRow(beta, pa, betaM)]);
    c.eq("(1) byDay is one bucket for today's samples with the totals' measures", [all.byDay.length, [day0, day1].includes(all.byDay[0]?.day), money({ ...all.byDay[0], day: undefined })], [1, true, money({ ...total, day: undefined })]);
    const sessRow = (key, agent, project, m) => ({ sessionId: sessions[key].id, role: null, agentId: agent.id, agentName: agent.name, projectId: project.id, projectName: project.name, ...m });
    c.eq("(1) bySession ranks the sessions by cost with their roles and names", all.bySession.map(money), [sessRow("gamma", gamma, pb, B), sessRow("alpha", alpha, pa, alphaM), sessRow("beta", beta, pa, betaM)]);
    c.eq("(1) a window without a task partition carries no byTask, orchestrationOverhead or unattributed", ["byTask" in all, "orchestrationOverhead" in all, "unattributed" in all, all.projectId], [false, false, false, null]);

    const scoped = await read(`?projectId=${pa.id}`);
    c.eq("(2) a project filter narrows the totals and every breakdown to that project and echoes it", [scoped.projectId, money(scoped.totals), scoped.byProject.map((p) => p.projectId), scoped.byAgent.map((a) => a.agentId), scoped.bySession.map((s) => s.sessionId)], [pa.id, A, [pa.id], [alpha.id, beta.id], [sessions.alpha.id, sessions.beta.id]]);
    const everything = await read("?projectId=all");
    c.eq("(2) projectId=all spans every project and echoes null", [everything.projectId, money(everything.totals)], [null, total]);
    const unknown = await read("?projectId=no-such-project");
    c.eq("(2) an unknown project filter is an empty window echoing that id", [unknown.projectId, unknown.totals, unknown.byProject, unknown.byAgent, unknown.byDay, unknown.bySession], ["no-such-project", { samples: 0, inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, costUsd: 0, cacheHitRatio: null }, [], [], [], []]);

    const withTasks = await read(`?projectId=${pa.id}&taskBreakdown=true`);
    c.eq("(3) the task partition for an existing project puts plain taskless sessions under unattributed and none under overhead or a task", [withTasks.byTask, withTasks.orchestrationOverhead, money(withTasks.unattributed)], [[], { samples: 0, inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, costUsd: 0, cacheHitRatio: null }, A]);
    const unscoped = await read("?taskBreakdown=true");
    c.eq("(3) the task partition is not added without a project filter", ["byTask" in unscoped, "unattributed" in unscoped], [false, false]);
    const ghost = await read("?projectId=no-such-project&taskBreakdown=true");
    c.eq("(3) nor for a project that does not exist", ["byTask" in ghost, "unattributed" in ghost], [false, false]);

    await new Promise((r) => setTimeout(r, 100)); // the cutoff below, one ms after the samples were seen, must already be in the past for the daemon's own clock
    const after = new Date(seenAt + 1).toISOString();
    const newer = await read(`?since=${encodeURIComponent(after)}`);
    c.eq("(4) a since cutoff after every sample echoes it and leaves an empty window", [newer.since, newer.totals.samples, newer.totals.cacheHitRatio, newer.byProject, newer.bySession], [after, 0, null, [], []]);
    const older = new Date(Date.now() - 2 * 86400_000).toISOString();
    const widened = await read(`?since=${encodeURIComponent(older)}`);
    c.eq("(4) an earlier cutoff includes them again and echoes it", [widened.since, widened.totals.samples], [older, 3]);
    const near = (iso, ms) => Math.abs(Date.parse(iso) - ms) < 60_000;
    c.eq("(5) a read with no since falls back to about thirty days back", near(all.since, seenAt - 30 * 86400_000), true);
    const junk = await read("?since=not-a-date");
    c.eq("(5) an unparseable since falls back to about thirty days back", near(junk.since, Date.now() - 30 * 86400_000), true);
    const future = await read(`?since=${encodeURIComponent(new Date(Date.now() + 86400_000).toISOString())}`);
    c.eq("(5) a future since falls back to about thirty days back too", near(future.since, Date.now() - 30 * 86400_000), true);
    const ancient = await read(`?since=${encodeURIComponent(new Date(Date.now() - 3 * 365 * 86400_000).toISOString())}`);
    c.eq("(5) a since older than a year is floored at about a year back", near(ancient.since, Date.now() - 365 * 86400_000), true);
  }),
];

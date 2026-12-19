// B1 REST round 13, the task partition of the session usage history (TS test usage-samples, its worker and task legs): a manager's, two workers', a review worker's and a plain session's exit samples land in exactly one of byTask, orchestrationOverhead and unattributed.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const MODEL = "claude-sonnet-4-5";
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const money = (row) => ({ ...row, costUsd: r6(row.costUsd) });
const line = (id, usage) => JSON.stringify({ type: "assistant", uuid: `u-${id}`, timestamp: new Date().toISOString(), message: { id, model: MODEL, role: "assistant", content: [{ type: "text", text: "judge" }], usage } }) + "\n";
const measures = ({ i = 0, o = 0, cc = 0, cr = 0 }) => ({ samples: 1, inputTokens: i, outputTokens: o, cacheCreationTokens: cc, cacheReadTokens: cr, costUsd: r6((i * 3 + o * 15 + cc * 3.75 + cr * 0.3) / 1e6), cacheHitRatio: cr + cc + i === 0 ? null : cr / (cr + cc + i) });
const add = (a, b) => {
  const t = { samples: a.samples + b.samples, inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens, cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens, costUsd: r6(a.costUsd + b.costUsd) };
  const denom = t.cacheReadTokens + t.cacheCreationTokens + t.inputTokens;
  return { ...t, cacheHitRatio: denom === 0 ? null : t.cacheReadTokens / denom };
};

export default [
  own("rest-usage-history-task-partition-puts-each-session-in-exactly-one-of-task-overhead-and-unattributed", "after a manager, two tasked workers, a review worker of one of those tasks and a plain session append usage to their transcripts and exit, GET /api/usage/sessions/history with taskBreakdown for the project ranks the tasks by cost with their title and column, sums the review worker into the task it reviewed, puts the manager's usage under orchestrationOverhead and the plain session's under unattributed, the three together equal the totals, and each session reports its role", ["GET /api/usage/sessions/history", "POST /api/sessions/:id/stop", "worker_spawn"], async (c) => {
    const mgr = await c.manager();
    const p = mgr.p;
    const w1 = await c.worker(mgr, { title: "feat(judge): usage task one" });
    const w2 = await c.worker(mgr, { title: "feat(judge): usage task two" });
    const rv = await mgr.orch.call("worker_spawn", { agentId: w1.agent.id, kickoffPrompt: "judge review", reviewOfTaskId: w1.task.id });
    if (rv.isError || !rv.data?.workerSessionId) throw new Error(`review worker_spawn failed: ${JSON.stringify(rv.data)}`);
    const reviewId = rv.data.workerSessionId;
    await c.idle(reviewId);
    const plainAgent = await c.agent(p.id, "plain");
    const plain = await c.session(plainAgent.id);

    const sessions = { manager: mgr.sess.id, w1: w1.id, w2: w2.id, review: reviewId, plain: plain.id };
    const use = { manager: { i: 5000, o: 1000 }, w1: { i: 2000, o: 400, cc: 100, cr: 1000 }, w2: { i: 4000, o: 1000 }, review: { i: 1000, o: 200 }, plain: { i: 800, o: 100 } };
    for (const [key, id] of Object.entries(sessions)) {
      const row = await c.sessionRow(id);
      const file = path.join(c.daemon.sandboxHome, ".claude", "projects", row.cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${row.engineSessionId}.jsonl`);
      fs.appendFileSync(file, line(`msg-${key}`, { input_tokens: use[key].i, output_tokens: use[key].o, cache_creation_input_tokens: use[key].cc ?? 0, cache_read_input_tokens: use[key].cr ?? 0 }));
    }
    for (const id of [w1.id, w2.id, reviewId, plain.id, mgr.sess.id]) c.status("(setup) the session is stopped", await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }), 200);
    const read = async () => (await c.api.get(`/api/usage/sessions/history?projectId=${p.id}&taskBreakdown=true`)).json;
    const all = await waitFor(async () => { const h = await read(); return h.totals?.samples >= 5 ? h : null; }, { what: "the five exit samples", timeoutMs: 40000 });

    const m = Object.fromEntries(Object.entries(use).map(([k, v]) => [k, measures(v)]));
    const taskOne = add(m.w1, m.review);
    const total = [m.manager, m.w1, m.w2, m.review, m.plain].reduce(add);
    c.eq("(1) the totals are the five sessions' usage together", money(all.totals), total);
    c.eq("(2) byTask ranks the tasks by cost with each title and column, the review worker's usage summed into the task it reviewed", all.byTask.map(money), [
      { taskId: w2.task.id, taskTitle: "feat(judge): usage task two", taskColumnKey: "in_progress", ...m.w2 },
      { taskId: w1.task.id, taskTitle: "feat(judge): usage task one", taskColumnKey: "in_progress", ...taskOne },
    ]);
    c.eq("(3) the manager's usage is the whole orchestrationOverhead", money(all.orchestrationOverhead), m.manager);
    c.eq("(3) the plain session's usage is the whole unattributed bucket", money(all.unattributed), m.plain);
    const parts = [...all.byTask, all.orchestrationOverhead, all.unattributed].reduce((acc, r) => ({ samples: acc.samples + r.samples, inputTokens: acc.inputTokens + r.inputTokens, outputTokens: acc.outputTokens + r.outputTokens, costUsd: r6(acc.costUsd + r.costUsd) }), { samples: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
    c.eq("(4) the task rows, the overhead and the unattributed bucket sum to the totals", parts, { samples: 5, inputTokens: total.inputTokens, outputTokens: total.outputTokens, costUsd: total.costUsd });
    const rows = Object.fromEntries(all.bySession.map((r) => [r.sessionId, { role: r.role, samples: r.samples, inputTokens: r.inputTokens, cacheHitRatio: r.cacheHitRatio }]));
    const want = (role, key) => ({ role, samples: 1, inputTokens: use[key].i, cacheHitRatio: m[key].cacheHitRatio });
    c.eq("(5) bySession reports each session with its role, tokens and cache hit ratio", rows, { [sessions.manager]: want("manager", "manager"), [sessions.w1]: want("worker", "w1"), [sessions.w2]: want("worker", "w2"), [sessions.review]: want("worker", "review"), [sessions.plain]: want(null, "plain") });
  }),
];

// B1 pty round 5: the broken-spawn note a manager gets when a worker's engine never reported a session and then went idle (TS test worker-spawn-broken-taskless).
// Every engine started while the judge withholds SessionStart never reports its session id; the manager is held busy so the note stays in its queue to be read.
import { waitFor } from "../lib/client.mjs";
import { holdManager, queueOf } from "../lib/idle.mjs";
import { withholdSessionStart } from "../lib/never-started.mjs";
import { S } from "../lib/runner.mjs";

const BROKEN = "[loom:worker-spawn-broken]";
const noteOf = async (c, mgr, id) => (await queueOf(c, mgr.sess.id)).map((q) => q.text).filter((t) => t.startsWith(`${BROKEN} worker ${id} `));

export default [
  S("pty-worker-whose-engine-never-reported-a-session-draws-a-broken-spawn-note-with-or-without-a-card", "a worker with a card and a worker spawned without one, each started while the engine withholds SessionStart, go idle with no engine session and each draw exactly one broken-spawn note on the busy manager that names the worker, says it is not a benign idle park and that no engine session was ever established, reports engineSessionId=none, does not claim it will not resolve on its own, tells the manager not to message the worker before verifying and to check the status first and the transcript as the decisive check, and names the card only for the worker that has one", ["worker_spawn", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    await holdManager(c, mgr, 150000);
    withholdSessionStart(c);
    const task = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): worker whose engine never reports", body: "judge body" })).json;
    const spawnOf = async (taskId) => {
      const agent = await c.agent(mgr.p.id, c.uniq("w"));
      const r = await mgr.orch.call("worker_spawn", { agentId: agent.id, ...(taskId ? { taskId } : {}), kickoffPrompt: "judge kickoff" });
      if (r.isError || !r.data?.workerSessionId) throw new Error(`worker_spawn failed: ${JSON.stringify(r.data)}`);
      return r.data.workerSessionId;
    };
    const withCard = await spawnOf(task.id);
    const without = await spawnOf(null);
    const noteWith = (await waitFor(async () => (await noteOf(c, mgr, withCard))[0], { what: "the broken-spawn note of the worker with a card", timeoutMs: 120000 }).catch(() => ""));
    const noteWithout = (await waitFor(async () => (await noteOf(c, mgr, without))[0], { what: "the broken-spawn note of the worker without one", timeoutMs: 120000 }).catch(() => ""));
    c.eq("(setup) neither worker ever had an engine session id, and both are live and idle", await Promise.all([withCard, without].map(async (id) => { const r = await c.sessionRow(id); return [r.engineSessionId, r.processState, r.busy]; })), [[null, "live", false], [null, "live", false]]);
    const facts = (id, note, who) => [
      note.startsWith(`${BROKEN} ${who} went idle WITHOUT ever starting a turn`),
      /NOT a benign idle park/.test(note),
      note.includes("no engine session was ever established"),
      note.includes("engineSessionId=none"),
      note.includes("will not resolve on its own"),
      note.includes("do NOT worker_message it"),
      note.includes(`worker_status({workerSessionId:"${id}"})`),
      note.includes(`worker_transcript ${id} — the DECISIVE check`),
    ];
    const expected = [true, true, true, true, false, true, true, true];
    c.eq("the note of the worker with a card names it, calls it not benign, says no engine session was established, reports none, does not claim it will not resolve, and gives the verify-first remedy order", facts(withCard, noteWith, `worker ${withCard} (task ${task.id})`), expected);
    c.eq("the note of the worker without a card says the same, with no card named", [...facts(without, noteWithout, `worker ${without}`), /\(task /.test(noteWithout)], [...expected, false]);
    const queued = (await queueOf(c, mgr.sess.id)).map((q) => q.text);
    const tagsNaming = (id) => queued.filter((t) => t.includes(id)).map((t) => /^\[loom:[^\]]+\]/.exec(t)?.[0]).sort();
    c.eq("each worker drew exactly one broken-spawn note and no other nudge on the manager", [withCard, without].map((id) => tagsNaming(id)), [[BROKEN], [BROKEN]]);
  }, { own: true, env: { LOOM_READY_FALLBACK_MS: "8000" } }),
];

// B1 MCP round 13: ctxMidTurn on worker_list, worker_status and the worker's own my_context (TS test ctx-mid-turn-field).
import { waitFor } from "../lib/client.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { sleeping } from "../lib/engine-events.mjs";
import { own } from "../lib/runner.mjs";

const shifted = (iso, ms) => new Date(Date.parse(iso) + ms).toISOString();

export default [
  own("mcp-ctx-mid-turn-is-true-only-while-busy-with-a-reading-at-or-after-the-turn-start-on-all-three-reads", "worker_list, worker_status and the worker's own my_context read ctxMidTurn true only while the worker is busy and its stored context reading is at or after its last activity, false for an older reading, an unmeasured one and an idle worker", ["worker_list", "worker_status", "my_context", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): ctx mid turn" });
    const wm = await w.mcp("loom-orchestration");
    await c.idle(w.id);
    const plant = (updatedAt, tokens = 400000) => editLive(c, (db) => db.prepare("UPDATE sessions SET ctx_input_tokens = ?, ctx_turns = 3, ctx_updated_at = ? WHERE id = ?").run(tokens, updatedAt, w.id));
    const reads = async () => {
      const list = (await mgr.orch.call("worker_list")).data.find((x) => x.workerSessionId === w.id);
      const status = (await mgr.orch.call("worker_status", { workerSessionId: w.id })).data;
      const self = (await wm.call("my_context", {})).data;
      return { list, status, self };
    };
    const verdicts = (r) => [r.list?.ctxMidTurn, r.status.ctxMidTurn, r.self.ctxMidTurn];
    const idleAt = (await c.sessionRow(w.id)).lastActivity;

    plant(shifted(idleAt, 3600000));
    const idleFresh = await reads();
    c.eq("(setup) the planted reading is the one read back while the worker is idle", [idleFresh.list?.ctxMeasuredAt, idleFresh.status.busy], [shifted(idleAt, 3600000), false]);
    c.eq("an idle worker reads ctxMidTurn false on all three reads even with a reading after its last activity", verdicts(idleFresh), [false, false, false]);

    c.status("(setup) the worker is told to sleep", await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:SLEEP 120000" }), 200);
    await waitFor(async () => (await c.sessionRow(w.id)).busy === true, { what: "the worker busy" });
    await waitFor(() => sleeping(c.eventsOfBoot(c.bootOf(w.id))), { what: "the worker's engine in its sleeping turn", timeoutMs: 25000 });
    const turnStart = (await c.sessionRow(w.id)).lastActivity;
    const planted = async (updatedAt, tokens) => {
      plant(updatedAt, tokens);
      const r = await reads();
      const again = (await c.sessionRow(w.id)).lastActivity;
      c.eq("(setup) worker_list carries the plant as its measured-at and the turn's last activity did not move", [r.list?.ctxMeasuredAt ?? null, again], [updatedAt, turnStart]);
      return verdicts(r);
    };
    c.eq("a busy worker with a reading an hour after its last activity reads true on all three reads", await planted(shifted(turnStart, 3600000)), [true, true, true]);
    c.eq("a busy worker whose only reading predates its turn reads false on all three reads", await planted(shifted(turnStart, -3600000)), [false, false, false]);
    c.eq("a busy worker whose reading is stamped the same instant as its last activity reads true on all three reads", await planted(turnStart), [true, true, true]);
    c.eq("a busy worker whose reading is a millisecond older than its last activity reads false on all three reads", await planted(shifted(turnStart, -1)), [false, false, false]);
    c.eq("a busy worker with no stored reading at all reads false, not null, on all three reads", await planted(null, null), [false, false, false]);
    c.eq("a busy worker whose reading is a millisecond newer than its last activity reads true on all three reads", await planted(shifted(turnStart, 1)), [true, true, true]);
  }, { own: true }),
];

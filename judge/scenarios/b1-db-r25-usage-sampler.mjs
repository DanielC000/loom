// B1 DB round 25, the session usage sampler (TS test usage-sampler, parts 1 to 4) through GET /api/usage/sessions/history: the daemon's own tick, the tail sample at a session's exit and the boot-time corrective reset and backfill, each fed by usage lines the judge appends to a live session's engine transcript.
// The tick period is set through PATCH /api/platform/config (usageSampleIntervalMs, floor 60 s) and read at boot, so the daemon is restarted once before any session exists. Every wait anchors on a sample row that the history route returns.
// PLANTED: on a killed daemon's database only the reset marker (usage_samples_reset_v1) is deleted and one stale sample is inserted (no route resets a marker or writes a sample), so the next boot runs the one-shot reset, which also clears the backfill marker and re-arms the backfill. The third session's transcript carries one all-zero usage line, so the backfill reads zeros for it (not nothing) and its zero check is reached. A second plant is written later with editLive, a writable handle on the RUNNING daemon's database: one sample, to prove a later boot does not run the reset again.
// Not asserted: the rotation to a new engine id (TS L149 to L158: no route changes a live session's engine id), the restart double-count rule (TS PART 3: a session live across a restart needs a resume that keeps its transcript), the task id columns (pinned by b1-rest-r13-usage-tasks), the retention prune (pinned by b1-rest-r13-usage-days-prune), the incremental reader's chunk cases (TS PART 5 to 7: in-process readers), the ts bucket of a backfilled row.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { editLive, openRead } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const MODEL = "claude-sonnet-4-5";
let seq = 0;
const line = ({ i, o, cc = 0, cr = 0 }) => JSON.stringify({ type: "assistant", uuid: `u-judge-${++seq}`, timestamp: new Date().toISOString(), message: { id: `msg-judge-${seq}`, model: MODEL, role: "assistant", content: [{ type: "text", text: "judge" }], usage: { input_tokens: i, output_tokens: o, cache_creation_input_tokens: cc, cache_read_input_tokens: cr } } }) + "\n";
const meta = (c, key) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null; } finally { db.close(); } };

export default [
  own("db-the-usage-sampler-writes-first-sight-and-incremental-deltas-skips-a-silent-session-samples-the-tail-at-exit-and-rebuilds-after-the-one-shot-reset", "with a sixty second sampler, three sessions' appended usage lines become one first sample each, then only the increment, a session with no usage never gets a row, a stopped session's last lines become its tail sample, and a boot with the markers deleted clears a stale sample once and re-seeds one sample per session from the transcripts", ["GET /api/usage/sessions/history", "PATCH /api/platform/config", "POST /api/sessions/:id/stop", "POST /api/agents/:id/sessions"], async (c) => {
    c.status("(setup) the sampler is set to tick every sixty seconds", await c.api.patch("/api/platform/config", { config: { usageSampleIntervalMs: 60000 } }), 200);
    await c.daemon.restart();
    const p = await c.project(c.uniq("usage-sampler"));
    const agent = await c.agent(p.id, "agent");
    const s1 = await c.session(agent.id);
    const s2 = await c.session(agent.id);
    const s3 = await c.session(agent.id);
    const append = async (id, ...usages) => {
      const row = await c.sessionRow(id);
      fs.appendFileSync(path.join(c.daemon.sandboxHome, ".claude", "projects", row.cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${row.engineSessionId}.jsonl`), usages.map(line).join(""));
    };
    const read = async () => (await c.api.get(`/api/usage/sessions/history?projectId=${p.id}`)).json;
    const sums = (h) => Object.fromEntries(h.bySession.map((s) => [s.sessionId, [s.samples, s.inputTokens, s.outputTokens, s.cacheCreationTokens, s.cacheReadTokens]]));
    /** Waits for the history to satisfy `test`; a timeout is not a failure here, the caller's comparison then fails on what the route holds. */
    const until = (test, what, timeoutMs = 150000) => waitFor(async () => { const h = await read(); return test(sums(h)) ? h : null; }, { what, timeoutMs }).catch(read);

    await append(s1.id, { i: 600, o: 250, cc: 120, cr: 60 }, { i: 400, o: 150, cc: 80, cr: 40 });
    await append(s2.id, { i: 700, o: 300 });
    await append(s3.id, { i: 0, o: 0 });
    const first = await until((s) => s[s1.id]?.[0] >= 1 && s[s2.id]?.[0] >= 1, "the first tick's samples of the two sessions with usage");
    c.eq("(1) the first tick writes one sample per session with usage, each the whole cumulative of its transcript (TS L125 to L132)", [sums(first)[s1.id], sums(first)[s2.id]], [[1, 1000, 400, 200, 100], [1, 700, 300, 0, 0]]);

    await append(s1.id, { i: 300, o: 120, cc: 60, cr: 30 });
    await until((s) => s[s1.id]?.[0] >= 2, "the second tick's sample of the first session");
    await append(s2.id, { i: 100, o: 50 });
    const grown = await until((s) => s[s2.id]?.[0] >= 2, "the next tick's sample of the second session");
    c.eq("(2) a later tick writes only the increment: two samples summing to the new cumulative, not the cumulative again (TS L136 to L142)", [sums(grown)[s1.id], sums(grown)[s2.id]], [[2, 1300, 520, 260, 130], [2, 800, 350, 0, 0]]);
    c.eq("(3) a session with no usage has no sample after several ticks, and an unchanged tick adds no row (TS L144 to L147)", [sums(grown)[s3.id] ?? null, sums(grown)[s1.id][0]], [null, 2]);

    await append(s1.id, { i: 50, o: 20 });
    c.status("(setup) the first session is stopped with usage not yet sampled", await c.api.post(`/api/sessions/${s1.id}/stop`, { mode: "hard" }), 200);
    const tail = await until((s) => s[s1.id]?.[1] === 1350, "the tail sample of the stopped session");
    c.eq("(4) the stopped session's last lines are sampled once at its exit: three samples summing to the cumulative (TS L160 to L166)", sums(tail)[s1.id], [3, 1350, 540, 260, 130]);

    const zeroDay = new Date().toISOString();
    await c.daemon.killEditStart((db) => {
      db.prepare("DELETE FROM app_meta WHERE key = 'usage_samples_reset_v1'").run();
      db.prepare("INSERT INTO session_usage_samples (id,session_id,project_id,agent_id,model,ts,input_tokens,output_tokens,cache_creation_tokens,cache_read_tokens,cost_usd) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run("judge-stale", s3.id, p.id, agent.id, MODEL, zeroDay, 99999, 1, 0, 0, 9);
    });
    const rebuilt = await until((s) => s[s1.id]?.[0] >= 1 && s[s2.id]?.[0] >= 1, "the backfill's samples of the two sessions with usage", 20000);
    c.eq("(5) a boot with the reset marker gone clears the stale sample, re-seeds one per session with usage, none for zero (TS L258, L261, L351-L353, L366)", sums(rebuilt), { [s1.id]: [1, 1350, 540, 260, 130], [s2.id]: [1, 800, 350, 0, 0] });
    c.eq("(5) and both markers are stamped again (TS L259, L354)",[typeof meta(c, "usage_samples_reset_v1"), typeof meta(c, "usage_backfill_done")], ["string", "string"]);

    editLive(c, (db) => db.prepare("INSERT INTO session_usage_samples (id,session_id,project_id,agent_id,model,ts,input_tokens,output_tokens,cache_creation_tokens,cache_read_tokens,cost_usd) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run("judge-survivor", s3.id, p.id, agent.id, MODEL, zeroDay, 5, 5, 0, 0, 0));
    await c.daemon.restart();
    const again = await until((s) => s[s3.id]?.[0] >= 1, "the sample planted after the reset, after the later boot", 20000);
    c.eq("(6) a later boot runs neither the reset nor the backfill: the later sample survives, no re-seed (TS L273-L274, L360-L361)",sums(again), { ...sums(rebuilt), [s3.id]: [1, 5, 5, 0, 0] });
  }),
];

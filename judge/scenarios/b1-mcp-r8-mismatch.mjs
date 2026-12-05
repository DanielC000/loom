// B1 MCP round 8: the worker_list / worker_status lastMismatch field (TS test worker-mismatch-generic-signal).
// The fake engine's FAKE:REPORT_AS directive makes one prompt's hook report the previous typed prompt (replay), the previous one followed by this one (fusion) or the previous one between stray text (remainder).
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const soon = async (fn, what, timeoutMs = 20000) => { try { return await waitFor(fn, { what, timeoutMs }); } catch { return null; } };

export default [
  S("mcp-worker-reads-a-replayed-fused-or-unmatched-prompt-as-one-lastmismatch-that-follows-the-latest-and-a-clean-worker-as-null", "worker_list and worker_status read lastMismatch null on a worker that never mismatched; read kind replay on a worker whose engine reported its previous prompt again, fusion on one that reported the previous prompt fused with the new one and unmatched on one that reported the previous prompt between stray text, each with a whole number gen and an at inside the window of the message, the named replay and fusion fields agreeing with the generic one and being null where the kind differs; a later mismatch of another kind replaces the earlier one with a later gen", ["worker_message", "worker_list", "worker_status"], async (c) => {
    const p = await c.project(c.uniq("mm"), { config: { orchestration: { maxConcurrentWorkers: 8 } } });
    const mgr = await c.manager(p);
    const mk = async (title) => { const w = await c.worker(mgr, { title }); await c.idle(w.id); return w; };
    const say = async (w, text) => {
      const seen = c.promptsOf(w.id).length;
      const sent = await mgr.orch.call("worker_message", { workerSessionId: w.id, message: text });
      if (sent.isError) throw new Error(`worker_message: ${JSON.stringify(sent.data)}`);
      await soon(() => c.promptsOf(w.id).length > seen && c.promptsOf(w.id).some((x) => x.includes(text)), `the engine taking "${text}"`);
      await c.idle(w.id);
    };
    const rowOf = async (w) => (await mgr.orch.call("worker_list")).data.find((r) => r.workerSessionId === w.id);
    const statusOf = async (w) => (await mgr.orch.call("worker_status", { workerSessionId: w.id })).data;
    const seenMismatch = async (w, kind) => soon(async () => { const s = await statusOf(w); return s?.lastMismatch?.kind === kind ? s : null; }, `a ${kind} mismatch on the worker`);

    const clean = await mk("feat(judge): a clean worker");
    await say(clean, "an ordinary turn");
    c.check("(setup) the clean worker's engine took the ordinary turn before it is read", c.promptsOf(clean.id).some((x) => x.includes("an ordinary turn")), JSON.stringify(c.promptsOf(clean.id).map((x) => x.slice(0, 40))));
    const r0 = await rowOf(clean);
    c.eq("(1) a worker that never mismatched reads lastMismatch null in worker_list and worker_status", [r0?.lastMismatch, (await statusOf(clean)).lastMismatch], [null, null]);
    c.eq("(1) and lastMismatchNoticeSuppressed null in both, not a zero-count record", [r0?.lastMismatchNoticeSuppressed, (await statusOf(clean)).lastMismatchNoticeSuppressed], [null, null]);

    const check = async (label, kind, row, status, startedAt) => {
      c.eq(`${label} worker_list reads the kind`, row?.lastMismatch?.kind, kind);
      c.eq(`${label} its gen is the third write: the kickoff, the earlier turn and this one`, row?.lastMismatch?.gen, 3);
      c.check(`${label} its gen is a whole number and its at lies inside the window of the message`, Number.isInteger(row?.lastMismatch?.gen) && typeof row?.lastMismatch?.at === "number" && row.lastMismatch.at >= startedAt && row.lastMismatch.at <= Date.now(), JSON.stringify(row?.lastMismatch));
      c.eq(`${label} worker_status reads the same kind, gen and at`, [status?.lastMismatch?.kind, status?.lastMismatch?.gen, status?.lastMismatch?.at], [kind, row?.lastMismatch?.gen, row?.lastMismatch?.at]);
      await new Promise((r) => setTimeout(r, 60));
      c.eq(`${label} a later read still carries the same at, so it was taken at detection and not at the read`, (await statusOf({ id: row?.workerSessionId })).lastMismatch?.at, row?.lastMismatch?.at);
    };

    const rep = await mk("feat(judge): a replaying worker");
    await say(rep, "the replayed turn");
    const t1 = Date.now();
    await say(rep, "the turn that gets replayed FAKE:REPORT_AS replay");
    const s1 = await seenMismatch(rep, "replay");
    await check("(2) a replayed prompt:", "replay", await rowOf(rep), s1, t1);
    c.check("(2) the named replay field agrees on the gen and the named fusion field is null", s1?.lastMismatchReplay?.gen === s1?.lastMismatch?.gen && s1?.lastMismatchFusion === null, JSON.stringify([s1?.lastMismatchReplay, s1?.lastMismatchFusion]));

    const fus = await mk("feat(judge): a fusing worker");
    await say(fus, "the fused turn");
    const t2 = Date.now();
    await say(fus, "the turn fused with it FAKE:REPORT_AS fusion");
    const s2 = await seenMismatch(fus, "fusion");
    await check("(3) a fused prompt:", "fusion", await rowOf(fus), s2, t2);
    c.check("(3) the named fusion field agrees on the gen and the named replay field is null", s2?.lastMismatchFusion?.gen === s2?.lastMismatch?.gen && s2?.lastMismatchReplay === null, JSON.stringify([s2?.lastMismatchReplay, s2?.lastMismatchFusion]));

    const rem = await mk("feat(judge): a remainder worker");
    await say(rem, "the surrounded turn");
    const t3 = Date.now();
    await say(rem, "the turn reported between stray text FAKE:REPORT_AS remainder");
    const s3 = await seenMismatch(rem, "unmatched");
    await check("(4) a prompt reported between stray text:", "unmatched", await rowOf(rem), s3, t3);
    c.check("(4) neither named field reads set, so the generic one is the only place the mismatch shows", s3?.lastMismatchReplay === null && s3?.lastMismatchFusion === null, JSON.stringify([s3?.lastMismatchReplay, s3?.lastMismatchFusion]));

    await say(rem, "a clean turn to be replayed by the next one");
    await say(rem, "the next turn FAKE:REPORT_AS replay");
    const s4 = await seenMismatch(rem, "replay");
    c.check("(5) a later mismatch of another kind replaces the earlier unmatched one, with a later gen", !!s4 && s4.lastMismatchReplay?.gen === s4.lastMismatch.gen && s4.lastMismatch.gen > s3.lastMismatch.gen, JSON.stringify([s3?.lastMismatch, s4?.lastMismatch]));
  }),
];

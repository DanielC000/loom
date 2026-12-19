// B1 idle round 11: the completed-turn guard of the confirm window on its own (TS test kickoff-confirm-pending-field-expiry, the turnSeq half of withinKickoffConfirmWindow; round 10's m8254 survivor).
// A worker that completed a turn, was stopped and resumed (POST /api/sessions/:id/resume) has a fresh engine whose first turn has not started (so the started-turn guard is false) while its row keeps its completed-turn count. A large message held back at that engine marks its composer as large, the state of an unconfirmed kickoff, but the field must read null.
import { waitFor } from "../lib/client.mjs";
import { calm } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const SCALE_ABOVE_CHARS = 8000;
const held = `FAKE:HOLD_CONFIRM 40000 FAKE:LATE_TRANSCRIPT ${"k".repeat(12000)}`;
const rowOf = async (mgr, id) => (await mgr.orch.call("worker_list")).data.find((r) => r.workerSessionId === id);

export default [
  S("mcp-large-held-message-after-a-completed-turn-and-a-resume-reads-no-pending-field-and-no-stop-warning", "a resumed worker that completed a turn before its stop, and whose engine holds back a large message, reads no kickoffConfirmPending on worker_list and worker_status while its composer is marked large, and its stop carries no warning", ["worker_list", "worker_status", "worker_stop", "worker_message", "POST /api/sessions/:id/resume"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("kcr"), { config: { orchestration: { maxConcurrentWorkers: 2 } } }));
    const w = await c.worker(mgr, { title: "feat(judge): completed turn then resumed" });
    await c.idle(w.id);
    await calm(c, w.id);
    c.eq("(setup) the first turn completed", (await rowOf(mgr, w.id))?.neverCompletedTurn, false);
    c.eq("(setup) the worker stopped", (await mgr.orch.call("worker_stop", { workerSessionId: w.id })).data.stopped, true);
    await waitFor(async () => ((await c.sessionRow(w.id))?.processState !== "live" ? true : null), { what: "the worker stopped" });
    const before = c.bootCount(w.id);
    c.status("(setup) the worker resumes", await c.api.post(`/api/sessions/${w.id}/resume`, {}), 200);
    await c.bootAfter(w.id, before);
    await waitFor(async () => { const r = await c.sessionRow(w.id); return r?.processState === "live" && r?.busy === false ? true : null; }, { what: "the resumed worker idle", timeoutMs: 40000 });

    const sent = await mgr.orch.call("worker_message", { workerSessionId: w.id, text: held });
    c.check("(setup) the large message was accepted", sent.isError !== true, JSON.stringify(sent.data)?.slice(0, 300));
    const row = await waitFor(async () => { const r = await rowOf(mgr, w.id); return r?.composerDirtyLen > SCALE_ABOVE_CHARS ? r : null; }, { what: "the composer of the resumed worker marked large by the give-up", timeoutMs: 40000 });
    c.check("(setup) the resumed worker's size is above the scale threshold while its confirmation is held", row?.composerDirtyLen > SCALE_ABOVE_CHARS, JSON.stringify(row)?.slice(0, 300));
    c.eq("(1) worker_list reads no pending field: the worker has a completed turn", row?.kickoffConfirmPending, null);
    c.eq("(1) and worker_status reads none either", (await mgr.orch.call("worker_status", { workerSessionId: w.id })).data.kickoffConfirmPending, null);
    const stopped = (await mgr.orch.call("worker_stop", { workerSessionId: w.id })).data;
    c.eq("(2) the stop still stops the worker", stopped.stopped, true);
    c.check("(2) and carries no warning key although the size is large", !("kickoffConfirmPendingWarning" in stopped), JSON.stringify(stopped));
  }, { own: true, env: { LOOM_GIVE_UP_HOLD_MS: "3000" } }),
];

// B1 pty round 6, a worker report held behind a recycling manager (TS test recycle-purges-stale-context-nudge, its negative proof (c); primary's recycle-worker-report-reaches-successor).
// A real worker_report (a durable record, re-minted from the durable records) and a human composer line (a non-durable entry, carried by the flushed-entry loop, TS L117) are queued behind the retired manager's busy turn,
// carried onto its successor and each delivered once as the successor's own turn after its kickoff turn has ended.
import { waitFor } from "../lib/client.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { afterQueued, occurrencesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const REPORT = "REPORT-HELD-ACROSS-RECYCLE-JUDGE";
const COMPOSER = "COMPOSER-LINE-HELD-ACROSS-RECYCLE-JUDGE";
const SLEEP = "FAKE:SLEEP 30000";
const sessionsOf = async (c) => (await c.api.get("/api/sessions")).json;

export default [
  S("pty-worker-report-held-behind-a-recycling-manager-reaches-its-successor-once-after-the-successors-kickoff-turn-ends-and-the-retired-manager-never", "a worker report queued behind a busy manager that then recycles is delivered once to the successor, as its own turn after the successor's kickoff turn ended, together with a held human composer line (also once); the retired manager's prompts do not carry it once its engine exited (no mutant kills that last check)", ["POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): worker whose report is held across a recycle" });
    await c.idle(w.id);
    await c.idle(mgr.sess.id);
    c.status("(setup) the manager is told to sleep", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: SLEEP }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id)).busy === true, { what: "the manager busy" });
    const rep = await (await w.mcp()).call("worker_report", { status: "done", summary: REPORT, noChanges: true });
    c.eq("(setup) the report is held for the busy manager", rep.data?.deliveryStatus, "queued");
    const mgrBoot = c.bootOf(mgr.sess.id);
    const mgrPid = mgrBoot?.pid;
    c.status("(setup) a human composer line is held behind the busy manager too", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: COMPOSER }), 200);
    const result = (await mgr.orch.call("recycle_me", { continuationPrompt: "successor: carry on, one worker in flight" })).data;
    const successor = await waitFor(async () => (await sessionsOf(c)).find((s) => s.recycledFrom === mgr.sess.id && s.processState === "live"), { what: "the live successor of the manager", timeoutMs: 60000 });
    c.eq("(setup) recycle_me answers the successor with no error", [result.error ?? null, result.newManagerSessionId], [null, successor.id]);
    await waitFor(() => c.bootOf(successor.id), { what: "the successor's engine boot", timeoutMs: 60000 });
    await c.idle(successor.id);
    await waitFor(() => occurrencesOf(c.promptsOf(successor.id), REPORT) > 0 && occurrencesOf(c.promptsOf(successor.id), COMPOSER) > 0, { what: "the held report and composer line reaching the successor", timeoutMs: 60000 }).catch(() => null);
    await afterQueued(c, successor.id);
    const turns = c.promptsOf(successor.id);
    c.eq("the non-durable composer line (no delivery callback, carried by the flushed-entry loop) reached the successor exactly once", occurrencesOf(turns, COMPOSER), 1);
    c.eq("that composer line is delivered whole", turns.filter((t) => t.includes(COMPOSER)).map((t) => t.trim()), [COMPOSER]);
    const reportTurns = turns.map((t, i) => (t.includes(REPORT) ? i : -1)).filter((i) => i >= 0);
    c.eq("the report reached the successor exactly once", occurrencesOf(turns, REPORT), 1);
    c.check("the report is a turn of its own after the successor's kickoff turn ended, not part of the kickoff", reportTurns.length === 1 && reportTurns[0] > 0 && turns[0].includes("successor: carry on") && !turns[0].includes(REPORT), JSON.stringify({ reportTurns, first: turns[0]?.slice(0, 200) }));
    c.check("(setup) the manager's engine pid is known", mgrPid !== undefined, String(mgrPid));
    await waitFor(() => c.engineGone(mgrPid), { what: "the retired manager's engine exited", timeoutMs: 40000 });
    const retiredRaw = rawInputOf(c.eventsOfBoot(mgrBoot));
    c.eq("no byte of the report reached the retired manager's terminal, read once its engine had exited (its sleep command, in the same log, is the control)", [retiredRaw.includes(REPORT), retiredRaw.includes(SLEEP)], [false, true]);
  }),
];

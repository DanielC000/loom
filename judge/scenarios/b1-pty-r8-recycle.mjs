// B1 pty round 8, what a manager's recycle leaves behind (TS test recycle-purges-stale-context-nudge, its purge of the ordinary context nudge and of the emergency redirect).
// A busy manager is measured over the emergency floor mid-turn: the watcher queues the ordinary nudge and the emergency redirect behind its sleeping turn, and the redirect's own interrupt settle is stretched to 40 s (own daemon, LOOM_REDIRECT_SETTLE_MS)
// so recycle_me runs while both are still queued. A worker report queued behind the same turn is the control: it is carried.
import { waitFor } from "../lib/client.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { queueOf } from "../lib/idle.mjs";
import { afterQueued, occurrencesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { setContext } from "../lib/usage.mjs";

const NUDGE = "[loom:context]";
const EMERGENCY = "[loom:context-emergency:redirect]";
const REPORT = "REPORT-QUEUED-BESIDE-THE-CONTEXT-TEXTS-JUDGE";
const SLEEP = "FAKE:SLEEP 60000";
const OPTS = { own: true, env: { LOOM_CONTEXT_WATCH_INTERVAL_MS: "5000", LOOM_REDIRECT_SETTLE_MS: "40000" } };

export default [
  S("pty-manager-recycled-while-its-context-nudge-and-emergency-redirect-are-still-queued-hands-its-successor-neither-and-still-hands-it-the-queued-report", "a busy manager measured at 92% mid-turn holds the ordinary context nudge, the emergency redirect and a worker report queued; after recycle_me its successor is never given the nudge or the redirect, is given the report once, and the retired manager's terminal never received either text", ["recycle_me", "worker_report", "events_search", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): worker whose report is queued beside the context texts" });
    await c.idle(w.id);
    await c.idle(mgr.sess.id);
    c.status("(setup) the manager is told to sleep", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: SLEEP }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id)).busy === true, { what: "the manager busy" });
    const rep = await (await w.mcp()).call("worker_report", { status: "done", summary: REPORT, noChanges: true });
    c.eq("(setup) the report is held for the busy manager", rep.data?.deliveryStatus, "queued");
    await setContext(c, mgr.sess.id, { inputTokens: 920_000, model: "claude-opus-4-8", midTurn: true });
    const held = async () => (await queueOf(c, mgr.sess.id)).map((e) => e.text);
    const both = await waitFor(async () => { const q = await held(); return q.some((t) => t.includes(EMERGENCY)) && q.some((t) => t.includes(`${NUDGE} `)) ? q : null; }, { what: "the emergency redirect and the ordinary nudge queued", timeoutMs: 60000 }).catch(() => []);
    c.eq("(setup) the queue holds the emergency redirect, the ordinary nudge and the report, one each", [both.filter((t) => t.includes(EMERGENCY)).length, both.filter((t) => t.includes(`${NUDGE} `)).length, both.filter((t) => t.includes(REPORT)).length], [1, 1, 1]);
    const retiredPid = c.bootOf(mgr.sess.id)?.pid;

    const result = (await mgr.orch.call("recycle_me", { continuationPrompt: "successor: carry on, one worker in flight" })).data;
    const successor = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === mgr.sess.id && s.processState === "live"), { what: "the live successor of the manager", timeoutMs: 60000 });
    c.eq("(setup) recycle_me answers the successor with no error", [result.error ?? null, result.newManagerSessionId], [null, successor.id]);
    await waitFor(() => c.bootOf(successor.id), { what: "the successor's engine boot", timeoutMs: 60000 });
    await c.idle(successor.id);
    await waitFor(() => occurrencesOf(c.promptsOf(successor.id), REPORT) > 0, { what: "the held report reaching the successor", timeoutMs: 60000 }).catch(() => null);
    await afterQueued(c, successor.id);
    const turns = c.promptsOf(successor.id);
    c.eq("the successor was given the queued report once", occurrencesOf(turns, REPORT), 1);
    c.eq("the successor was never given the ordinary context nudge or the emergency redirect", [occurrencesOf(turns, `${NUDGE} `), occurrencesOf(turns, EMERGENCY)], [0, 0]);

    await waitFor(() => c.engineGone(retiredPid), { what: "the retired manager's engine exited", timeoutMs: 40000 });
    const retired = rawInputOf(c.eventsOfBoot(c.bootOf(mgr.sess.id)));
    c.eq("the retired manager's terminal never received either text or the report (its sleep command, in the same log, is the control)", [retired.includes(SLEEP), retired.includes(`${NUDGE} `), retired.includes(EMERGENCY), retired.includes(REPORT)], [true, false, false, false]);
  }, OPTS),
];

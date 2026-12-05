// B1 DB round 13, a manager recycle's ownership-transfer steps (TS test recycle-manager-ownership-transfer-halt).
// A failing step is PLANTED through a BEFORE UPDATE trigger on wakes (see lib/halted-recycle.mjs); the other steps run for real.
import { waitFor } from "../lib/client.mjs";
import { FAILED, nudged, onceFired, plant, plantOnce, settleMarker, triggerCount, wakesOf } from "../lib/halted-recycle.mjs";
import { eventsOf, exited, nextOf, rowOf } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";

/** A manager with one live worker, one wake and one pending question. */
async function fleet(c, note) {
  const mgr = await c.manager();
  const w = await c.worker(mgr);
  const tasks = c.mcp(mgr.sess, "loom-tasks");
  await tasks.init();
  c.check("(setup) the manager's wake is scheduled", !(await tasks.call("wake_me", { minutes: 600, note })).isError);
  const wake = (await wakesOf(c, mgr.sess.id)).find((x) => x.note === note);
  const q = (await mgr.orch.call("question_ask", { title: `question of ${note}`, body: "judge" })).data.questionId;
  c.check("(setup) the wake and the question exist", !!wake && typeof q === "string", JSON.stringify([wake, q]));
  return { mgr, w, wake, q };
}
const parentOf = async (c, id) => (await c.api.get("/api/sessions")).json.find((s) => s.id === id)?.parentSessionId;
const questionOwner = async (c, q) => (await c.api.get(`/api/questions/${q}`)).json?.sessionId;
const completeOf = async (c, b) => (await eventsOf(c, "recycle_complete")).filter((e) => e.managerSessionId === b.id);
const failedOf = async (c, b) => (await eventsOf(c, "recycle_ownership_transfer_failed")).filter((e) => e.managerSessionId === b.id);

export default [
  own("db-recycle-a-wake-step-that-fails-once-is-retried-and-the-recycle-completes-clean", "a manager recycle whose wake move fails once is retried: it answers the successor with no halt, files a complete event without failed steps and no transfer-failed event, and the worker, wake and question all belong to the successor", ["recycle_me", "wake_me", "question_ask", "GET /api/sessions", "GET /api/questions/:id", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const { mgr, w, wake, q } = await fleet(c, "wake that fails once");
    plantOnce(c);
    c.eq("(setup) the one-shot fault has not fired yet", onceFired(c), 0);
    const result = (await mgr.orch.call("recycle_me", { continuationPrompt: "successor: transient wake failure" })).data;
    const b = await nextOf(c, mgr.sess.id);
    c.eq("the planted fault fired exactly once, so the retry is what moved the wake", onceFired(c), 1);
    c.eq("recycle_me answers the successor with no halt and no failed step", [result.error ?? null, result.newManagerSessionId === b.id, result.halted ?? null, result.failedSteps ?? null], [null, true, null, null]);
    const complete = await completeOf(c, b);
    c.eq("one complete event is filed under the successor with the worker count and no failed steps", [complete.length, complete[0]?.detail?.reparentedWorkers, complete[0]?.detail?.failedSteps ?? null], [1, 1, null]);
    c.eq("no transfer-failed event is filed under the successor", (await failedOf(c, b)).length, 0);
    c.eq("the worker, the wake and the question all belong to the successor", [await parentOf(c, w.id), (await wakesOf(c, b.id)).map((x) => x.id), (await wakesOf(c, mgr.sess.id)).length, await questionOwner(c, q)], [b.id, [wake.id], 0, b.id]);
    const ctl = await fleet(c, "control wake that keeps failing");
    plant(c);
    await ctl.mgr.orch.call("recycle_me", { continuationPrompt: "successor: control halted recycle" });
    const ctlNext = await nextOf(c, ctl.mgr.sess.id);
    c.eq("(control) the same read sees one transfer-failed event under a second manager's successor once the permanent plant makes its wake step fail, and still none under the first successor", [(await failedOf(c, ctlNext)).length, (await failedOf(c, b)).length], [1, 0]);
  }),

  own("db-recycle-a-wake-step-that-keeps-failing-halts-the-recycle-and-strands-only-the-wake", "a manager recycle whose wake move keeps failing halts: the complete event names the wakes step with the true worker count, the transfer-failed event names only the wake as stranded, the worker and question moved, both managers get the failure nudge, and the predecessor stays live with the wake and a cleared settle marker while an ordinary recycle's predecessor holds its marker and is retired", ["recycle_me", "wake_me", "question_ask", "GET /api/sessions", "GET /api/questions/:id", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const ctl = await c.manager();
    const { mgr, w, wake, q } = await fleet(c, "wake that keeps failing");
    plant(c);
    c.eq("(setup) the trigger is planted", triggerCount(c), 1);
    const result = (await mgr.orch.call("recycle_me", { continuationPrompt: "successor: permanent wake failure" })).data;
    const b = await nextOf(c, mgr.sess.id);
    c.eq("recycle_me answers the successor, halted, with the wakes step as the failed one, and the successor is live", [result.error ?? null, result.newManagerSessionId === b.id, result.halted, result.failedSteps, b.processState], [null, true, true, ["wakes"], "live"]);
    await waitFor(async () => (await rowOf(c, b.id))?.reachedReadyAt, { what: "the successor reaching ready", timeoutMs: 40000 });
    const complete = await completeOf(c, b);
    c.eq("exactly one complete event names the wakes step and still reports the true worker count", [complete.length, complete[0]?.detail?.failedSteps, complete[0]?.detail?.reparentedWorkers], [1, ["wakes"], 1]);
    const failed = await failedOf(c, b);
    c.eq("exactly one transfer-failed event names only the wake as stranded: no stranded worker, no stranded question", [failed.length, failed[0]?.detail?.failedSteps, failed[0]?.detail?.strandedWakeIds, failed[0]?.detail?.strandedWorkerIds, failed[0]?.detail?.strandedQuestionIds], [1, ["wakes"], [wake.id], [], []]);
    c.eq("the worker and the question moved to the successor while the wake stayed with the predecessor, and the successor is recycled from it", [await parentOf(c, w.id), await questionOwner(c, q), (await wakesOf(c, mgr.sess.id)).map((x) => x.id), (await wakesOf(c, b.id)).length, b.recycledFrom], [b.id, b.id, [wake.id], 0, mgr.sess.id]);
    c.eq("the predecessor's settle marker was cleared by the halt", settleMarker(c, mgr.sess.id), null);
    const old = await nudged(c, mgr.sess.id, FAILED);
    c.check("the predecessor got the failure nudge naming the successor and the stranded wake", !!old && old.includes(b.id.slice(0, 8)) && old.includes(wake.id.slice(0, 8)), String(old).slice(0, 300));
    const fresh = await nudged(c, b.id, FAILED);
    c.check("the successor got the correcting nudge and it says the worker move succeeded", !!fresh && fresh.includes("CORRECTION") && fresh.includes("Worker re-parenting itself DID succeed"), String(fresh).slice(0, 300));

    const ok = (await ctl.orch.call("recycle_me", { continuationPrompt: "successor: ordinary recycle" })).data;
    const ctlNext = await nextOf(c, ctl.sess.id);
    c.eq("(control) an ordinary recycle under the same planted trigger answers the successor without a halt and its predecessor holds the settle marker naming the successor", [ok.error ?? null, ok.halted ?? null, settleMarker(c, ctl.sess.id) === ctlNext.id], [null, null, true]);
    c.eq("(control) the ordinary recycle's predecessor is retired by the settle and the marker clears, while the halted predecessor is still live with its marker clear", [await exited(c, ctl.sess.id, "the ordinary predecessor exiting"), settleMarker(c, ctl.sess.id), (await rowOf(c, mgr.sess.id))?.processState, (await failedOf(c, ctlNext)).length], [true, null, "live", 0]);
  }),
];

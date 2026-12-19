// DB B1 round 21: the boot sweep's finalize-withheld notice for a project with NO live manager, and its delivery on the resumed manager's first orchestration call (TS test watermark-finalize-withheld, NO_LIVE_MANAGER_DEFERS and the garbage-marker half of MALFORMED_MARKER_RECOVERS).
// The TS test calls reconcileOrchestrationOnBoot in process over a project whose manager row is not live. Here the subject project's manager is hard-stopped before the daemon is stopped, so the restart does not resume it (asserted: its row stays exited), and the stored marker is PLANTED as garbage bytes next to a corrupt watermark row.
// The anchor of every read: an anchor worker of another project is landed by hand while the daemon is down, so its merge_done is the boot's own positive fact that the sweep got past both subject workers (the sweep visits newest activity first and the subject workers are stopped last, reference db.ts:7893-7898).
// PLANTED: the corrupt watermark row, the garbage marker row, the hand landing of the anchor worker.
import { own } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { doneWorker, forWorker, landByHand, trustedFixture } from "../lib/fsgit.mjs";
import { metaOf, plantMeta, wKey } from "../lib/mainline.mjs";
import { exited, rowOf } from "../lib/never-started.mjs";

const TAG = "[loom:watermark-finalize-withheld]";
const skipKey = (projectId) => `watermark-finalize-skip:${projectId}:primary`;

export default [
  own("db-boot-sweep-with-no-live-manager-files-the-withheld-event-over-a-garbage-marker-holds-the-nudge-and-delivers-it-once-on-the-resumed-managers-first-orchestration-call", "over a garbage marker row and a corrupt watermark row a boot with the subject project's manager stopped files one withheld event and replaces the garbage with an undelivered marker and nobody is told, and the manager resumed afterwards is told once on its first orchestration call and the marker is then claimed", ["POST /api/sessions/:id/resume", "daemon boot (orphan sweep)"], async (c) => {
    const anchor = await trustedFixture(c);
    const stoppedWorker = async (mgr, files, title) => {
      const w = await doneWorker(c, mgr, files, title);
      const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
      if (stopped.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stopped.data)}`);
      await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.processState ?? "exited") === "exited", { what: `worker ${w.id} exited` });
      return w;
    };
    const k = await stoppedWorker(anchor.mgr, { "anchor-1.txt": "1\n" }, "feat(judge): anchor one");
    const subject = await trustedFixture(c);
    await stoppedWorker(subject.mgr, { "subject-1.txt": "1\n" }, "feat(judge): subject one");
    await stoppedWorker(subject.mgr, { "subject-2.txt": "2\n" }, "feat(judge): subject two");
    const pid = subject.p.id;
    const mgrId = subject.mgr.sess.id;
    const withheld = async () => {
      const r = await c.api.get("/api/orchestration/events?kinds=watermark_finalize_withheld");
      if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`the withheld events read failed: ${r.status} ${JSON.stringify(r.json)}`);
      return r.json.filter((e) => e.detail?.projectId === pid);
    };
    const marker = () => { const v = metaOf(c, skipKey(pid)); return v === null ? null : JSON.parse(v); };

    c.status("(setup) the subject manager is hard-stopped before the daemon stops", await c.api.post(`/api/sessions/${mgrId}/stop`, { mode: "hard" }), 200);
    c.check("(setup) the subject manager exits", await exited(c, mgrId, "the subject manager exiting"));
    c.eq("(setup) the subject manager is not live before the restart", (await rowOf(c, mgrId))?.processState, "exited");

    await downgradeAndBoot(c, (db) => {
      landByHand(anchor.repo, k.branch, "feat(judge): anchor one landed by hand");
      plantMeta(db, wKey(pid), "this is not valid watermark JSON");
      plantMeta(db, skipKey(pid), "{{{not json at all");
    });
    await waitFor(() => c.bootOf(anchor.mgr.sess.id)?.mcpServers && Object.values(c.bootOf(anchor.mgr.sess.id).mcpServers).every((u) => u.includes(`:${c.daemon.port}/`)), { what: "the anchor manager's engine boot on the new port", timeoutMs: 40000 });
    anchor.mgr.orch = c.mcp(anchor.mgr.sess, "loom-orchestration");
    await anchor.mgr.orch.init();
    try { await waitFor(async () => (await forWorker(c, anchor.mgr, "merge_done", k)).length > 0, { what: "the boot's merge_done for the anchor worker", timeoutMs: 60000 }); } catch { /* read by the check below */ }
    c.eq("(S setup) the sweep finalized its anchor worker, after both subject workers were visited", (await forWorker(c, anchor.mgr, "merge_done", k)).length, 1);
    c.eq("(S setup) the subject manager was not resumed by the restart", (await rowOf(c, mgrId))?.processState, "exited");

    const events = await withheld();
    c.eq("the boot with no live manager still files ONE withheld event, unreadable, no branch (the garbage marker row did not read as an existing marker)", events.map((e) => e.detail), [{ projectId: pid, repoKey: "primary", cause: "unreadable" }]);
    const held = marker();
    c.eq("the garbage bytes are replaced by a marker that records the detection and no delivery", [held?.cause, held?.branch, typeof held?.detectedAt, held?.nudgedAt], ["unreadable", undefined, "string", null]);

    c.status("(setup) the subject manager is resumed", await c.api.post(`/api/sessions/${mgrId}/resume`, {}), 200);
    await waitFor(() => { const b = c.bootOf(mgrId); return b && Object.values(b.mcpServers).every((u) => u.includes(`:${c.daemon.port}/`)) ? b : null; }, { what: "the resumed subject manager's engine boot on the new port", timeoutMs: 40000 });
    subject.mgr.orch = c.mcp(subject.mgr.sess, "loom-orchestration");
    await subject.mgr.orch.init();
    const raw = () => rawInputOf(c.eventsOfBoot(c.bootOf(mgrId)));
    try { await waitFor(() => raw().includes(TAG), { what: "the finalize-withheld nudge reaching the resumed manager's stdin", timeoutMs: 40000 }); } catch { /* read by the checks below */ }
    c.status("(setup) a marker is sent to the resumed manager as a human turn so the queued warning has drained", await c.api.post(`/api/sessions/${mgrId}/input`, { text: "judge-marker-defer" }), 200);
    try { await waitFor(() => raw().includes("judge-marker-defer"), { what: "the marker reaching the resumed manager's stdin", timeoutMs: 40000 }); } catch { /* read by the check below */ }
    const nudges = raw().split(TAG).slice(1);
    c.eq("(setup) the human marker reached the resumed manager", raw().includes("judge-marker-defer"), true);
    c.eq("the resumed manager is told ONCE on its first orchestration call: the project, the unreadable record, the checkout-first order and the reset route", [nudges.length, nudges[0]?.includes(`project "${subject.p.name}"`), nudges[0]?.includes("is unreadable"), nudges[0]?.includes("check out the correct mainline branch"), nudges[0]?.includes(`POST /api/projects/${pid}/mainline-watermark/reset`)], [1, true, true, true, true]);
    c.eq("the marker is now claimed (a delivery time is stored) and still names the same break, and no second event was filed", [typeof marker()?.nudgedAt, marker()?.cause, (await withheld()).length], ["string", "unreadable", 1]);
  }),
];

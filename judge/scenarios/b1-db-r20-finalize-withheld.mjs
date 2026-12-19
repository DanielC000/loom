// DB B1 round 20: the boot sweep's finalize-withheld signal across five boots (TS test watermark-finalize-withheld, the dedupe, persistence, re-arm and fresh-break cases).
// The TS test calls reconcileOrchestrationOnBoot in process six times. Here the daemon is stopped and booted five times, each over its own stored state.
// The anchor of every read: pass A visits sessions by last activity, newest first (reference db.ts:7893-7898, service.ts:31715), and the subject workers are stopped last, so they are visited before any anchor worker. Anchor worker k_n of another project is landed by hand while the daemon is down before boot n, so its merge_done is boot n's own positive fact that the sweep got past both subject workers. A nudge read happens only after a human turn has drained behind the queued warnings.
// PLANTED: the subject project's watermark row (corrupt, repaired, naming a deleted branch), the hand landings of the anchor workers.
// Not built (reasoned in the row): the no-live-manager defer and its delivery on the manager's first orchestration call, and the malformed-marker unit cases (the marker is only reachable through the sweep).
import { own } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { rebootManager } from "../lib/legacy-db.mjs";
import { doneWorker, forWorker, landByHand, git, trustedFixture } from "../lib/fsgit.mjs";
import { metaOf, plantMeta, wKey } from "../lib/mainline.mjs";

const TAG = "[loom:watermark-finalize-withheld]";
const skipKey = (projectId) => `watermark-finalize-skip:${projectId}:primary`;
const marker = (c, projectId) => { const v = metaOf(c, skipKey(projectId)); return v === null ? null : JSON.parse(v); };
const withheld = async (c, projectId) => {
  const r = await c.api.get("/api/orchestration/events?kinds=watermark_finalize_withheld");
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`the withheld events read failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.filter((e) => e.detail?.projectId === projectId);
};

export default [
  own("db-boot-sweep-files-one-finalize-withheld-event-and-nudge-per-break-not-per-worker-or-boot-and-files-again-after-a-repair", "over six boots a corrupt watermark row files one withheld event and one manager nudge for two affected workers, a second boot over the same break files nothing, a repaired row clears the marker, and a row naming a deleted branch files a second event and nudge once, not again on the next boot", ["POST /api/projects/:id/mainline-watermark/reset", "daemon boot (orphan sweep)"], async (c) => {
    const anchor = await trustedFixture(c);
    /** A done worker, stopped at once so the manager's worker cap never blocks the next one. */
    const stoppedWorker = async (mgr, files, title) => {
      const w = await doneWorker(c, mgr, files, title);
      const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
      if (stopped.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stopped.data)}`);
      await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.processState ?? "exited") === "exited", { what: `worker ${w.id} exited` });
      return w;
    };
    const ks = [];
    for (let n = 1; n <= 6; n++) ks.push(await stoppedWorker(anchor.mgr, { [`anchor-${n}.txt`]: `${n}\n` }, `feat(judge): anchor ${n}`));
    const subject = await trustedFixture(c);
    const ws = [await stoppedWorker(subject.mgr, { "subject-1.txt": "1\n" }, "feat(judge): subject one"), await stoppedWorker(subject.mgr, { "subject-2.txt": "2\n" }, "feat(judge): subject two")];
    const pid = subject.p.id;
    const raw = () => rawInputOf(c.eventsOfBoot(c.bootOf(subject.mgr.sess.id)));
    const nudges = () => raw().split(TAG).slice(1);
    const drain = async (m) => {
      c.status(`(setup) marker ${m} is sent to the subject manager as a human turn`, await c.api.post(`/api/sessions/${subject.mgr.sess.id}/input`, { text: m }), 200);
      await waitFor(() => raw().includes(m), { what: `marker ${m} reaching the subject manager's stdin`, timeoutMs: 40000 });
    };
    /** One boot: the anchor worker is landed by hand first, `plant` rewrites the stored state, and the boot is read only once the anchor worker was finalized. */
    const boot = async (n, plant) => {
      await rebootManager(c, subject.mgr, (db) => { landByHand(anchor.repo, ks[n - 1].branch, `feat(judge): anchor ${n} landed by hand`); plant?.(db); });
      try { await waitFor(async () => (await forWorker(c, anchor.mgr, "merge_done", ks[n - 1])).length > 0, { what: `boot ${n}'s merge_done for anchor worker ${n}`, timeoutMs: 60000 }); } catch { /* the check below reads it */ }
      c.eq(`(S setup) boot ${n}: the sweep finalized its anchor worker, after both subject workers were visited`, (await forWorker(c, anchor.mgr, "merge_done", ks[n - 1])).length, 1);
    };
    const kept = async () => [(await forWorker(c, subject.mgr, "merge_done", ws[0])).length, (await forWorker(c, subject.mgr, "merge_done", ws[1])).length];
    const awaitNudge = () => waitFor(() => raw().includes(TAG), { what: "the finalize-withheld nudge reaching the subject manager's stdin", timeoutMs: 40000 }).catch(() => undefined);

    c.eq("(setup) nothing is withheld before the first break", [(await withheld(c, pid)).length, marker(c, pid)], [0, null]);

    await boot(1, (db) => plantMeta(db, wKey(pid), "this is not valid watermark JSON"));
    await awaitNudge();
    await drain("judge-marker-1");
    const e1 = await withheld(c, pid);
    c.eq("boot 1 (corrupt row PLANTED), two affected workers: ONE withheld event for the pair, unreadable, no branch", e1.map((e) => e.detail), [{ projectId: pid, repoKey: "primary", cause: "unreadable" }]);
    c.eq("boot 1: ONE nudge to the live manager, naming the project, the unreadable record, the checkout-first order and the reset route", [nudges().length, nudges()[0]?.includes(`project "${subject.p.name}"`), nudges()[0]?.includes("is unreadable"), nudges()[0]?.includes("check out the correct mainline branch"), nudges()[0]?.includes(`POST /api/projects/${pid}/mainline-watermark/reset`)], [1, true, true, true, true]);
    const m1 = marker(c, pid);
    c.eq("boot 1: the stored marker names the cause, has no branch and records both detection and delivery", [m1?.cause, m1?.branch, typeof m1?.detectedAt, typeof m1?.nudgedAt], ["unreadable", undefined, "string", "string"]);
    c.eq("boot 1: neither subject worker was finalized", await kept(), [0, 0]);

    await boot(2);
    await drain("judge-marker-2");
    c.eq("boot 2 over the same break: still ONE event, no second nudge, and the marker is the one boot 1 stored", [(await withheld(c, pid)).length, nudges().length, marker(c, pid)], [1, 0, m1]);

    await boot(3, (db) => plantMeta(db, wKey(pid), { branch: subject.main, sha: git(subject.repo, "rev-parse", "HEAD") }));
    await drain("judge-marker-3");
    c.eq("boot 3 (repaired row PLANTED): the marker is cleared, no event and no nudge were added, and the workers stay unfinalized (never landed)", [marker(c, pid), (await withheld(c, pid)).length, nudges().length, await kept()], [null, 1, 0, [0, 0]]);

    await boot(4, (db) => plantMeta(db, wKey(pid), { branch: "ghost-r20", sha: "0".repeat(40) }));
    await awaitNudge();
    await drain("judge-marker-4");
    const e4 = await withheld(c, pid);
    c.eq("boot 4 (row naming a deleted branch PLANTED): a SECOND event, ref-unresolvable, naming the branch", e4.map((e) => e.detail).filter((d) => d.cause === "ref-unresolvable"), [{ projectId: pid, repoKey: "primary", cause: "ref-unresolvable", branch: "ghost-r20" }]);
    c.eq("boot 4: two events in all, ONE new nudge naming the branch and the renamed-or-deleted cause", [e4.length, nudges().length, nudges()[0]?.includes('"ghost-r20"'), nudges()[0]?.includes("renamed or deleted")], [2, 1, true, true]);
    const m4 = marker(c, pid);
    c.eq("boot 4: the stored marker is the new break, delivered", [m4?.cause, m4?.branch, typeof m4?.nudgedAt], ["ref-unresolvable", "ghost-r20", "string"]);

    await boot(5);
    await drain("judge-marker-5");
    c.eq("boot 5 over the same deleted-branch break: still two events in all, no nudge, and the marker is the one boot 4 stored", [(await withheld(c, pid)).length, nudges().length, marker(c, pid)], [2, 0, m4]);

    await boot(6);
    await drain("judge-marker-6");
    c.eq("boot 6, a second boot over the deleted-branch break: still two events in all, no nudge, and the marker is still the one boot 4 stored", [(await withheld(c, pid)).length, nudges().length, marker(c, pid)], [2, 0, m4]);
  }),
];

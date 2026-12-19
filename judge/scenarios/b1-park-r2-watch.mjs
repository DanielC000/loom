// B1 park round 2, section I of the TS test worker-park-and-resume (cards e6277d9c and 06a8eec6, reference orchestration/report-resolution.ts and sessions/service.ts notifyManagerOfExitedWorker):
// parking a worker is not an unexpected exit and does not resolve a report awaiting review; worker_stop does resolve it, and an ordinary unexpected exit does draw the exited-without-report event.
// NOT covered (B2): the exited-without-report notice's own isWorkerParked skip (every exit after a stop() is classified intended, pty/host.ts:7553, so notifyManagerOfExitedWorker returns at service.ts:17776 before the parked check at :17777 and no exit of a parked worker reaches it; mutant m4910 survives, see traceability/gaps-round4.tsv); the periodic idle watcher's silence for a parked worker is a unit-level check of listLiveWorkers membership (a parked worker has no live process, so it is never in the list the watcher walks); the REPORT_RESOLVED_EVENT_KINDS set itself is a unit-level check.
import { waitFor } from "../lib/client.mjs";
import { doneWorker } from "../lib/fsgit.mjs";
import { fixture } from "../lib/fsgit.mjs";
import { archived, rowOf, stopAndWait } from "../lib/park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";

const exitedEvents = async (c, mgr, id) => ((await mgr.orch.call("events_search", { sessionId: id, kind: ["worker_exited_without_report"], limit: 20 })).data.events ?? []);

export default [
  S("worker-park-is-no-unexpected-exit-and-does-not-resolve-an-awaiting-review-report-while-a-stop-resolves-it", "a parked worker draws no exited-without-report event while an ordinary worker that exits unreported does, and the worker_list row of a parked worker whose done report awaits review still reads awaiting review while the row of a worker stopped with the same report does not", ["worker_park", "worker_stop", "worker_list", "events_search", "worker_report"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const mgr = f.mgr;
    c.status("(setup) crash recovery is off, so an exit is final", await c.api.patch(`/api/projects/${f.p.id}/config`, { orchestration: { crashRecoveryMaxAttempts: 0, maxConcurrentWorkers: 8 } }), 200);
    const quiet = await idleWorker(c, mgr, "feat(judge): parked unreported");
    const lost = await idleWorker(c, mgr, "feat(judge): dies unreported");
    const reportedParked = await doneWorker(c, mgr, { "watch-p.txt": "p\n" }, "feat(judge): parked after its report");
    const reportedStopped = await doneWorker(c, mgr, { "watch-s.txt": "s\n" }, "feat(judge): stopped after its report");
    c.eq("(setup) both reported workers await review", [(await rowOf(mgr, reportedParked.id))?.awaitingReview, (await rowOf(mgr, reportedStopped.id))?.awaitingReview], [true, true]);

    c.check("(setup) the unreported worker is parked", (await mgr.orch.call("worker_park", { workerSessionId: quiet.id, minutes: 600 })).data?.parked === true);
    c.check("(setup) the reported worker is parked", (await mgr.orch.call("worker_park", { workerSessionId: reportedParked.id, minutes: 600 })).data?.parked === true);
    await waitFor(async () => (await rowOf(mgr, quiet.id))?.processState === "exited" && (await rowOf(mgr, reportedParked.id))?.processState === "exited", { what: "both parked workers' processes gone", timeoutMs: 30000 });
    await stopAndWait(c, mgr, reportedStopped);
    c.status("(setup) the control worker is told to exit", await c.api.post(`/api/sessions/${lost.id}/input`, { text: "FAKE:EXIT 1" }), 200);
    await waitFor(async () => (await exitedEvents(c, mgr, lost.id)).length >= 1, { what: "the exited-without-report event of the control worker", timeoutMs: 40000 });

    c.eq("the control's unexpected exit drew exactly one event and the parked worker, which exited earlier, drew none", [(await exitedEvents(c, mgr, lost.id)).length, (await exitedEvents(c, mgr, quiet.id)).length, await archived(c, quiet.id)], [1, 0, false]);
    const parkedRow = await rowOf(mgr, reportedParked.id);
    c.eq("parking left the done report awaiting review, and the parked worker is exited and unarchived", [parkedRow?.reportedState, parkedRow?.awaitingReview, parkedRow?.processState, await archived(c, reportedParked.id)], ["done", true, "exited", false]);
    const stoppedRow = await rowOf(mgr, reportedStopped.id);
    c.eq("the control: worker_stop resolved the same report, which no longer awaits review", [stoppedRow?.awaitingReview ?? false, await archived(c, reportedStopped.id)], [false, true]);
  }),
];

// B1 pty round 15 (TS test merge-reuse-idle-nudge-purge, card 6119778b): a worker that goes idle while its verdict-reusing merge confirm is still in flight is told "its merge gate runs, you'll get a merge-done nudge".
// That promise is false once the confirm returns inline with the full result, so the held notice must never reach the manager.
// The confirm is held in flight at its squash by the git stand-in's release mode (judge/lib/git-shim.mjs): the worker's idle edge is driven while the squash is held, then the squash is released.
// The parked-merge notice is a held FYI that rides the manager's next real turn, here the marker's. A sibling worker parked on a wake draws its own FYI in the same window and must still arrive.
import { confirm, doneWorker, fixture, scriptGate } from "../lib/fsgit.mjs";
import { calm, driveEdge, drained, idleSpans, idleWorker, report, wake } from "../lib/idle.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { S } from "../lib/runner.mjs";
import { hold } from "./b1-fsgit-r39-landing-held-git-read-vs-human-reset.mjs";

export default [
  S("pty-worker-idle-while-its-verdict-reusing-merge-confirm-is-in-flight-never-has-its-merge-parked-notice-reach-the-manager", "a worker that goes idle while its worker_merge_confirm, reusing the passing self-check, is held in flight at the squash draws a merge-parked notice that is purged when the confirm returns merged inline, so the manager's next turn carries no notice for that worker while a sibling's wake-parked notice still arrives", ["POST /api/sessions/:id/merge", "run_gate", "POST /api/sessions/:id/input"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const f = await fixture(c, undefined, { gate: false });
    const sg = scriptGate(c);
    await sg.install(f.p);
    const w = await doneWorker(c, f.mgr, { "reuse.txt": "work\n" }, "feat(judge): reused verdict");
    const sib = await idleWorker(c, f.mgr, "feat(judge): wake-parked sibling");
    c.check("(setup) the sibling's progress report is accepted", (await report(sib, { status: "progress", summary: "waiting on a long build" })).data?.reported === true);
    await wake(c, sib, "judge sibling wake");
    await calm(c, sib.id);
    const self = (await (await w.mcp()).call("run_gate", {})).data;
    c.eq("(setup) the worker's self-check passed on its branch tip", [self.passed, self.headCurrent], [true, true]);
    await calm(c, f.mgr.sess.id);
    const from = c.promptsOf(f.mgr.sess.id).length;
    const h = hold(c, f, { sub: "merge", has: ["--squash"] }, [], 0);
    const landing = confirm(f.mgr, w);
    landing.catch(() => {});
    await h.wait();
    await driveEdge(c, w);
    await driveEdge(c, sib);
    h.release();
    const result = await landing;
    c.eq("the confirm merged by reusing the self-check, with no second gate run", [result.merged, result.gateRan, result.reusedOpId === self.opId, sg.runs()], [true, false, true, 1]);
    const text = await drained(c, f.mgr, from);
    c.eq("the manager's turns carry no idle notice for the merged worker", idleSpans(text, w.id).length, 0);
    c.check("the sibling's wake-parked notice arrived", idleSpans(text, sib.id).length >= 1, text.slice(0, 400));
  }, { own: true, gitShim: true, env: { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" } }),
];

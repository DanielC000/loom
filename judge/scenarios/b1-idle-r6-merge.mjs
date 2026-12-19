// B1 idle-worker round 6 (TS test worker-idle-merge-parked case b): the merge-parked notice needs no report from the worker, it is read from the daemon's own record of the merge in flight.
import { waitFor } from "../lib/client.mjs";
import { fixture, setCfg } from "../lib/fsgit.mjs";
import { holdUntil } from "../lib/gate-park.mjs";
import { drained, idleEdge, idleLines, idleSpans, idleWorker, nudge } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";
import { callUntilSettled } from "../lib/verdict-of-op.mjs";

export default [
  S("idle-notice-for-a-worker-that-never-reported-whose-own-branch-is-in-a-merge-gate-names-the-gate-and-not-the-missing-report", "a worker that never called worker_report, whose own branch sits in a running merge gate, draws the fyi notice naming that gate and saying no action is needed and not the did-NOT-report one, while a never-reported worker with no merge in flight draws the did-NOT-report notice", ["worker_merge_confirm", "worker_merge", "GET /api/gates/active"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const hold = holdUntil(c);
    c.status("(setup) a gate command that holds until released", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
    let pending = null;
    c.onDone(async () => { hold.release(); await pending?.catch(() => null); });
    const m = await idleWorker(c, f.mgr, "feat(judge): never reported merge parked");
    c.commitIn(m.worktreePath, "never-reported.txt", "x\n", "feat(judge): never reported merge parked work");
    const reports = async () => ((await c.api.get("/api/orchestration/events?kinds=worker_report")).json ?? []).filter((e) => e.workerSessionId === m.id).length;
    c.eq("(setup) the worker has never called worker_report", await reports(), 0);
    c.check("(setup) the worker's branch is reviewed", !(await f.mgr.orch.call("worker_merge", { workerSessionId: m.id })).isError);
    pending = callUntilSettled(f.mgr.orch, "worker_merge_confirm", { workerSessionId: m.id });
    pending.catch(() => null);
    const gate = await waitFor(async () => { const g = (await c.sessionRow(m.id))?.pendingMerge; return g?.state === "running" && g.gatePhase === "running" ? g : null; }, { what: "the merge gate running on the worker's row", timeoutMs: 25000 });
    c.check("(setup) the merge op carries an id", typeof gate?.opId === "string" && gate.opId.length > 0, JSON.stringify(gate));

    const x = await idleEdge(c, f.mgr, m);
    const t = idleLines(x.text, m.id);
    c.eq("(a) one notice for the never-reported worker whose branch is in its merge gate", t.length, 1);
    c.check("(a) the notice rode the idle manager's next real turn inside the fyi block", x.rode, JSON.stringify(x.turns));
    c.check("(a) it names the merge gate op and its running phase", (t[0] ?? "").includes(`its merge gate ${gate?.opId} (running) runs on its own branch`), t[0]);
    const whole = idleSpans(x.text, m.id)[0] ?? "";
    c.check("(a) it says no action is needed and ends with its own closing sentence", /no action needed; it will settle on its own/.test(whole) && whole.trimEnd().endsWith(`or worker_transcript ${m.id}.`), whole);
    c.check("(a) it does not claim the worker did NOT report and names no worker_merge tool", !/did NOT call worker_report|worker_merge/.test(whole), whole);

    const k = await idleWorker(c, f.mgr, "feat(judge): never reported no merge");
    await nudge(c, f.mgr, k).then(async (sk) => {
      await sk.drive();
      const tk = idleLines(await drained(c, f.mgr, sk.from), k.id);
      c.eq("(control) the same never-reported worker with no merge in flight draws one notice", tk.length, 1);
      c.check("(control) it is the did-NOT-report copy", /did NOT call worker_report/.test(tk[0] ?? ""), tk[0]);
    });
  }),
];

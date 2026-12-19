// B1 idle-worker round 2 (TS tests worker-idle-gate-parked, worker-idle-merge-parked, worker-idle-mid-first-turn, idle-worker-nudge-race): what the [loom:worker-idle] notice does while the worker's own
// run_gate or its branch's merge gate runs, at the end of a worker's very first turn, and when the worker re-engages with a notice still queued.
// The queued-kind copies reach only a BUSY manager on this reference (see lib/idle.mjs), so the scenarios that read them hold the manager busy across the worker's idle edge; the merge-parked copy is an fyi notice
// held on the manager and read against an IDLE one. Every count is a count of the notice's own tag segment.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { fixture, setCfg } from "../lib/fsgit.mjs";
import { assertManagerBusy, calm, driveEdge, drained, holdManager, idleEdge, idleLines, idleSpans, idleWorker, nudge, queueOf, report } from "../lib/idle.mjs";
import { S } from "../lib/runner.mjs";
import { callUntilSettled } from "../lib/verdict-of-op.mjs";

/** A gate command that runs until `file` exists: the project's gates stay in flight for as long as the scenario needs them to. */
const holdUntil = (c) => {
  const dir = tempDir("ljh-");
  c._cleanup.push(dir);
  const file = path.join(dir, "release.txt");
  const f = file.replaceAll("\\", "/");
  return { command: `node -e "const f=require('fs');setInterval(()=>{if(f.existsSync('${f}'))process.exit(0)},100);setTimeout(()=>process.exit(1),150000)"`, release: () => fs.writeFileSync(file, "go\n") };
};
const gates = async (c) => (await c.api.get("/api/gates/active")).json.gates;
const gateOf = async (c, id) => (await gates(c)).find((g) => g.sessionId === id);
const soon = (fn, what, timeoutMs = 25000) => waitFor(fn, { what, timeoutMs });
/** A worker that reported progress and was then answered by its manager, optionally with a commit on its branch: the state the origin incident left a worker in. */
async function parkedWorker(c, mgr, title, file) {
  const w = await idleWorker(c, mgr, title);
  if (file) c.commitIn(w.worktreePath, file, "x\n", title);
  c.check(`(setup) ${title}: the progress report is accepted`, (await report(w, { status: "progress", summary: "approach X, will proceed unless redirected" })).data?.reported === true);
  const answer = await mgr.orch.call("worker_message", { workerSessionId: w.id, message: "stand by" });
  c.check(`(setup) ${title}: the manager's answer is accepted`, !answer.isError, JSON.stringify(answer.data));
  await soon(async () => c.promptsOf(w.id).some((p) => p.includes("stand by")) && (await c.sessionRow(w.id)).busy === false, `${title} answered`, 30000);
  await calm(c, w.id);
  return w;
}

export default [
  S("idle-notice-is-withheld-while-the-worker-is-parked-on-its-own-run-gate-and-returns-once-the-gate-has-settled", "a worker whose turn ends while its own run_gate is in flight draws no idle notice whether it never reported or reported progress with no flag, whether its gate runs or waits behind another for the lane, while an unreported sibling and a progress-reported sibling with no gate each draw theirs in the same drain; once the gate settles, a turn ending inside the retention window draws the did-NOT-report notice", ["run_gate", "worker_report", "POST /api/sessions/:id/input", "GET /api/gates/active"], async (c) => {
    const mgr = await c.manager();
    const hold = holdUntil(c);
    c.status("(setup) a gate command that holds until released and room for four workers", await setCfg(c, mgr.p, { gateCommand: hold.command, maxConcurrentWorkers: 4 }), 200);
    c.onDone(async () => { hold.release(); });
    const a = await idleWorker(c, mgr, "feat(judge): gate parked unreported");
    const b = await idleWorker(c, mgr, "feat(judge): gate parked reported");
    const s = await idleWorker(c, mgr, "feat(judge): no gate unreported");
    const r = await idleWorker(c, mgr, "feat(judge): no gate reported");
    for (const w of [b, r]) c.check("(setup) the progress report is accepted", (await report(w, { status: "progress", summary: "approach X, will proceed unless redirected" })).data?.reported === true);

    const fire = async (w, phase) => {
      const pending = (await w.mcp()).call("run_gate", {});
      pending.catch(() => null);
      await soon(async () => (await gateOf(c, w.id))?.phase === phase, `${w.id}'s gate ${phase}`);
      return { pending };
    };
    const { pending: pa } = await fire(a, "running");
    const { pending: pb } = await fire(b, "queued");
    await calm(c, mgr.sess.id);
    const from = c.promptsOf(mgr.sess.id).length;
    await holdManager(c, mgr, 30000);
    for (const w of [a, b, s, r]) await driveEdge(c, w, mgr);
    const text = await drained(c, mgr, from);
    c.eq("(a) a worker that never reported and holds the running gate draws no idle notice", idleLines(text, a.id).length, 0);
    c.eq("(b) a worker that reported progress and waits in the gate queue draws no idle notice", idleLines(text, b.id).length, 0);
    const ts = idleLines(text, s.id);
    c.eq("(control) the unreported worker with no gate draws one", ts.length, 1);
    c.check("(control) it is the did-NOT-report copy", /did NOT call worker_report/.test(ts[0] ?? ""), ts[0]);
    const tr = idleLines(text, r.id);
    c.eq("(control) the progress-reported worker with no gate draws one", tr.length, 1);
    c.check("(control) it is the parked-awaiting-your-reply copy", /it IS parked awaiting your reply/.test(tr[0] ?? ""), tr[0]);

    await calm(c, mgr.sess.id);
    const from2 = c.promptsOf(mgr.sess.id).length;
    await holdManager(c, mgr, 30000);
    hold.release();
    await soon(async () => c.promptsOf(a.id).some((p) => p.includes("[loom:gate-done]")) && (await c.sessionRow(a.id)).busy === false, `worker ${a.id} ended its turn on the gate's completion notice`, 40000);
    await assertManagerBusy(c, mgr);
    const te = idleLines(await drained(c, mgr, from2), a.id);
    c.eq("(e) a worker whose gate has just settled draws one notice at the end of the turn that took the gate's completion notice", te.length, 1);
    c.check("(e) it is the did-NOT-report copy, not a gate-parked silence", /did NOT call worker_report/.test(te[0] ?? ""), te[0]);
    await Promise.all([pa, pb].map((p) => p.catch(() => null)));
  }),

  S("idle-notice-for-a-worker-whose-own-branch-is-in-a-merge-gate-names-the-gate-and-needs-no-action", "a worker that reported progress, was answered by its manager and then went idle while its own branch sat in a merge gate draws the fyi notice naming that gate and its running phase and saying no action is needed, held on an idle manager and delivered inside its next real turn, while the same worker state with no merge in flight draws the did-NOT-report notice", ["worker_merge_confirm", "worker_merge", "worker_message", "worker_report", "GET /api/gates/active"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const hold = holdUntil(c);
    c.status("(setup) a gate command that holds until released", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
    let pending = null;
    c.onDone(async () => { hold.release(); await pending?.catch(() => null); });
    const parked = (title, file) => parkedWorker(c, f.mgr, title, file);
    const m = await parked("feat(judge): merge parked", "merge-parked.txt");
    c.check("(setup) the worker's branch is reviewed", !(await f.mgr.orch.call("worker_merge", { workerSessionId: m.id })).isError);
    pending = callUntilSettled(f.mgr.orch, "worker_merge_confirm", { workerSessionId: m.id });
    pending.catch(() => null);
    const gate = await soon(async () => { const g = (await c.sessionRow(m.id))?.pendingMerge; return g?.state === "running" && g.gatePhase === "running" ? g : null; }, "the merge gate running on the worker's row");
    c.check("(setup) the merge op carries an id", typeof gate?.opId === "string" && gate.opId.length > 0, JSON.stringify(gate));

    const x = await idleEdge(c, f.mgr, m);
    const t = idleLines(x.text, m.id);
    c.eq("(a) one notice for the worker whose branch is in its merge gate", t.length, 1);
    c.check("(a) the manager was idle at the edge and the notice rode its next real turn inside the fyi block", x.rode, JSON.stringify(x.turns));
    c.check("(a) it names the merge gate op and its running phase", (t[0] ?? "").includes(`its merge gate ${gate?.opId} (running) runs on its own branch`), t[0]);
    const whole = idleSpans(x.text, m.id)[0] ?? "";
    c.check("(a) it says no action is needed and that a merge-done or merge-failed notice follows", /no action needed; it will settle on its own and you'll get a \[loom:merge-done\]\/\[loom:merge-failed\] nudge when it does/.test(whole), whole);
    c.check("(a) the whole notice is read to its closing sentence, past the merge-done tag it names, and the span ends with that sentence", whole.trimEnd().endsWith(`or worker_transcript ${m.id}.`), whole);
    c.check("(a) it does not claim the worker did NOT report and names no worker_merge tool of any kind anywhere in the notice", !/did NOT call worker_report|worker_merge/.test(whole), whole);

    const k = await parked("feat(judge): same state no merge");
    await calm(c, f.mgr.sess.id);
    const sk = await nudge(c, f.mgr, k);
    await sk.drive();
    const tk = idleLines(await drained(c, f.mgr, sk.from), k.id);
    c.eq("(control) the same worker state with no merge in flight draws one notice", tk.length, 1);
    c.check("(control) it is the did-NOT-report copy", /did NOT call worker_report/.test(tk[0] ?? ""), tk[0]);
  }),

  S("idle-notice-for-a-worker-whose-merge-waits-for-the-gate-lane-names-the-queued-phase", "a worker idle while its branch's merge gate waits behind another gate for the lane draws the fyi merge notice with the queued phase, not the running one", ["worker_merge_confirm", "run_gate", "GET /api/gates/active"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const hold = holdUntil(c);
    c.status("(setup) a gate command that holds until released", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
    const pending = [];
    c.onDone(async () => { hold.release(); await Promise.all(pending.map((p) => p.catch(() => null))); });
    const g = await idleWorker(c, f.mgr, "feat(judge): lane holder");
    const pg = (await g.mcp()).call("run_gate", {});
    pg.catch(() => null);
    pending.push(pg);
    await soon(async () => (await gateOf(c, g.id))?.phase === "running", "the lane holder's gate running");
    const m = await parkedWorker(c, f.mgr, "feat(judge): merge waits", "merge-waits.txt");
    c.check("(setup) the worker's branch is reviewed", !(await f.mgr.orch.call("worker_merge", { workerSessionId: m.id })).isError);
    const pm = callUntilSettled(f.mgr.orch, "worker_merge_confirm", { workerSessionId: m.id });
    pm.catch(() => null);
    pending.push(pm);
    const op = await soon(async () => { const x = (await c.sessionRow(m.id))?.pendingMerge; return x?.state === "running" && x.gatePhase === "queued" ? x : null; }, "the merge op waiting for the lane on the worker's row");
    const x = await idleEdge(c, f.mgr, m);
    const t = idleLines(x.text, m.id);
    c.eq("one notice for the worker whose merge waits for the lane", t.length, 1);
    c.check("it names the merge op and its queued phase", (t[0] ?? "").includes(`its merge gate ${op?.opId} (queued) runs on its own branch`), t[0]);
  }),

  S("idle-notice-fires-at-the-end-of-a-workers-very-first-turn", "a worker whose kickoff turn is its first and ends with no report draws the did-NOT-report notice at that very edge, and no spawn-broken notice, delivered to a manager that was busy when the worker was spawned", ["worker_spawn", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    await calm(c, mgr.sess.id);
    const from = c.promptsOf(mgr.sess.id).length;
    await holdManager(c, mgr, 30000);
    const w = await c.worker(mgr, { title: "feat(judge): first turn" });
    await c.idle(w.id);
    const rowAtEdge = (await c.sessionRow(w.id)).turnSeq;
    await assertManagerBusy(c, mgr);
    const text = await drained(c, mgr, from);
    const t = idleLines(text, w.id);
    c.eq("one notice for the worker that ended its first turn", t.length, 1);
    c.eq("(control) the worker that did start its turn is not also told its spawn is broken", text.includes(`[loom:worker-spawn-broken] worker ${w.id}`), false);
    c.check("(first turn) it is the did-NOT-report copy and carries the observed turn counter", /did NOT call worker_report/.test(t[0] ?? "") && /turnSeq=\d+/.test(t[0] ?? ""), t[0]);
    const seq = Number(/turnSeq=(\d+)/.exec(t[0] ?? "")?.[1] ?? NaN);
    c.eq("(first turn) the notice's counter is exactly one behind the worker's own row counter read at the edge (the notice is built before the row's counter takes the finished turn: 1 and 2 on Windows)", rowAtEdge - seq, 1);
  }),

  S("role-less-session-busy-flag-and-last-activity-follow-its-turns", "a session with no role has its row's busy flag set while a turn runs and cleared when it ends, and its last activity moves forward across the turn", ["POST /api/sessions/:id/input", "GET /api/sessions"], async (c) => {
    const p = await c.project();
    const sess = await c.session((await c.agent(p.id)).id);
    await calm(c, sess.id);
    const before = await c.sessionRow(sess.id);
    c.eq("(setup) the session has no role", before.role ?? null, null);
    c.status("(setup) the session is told to sleep", await c.api.post(`/api/sessions/${sess.id}/input`, { text: "FAKE:SLEEP 3000" }), 200);
    const rose = await soon(async () => (await c.sessionRow(sess.id)).busy === true, `session ${sess.id} busy`).catch(() => null);
    c.eq("its row's busy flag is set while the turn runs", rose, true);
    const fell = await soon(async () => (await c.sessionRow(sess.id)).busy === false, `session ${sess.id} idle again`, 30000).catch(() => null);
    c.eq("its row's busy flag is cleared when the turn ends", fell, true);
    const after = await c.sessionRow(sess.id);
    c.check("its last activity moved forward across the turn", Date.parse(after.lastActivity) > Date.parse(before.lastActivity), `${before.lastActivity} -> ${after.lastActivity}`);
  }),

  S("idle-notice-queued-for-a-busy-manager-is-dropped-when-the-worker-re-engages", "a did-NOT-report notice held in a busy manager's queue is removed when the manager then messages that worker and the worker takes its turn, leaving only the notice for the worker's later idle edge, while a sibling that was never answered keeps its one held notice", ["worker_message", "POST /api/sessions/:id/input", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const a = await idleWorker(c, mgr, "feat(judge): reengaged");
    const b = await idleWorker(c, mgr, "feat(judge): never answered");
    await calm(c, mgr.sess.id);
    const from = c.promptsOf(mgr.sess.id).length;
    await holdManager(c, mgr, 30000);
    await driveEdge(c, a, mgr);
    await driveEdge(c, b, mgr);
    const held = async (id) => (await queueOf(c, mgr.sess.id)).filter((q) => q.text.includes(`[loom:worker-idle] worker ${id}`)).length;
    c.eq("(setup) both notices are held in the manager's queue", [await held(a.id), await held(b.id)], [1, 1]);
    const n = c.promptsOf(a.id).length;
    const answer = await mgr.orch.call("worker_message", { workerSessionId: a.id, message: "keep going on the second half" });
    c.check("(setup) the manager's message is accepted", !answer.isError, JSON.stringify(answer.data));
    await soon(async () => c.promptsOf(a.id).length > n && c.promptsOf(a.id).some((p) => p.includes("keep going on the second half")) && (await c.sessionRow(a.id)).busy === false, `worker ${a.id} took the message and ended its turn`, 30000);
    await assertManagerBusy(c, mgr);
    const text = await drained(c, mgr, from);
    const ta = idleLines(text, a.id);
    const tb = idleLines(text, b.id);
    const turn = (s) => Number(/turnSeq=(\d+)/.exec(s ?? "")?.[1] ?? NaN);
    c.eq("the re-engaged worker has one notice left in the drain, not the one it held before", ta.length, 1);
    c.check("it is the notice for the later idle edge, with a higher turn counter than the sibling's", turn(ta[0]) > turn(tb[0]), JSON.stringify([ta[0], tb[0]]));
    c.eq("(control) the sibling that was never answered keeps its one notice", tb.length, 1);
  }),
];

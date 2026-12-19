// B1 pty round 3: what a manager is told when a merge gate fails or finishes late (TS tests merge-gate-diagnostic, merge-confirm-completion-nudge, merge-reject-notify-suppress).
// The gate is a real node command in the project's config; the manager's turns are read from the fake engine, and its queue over REST while its engine is held busy.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { holdBusy, queueOf } from "../lib/drain.mjs";
import { afterQueued, notesOf } from "../lib/notes.mjs";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";
import { soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const REJECTED = "[loom:merge-rejected]";
const DONE = "[loom:merge-done]";
const FAILED = "[loom:merge-failed]";
const setGate = (c, p, gateCommand, extra = {}) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: { gateCommand, ...extra } });
const tipOf = (worktree) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();
const marks = (r) => Object.fromEntries(["supersededBy", "cachedVerdictIdentity", "currentIdentity", "cachedVerdictMainTip", "currentMainTip", "servedFromCache", "note"].filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
const FAIL_ONE = `node -e "console.log('FAIL widget.spec.js');console.error('AssertionError: expected 2 to equal 3');process.exit(1)"`;
const FAIL_NONE = `node -e "console.error('boom without any marker');process.exit(2)"`;
const FAIL_TWO = `node -e "console.log('FAIL widget.spec.js');console.log('FAIL button.spec.js');process.exit(1)"`;
const PASS_AFTER = (ms) => `node -e "setTimeout(()=>process.exit(0),${ms})"`;
const FAIL_AFTER = (ms) => `node -e "setTimeout(()=>{console.log('FAIL late.spec.js');process.exit(1)},${ms})"`;

const readyWorker = async (c, mgr, title, gate, extra) => {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  c.status("(setup) the gate command is set", await setGate(c, mgr.p, gate, extra), 200);
  c.commitIn(w.worktreePath, `${w.id.slice(0, 8)}.txt`, "change\n", title);
  return w;
};
const notesToManager = (c, mgr, tag) => notesOf(c.promptsOf(mgr.sess.id), tag);

export default [
  S("pty-merge-gate-rejection-carries-phase-step-failing-test-output-and-steps-in-the-sync-result-and-the-manager-note", "a merge whose gate fails with one FAIL line is refused with the bare reason build gate failed and a gateDetail naming the failed step, the failing test, a count of one, the stderr tail, exit code 1, no signal and no timeout, and the manager's one rejection note carries the step, the failing test, the output tail and the steps line without a multi-match caveat; a gate with no recognisable marker names no failing test and says why; a gate with two FAIL lines names the last one and says one of two matching lines", ["worker_merge_confirm"], async (c) => {
    const mgr = await c.manager();

    const one = await readyWorker(c, mgr, "feat(judge): gate fails with one marker", FAIL_ONE);
    const r1 = (await soloVerdictOfOp(c.api, one.id));
    const d1 = r1.gateDetail ?? {};
    c.eq("(A) the merge is refused with the bare back-compat reason", [r1.merged, r1.reason], [false, "build gate failed"]);
    c.eq("(A) gateDetail names the step, the failing line and its count, the exit code, no signal and no timeout", [d1.failedStep, d1.failingTest?.includes("FAIL widget.spec.js"), d1.failingTestCount, d1.exitCode, d1.signal, d1.timedOut], [FAIL_ONE, true, 1, 1, null, false]);
    c.check("(A) gateDetail carries the child's own stderr and one step", (d1.stderrTail ?? "").includes("AssertionError: expected 2 to equal 3") && Array.isArray(d1.steps) && d1.steps.length === 1 && d1.steps[0].step === FAIL_ONE, JSON.stringify(d1).slice(0, 400));
    const note1 = await waitFor(() => notesToManager(c, mgr, REJECTED).find((n) => n.includes(one.id)), { what: "the rejection note of the first worker", timeoutMs: 40000 });
    c.check("(A) the note names the failed step and the failing test and carries the gate output tail", note1.includes(`step: ${FAIL_ONE}`) && note1.includes("failing: FAIL widget.spec.js") &&note1.includes("--- gate output tail ---") && note1.includes("AssertionError"), note1);
    c.check("(A) the note carries the steps line and the untouched-canonical language, and no multi-match caveat", note1.includes("steps (diagnostic only") && /build gate failed/.test(note1) && /canonical repo untouched, worktree retained/.test(note1) && !note1.includes("matching lines"), note1);

    const none = await readyWorker(c, mgr, "feat(judge): gate fails with no marker", FAIL_NONE);
    const r2 = (await soloVerdictOfOp(c.api, none.id));
    c.check("(C) with no recognisable marker the result names no failing test and gives a reason for that", r2.merged === false && r2.gateDetail?.failingTest === undefined && typeof r2.gateDetail?.failingTestReason === "string" && r2.gateDetail.failingTestReason.length > 0, JSON.stringify(r2.gateDetail));
    const note2 = await waitFor(() => notesToManager(c, mgr, REJECTED).find((n) => n.includes(none.id)), { what: "the rejection note of the second worker", timeoutMs: 40000 });
    c.check("(C) its note fabricates no failing claim and states the same reason", !note2.includes("failing: ") && note2.includes(r2.gateDetail.failingTestReason), note2);

    const two = await readyWorker(c, mgr, "feat(judge): gate fails with two markers", FAIL_TWO);
    const r3 = (await soloVerdictOfOp(c.api, two.id));
    c.eq("(D) two matching lines: the last one is named and the count is two", [r3.gateDetail?.failingTest?.includes("FAIL button.spec.js"), r3.gateDetail?.failingTestCount], [true, 2]);
    const note3 = await waitFor(() => notesToManager(c, mgr, REJECTED).find((n) => n.includes(two.id)), { what: "the rejection note of the third worker", timeoutMs: 40000 });
    c.check("(D) its note says one of two matching lines and asks for the rest to be enumerated", note3.includes("1 of 2 matching lines") && note3.includes("enumerate the rest"), note3);
    const ev = ((await mgr.orch.call("events_search", { sessionId: mgr.sess.id, kind: ["merge_rejected"], limit: 20 })).data.events ?? []).find((e) => JSON.stringify(e).includes(two.id));
    c.eq("(D) the durable merge_rejected event keeps the count of two", [!!ev, ev?.detail?.failingTestCount], [true, 2]);
  }),

  S("pty-merge-confirm-past-the-sync-budget-answers-pending-and-the-manager-is-later-told-once-by-a-note-of-the-right-kind", "with the manager busy, a merge whose gate outlasts the synchronous wait answers pending with an op id and queues nothing yet, and when the gate then passes the manager's queue gets exactly one merge-done note, a warning, naming the worker, the task, the same op id and the landed subject, and the branch is on main, while a merge that settles in time queues no note", ["worker_merge_confirm", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const queued = async (tag, id) => (await queueOf(c, mgr.sess.id)).filter((q) => q.text.includes(tag) && q.text.includes(id));
    await holdBusy(c, mgr.sess.id, "merge-notice-phase", 600000);

    const fast = await readyWorker(c, mgr, "feat(judge): merge that settles in time", PASS_AFTER(0));
    const quick = await mgr.orch.call("worker_merge_confirm", { workerSessionId: fast.id });
    c.check("(3) a merge that settles inside the wait answers at once, not pending, and has landed", quick.data?.status !== "pending" && quick.data?.merged === true, JSON.stringify(quick.data).slice(0, 300));
    c.eq("(3) and queues no completion note for the manager", [(await queued(DONE, fast.id)).length, (await queued(FAILED, fast.id)).length], [0, 0]);

    const late = await readyWorker(c, mgr, "feat(judge): merge that passes late", PASS_AFTER(14000));
    const first = (await mgr.orch.call("worker_merge_confirm", { workerSessionId: late.id })).data;
    c.check("(1) the merge answers pending with an op id", first.status === "pending" && typeof first.opId === "string" && first.opId.length > 0, JSON.stringify(first).slice(0, 300));
    c.eq("(1) nothing is queued for the manager while the gate still runs", (await queued(DONE, late.id)).length, 0);
    const done = await waitFor(async () => { const q = await queued(DONE, late.id); return q.length ? q : null; }, { what: "the merge-done note", timeoutMs: 60000 });
    c.eq("(1) exactly one merge-done note is queued, a warning, naming the worker, the task, the op id and the landed subject", [done.length, done[0].kind, done[0].text.includes(late.id), done[0].text.includes(late.task.id), done[0].text.includes(first.opId), done[0].text.includes("feat(judge): merge that passes late")], [1, "warning", true, true, true, true]);
    c.check("(1) the branch landed on main", fs.existsSync(path.join(mgr.p.repoPath, `${late.id.slice(0, 8)}.txt`)));

  }),

  S("pty-merge-confirm-whose-gate-fails-late-queues-one-rich-rejection-note-and-a-done-card-leaves-only-the-generic-failed-note", "with the manager busy, a merge whose gate outlasts the synchronous wait and then fails queues exactly one merge-rejected note, an agent message, with the same op id and no merge-failed echo, and keeps the worktree; when the card is moved to done while that gate runs, the rejection note is withheld and one merge-failed note, a warning with the failing test, is the only signal", ["worker_merge_confirm", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const queued = async (tag, id) => (await queueOf(c, mgr.sess.id)).filter((q) => q.text.includes(tag) && q.text.includes(id));
    await holdBusy(c, mgr.sess.id, "merge-notice-phase", 600000);
    const red = await readyWorker(c, mgr, "feat(judge): merge that fails late", FAIL_AFTER(14000));
    const pending = (await mgr.orch.call("worker_merge_confirm", { workerSessionId: red.id })).data;
    c.check("(2) the merge answers pending with an op id", pending.status === "pending" && typeof pending.opId === "string", JSON.stringify(pending).slice(0, 300));
    const rejected = await waitFor(async () => { const q = await queued(REJECTED, red.id); return q.length ? q : null; }, { what: "the merge-rejected note", timeoutMs: 60000 });
    c.eq("(2) exactly one merge-rejected note is queued, an agent message, naming the worker, the op id and the gate failure", [rejected.length, rejected[0].kind, rejected[0].text.includes(red.id), rejected[0].text.includes(pending.opId), /build gate failed/.test(rejected[0].text)], [1, "agent", true, true, true]);
    await waitFor(async () => (await mgr.orch.call("gate_status", { opId: pending.opId })).data?.state === "settled", { what: "the merge op settled", timeoutMs: 60000 });
    await new Promise((r) => setTimeout(r, 1500)); // the generic echo, if one were wrongly sent, is queued by the settle callback after this point
    c.eq("(2) no merge-failed echo is queued for the same event, and the worktree is kept",[(await queued(FAILED, red.id)).length, fs.existsSync(red.worktreePath)], [0, true]);

    const gone = await readyWorker(c, mgr, "feat(judge): card done while the gate runs", FAIL_AFTER(14000));
    const slow = (await mgr.orch.call("worker_merge_confirm", { workerSessionId: gone.id })).data;
    c.check("(4) the merge answers pending with an op id", slow.status === "pending" && typeof slow.opId === "string", JSON.stringify(slow).slice(0, 300));
    const moved = await c.api.post(`/api/tasks/${gone.task.id}`, { columnKey: "done" });
    c.status("(4) the manager's card is moved to done while the gate still runs", moved, 200);
    const failed = await waitFor(async () => { const q = await queued(FAILED, gone.id); return q.length ? q : null; }, { what: "the merge-failed note", timeoutMs: 60000 });
    c.eq("(4) the rich rejection note is withheld, and the generic merge-failed note is the one signal, a warning, naming the worker, the op id and the failure", [(await queued(REJECTED, gone.id)).length, failed.length, failed[0].kind, failed[0].text.includes(gone.id), failed[0].text.includes(slow.opId), /build gate failed/.test(failed[0].text)], [0, 1, "warning", true, true, true]);
    c.check("(4) the generic note still carries the failing test", failed[0].text.includes("failing: FAIL late.spec.js"), failed[0].text);
  }),

  S("pty-merge-rejection-note-is-withheld-for-a-done-card-and-repeated-for-a-rerun-only-when-the-commit-differs", "a merge whose gate fails notifies the manager once and reports notified true, a re-run of the same commit records its rejection but sends nothing more and reports notified false, a rejection for a new commit is a new note, and a rejection for a card already in the done lane is recorded but sent to nobody", ["worker_merge_confirm", "events_search"], async (c) => {
    const mgr = await c.manager();
    const rejectedFor = (w) => notesToManager(c, mgr, REJECTED).filter((n) => n.includes(w.id));
    const eventsFor = async (w) => ((await mgr.orch.call("events_search", { sessionId: mgr.sess.id, kind: ["merge_rejected"], limit: 50 })).data.events ?? []).filter((e) => JSON.stringify(e).includes(w.id));
    const w = await readyWorker(c, mgr, "feat(judge): rejected twice for one commit", FAIL_ONE);
    const tip1 = tipOf(w.worktreePath);
    const first = (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id })).data;
    c.eq("(A) the first gate run of a branch announces itself as genuinely new, names the commit it ran on, and is not served from a cache", marks(first), { supersededBy: "genuinely-new", currentIdentity: tip1 });
    await waitFor(() => rejectedFor(w).length >= 1, { what: "the first rejection note", timeoutMs: 40000 });
    c.eq("(A) the first rejection notifies the manager", [first.merged, first.notified, rejectedFor(w).length], [false, true, 1]);
    const again = (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id, forceRemoveWorktree: true })).data;
    c.eq("(D) a forced re-run of the same commit announces that it was forced, naming the commit the earlier verdict and this run both cover", marks(again), { supersededBy: "forced", cachedVerdictIdentity: tip1, currentIdentity: tip1 });
    await afterQueued(c, mgr.sess.id);
    c.eq("(D) re-running the same failing commit is refused again, reports notified false and adds no second note, while both rejections are recorded", [again.merged, again.notified, rejectedFor(w).length, (await eventsFor(w)).length], [false, false, 1, 2]);
    c.commitIn(w.worktreePath, "second.txt", "second\n", "feat(judge): a second commit that still fails");
    const tip2 = tipOf(w.worktreePath);
    const next = (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id })).data;
    c.eq("(E) a new commit supersedes the earlier verdict as an identity mismatch, naming both commits", marks(next), { supersededBy: "identity-mismatch", cachedVerdictIdentity: tip1, currentIdentity: tip2 });
    await afterQueued(c, mgr.sess.id);
    c.eq("(E) the same reason for a new commit is a new rejection: notified true and a second note", [next.merged, next.notified, rejectedFor(w).length, (await eventsFor(w)).length], [false, true, 2, 3]);

    const done = await readyWorker(c, mgr, "feat(judge): card done before the rejection", FAIL_ONE);
    c.status("(setup) the card is moved to done", await c.api.post(`/api/tasks/${done.task.id}`, { columnKey: "done" }), 200);
    const quiet = (await soloVerdictOfOp(c.api, done.id));
    await afterQueued(c, mgr.sess.id);
    const ev = await eventsFor(done);
    c.eq("(C) a rejection for a done card is recorded and sent to nobody: notified false and no note", [quiet.merged, quiet.notified, rejectedFor(done).length, ev.length], [false, false, 0, 1]);
  }),
];

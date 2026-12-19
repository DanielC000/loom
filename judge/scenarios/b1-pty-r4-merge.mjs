// B1 pty round 4: how many notes, and of what kind, a busy manager is given when merges settle after the synchronous wait (TS tests merge-batch-completion-notice, system-sentinel-sender-no-coalesce).
// The gate is a real node command that outlasts the 12 second wait, the manager is held busy with FAKE:SLEEP so the notes are queued, and the queue and then the turns the engine receives are read.
import fs from "node:fs";
import path from "node:path";
import { holdBusy, queueOf } from "../lib/drain.mjs";
import { notesOf } from "../lib/notes.mjs";
import { waitFor } from "../lib/client.mjs";
import { doneWorker, events, fixture, gitOk, setCfg } from "../lib/fsgit.mjs";
import { S } from "../lib/runner.mjs";

const REJECTED = "[loom:merge-rejected]";
const BATCH_DONE = "[loom:merge-batch-done]";
const ALREADY = "[loom:already-merged]";
const PASS_AFTER = (ms) => `node -e "setTimeout(()=>process.exit(0),${ms})"`;
const FAIL_AFTER = (ms, name) => `node -e "setTimeout(()=>{console.log('FAIL ${name}');process.exit(1)},${ms})"`;

export default [
  S("pty-batch-landing-past-the-sync-budget-queues-one-batch-done-note-naming-every-branch-and-no-per-branch-already-merged-note", "with the manager busy, a merge_batch of three branches whose gate outlasts the synchronous wait answers pending, and when it lands the manager's queue holds exactly one note, the batch-done note, naming each branch, its task and the op id and never calling a branch already merged, with no already-merged note for any branch, and all three files are on main", ["merge_batch", "GET /api/sessions/:id/queue"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" }, { gate: false });
    if (!gitOk(f.repo, "merge-tree", "--write-tree", "HEAD", "HEAD")) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("(setup) three candidates may be live and the gate takes longer than the synchronous wait", await setCfg(c, f.p, { maxConcurrentWorkers: 10, gateCommand: PASS_AFTER(14000) }), 200);
    const ws = [];
    for (const n of ["a", "b", "c"]) ws.push(await doneWorker(c, f.mgr, { [`batch-${n}.txt`]: `work ${n}\n` }, `feat(judge): batch candidate ${n}`));
    await holdBusy(c, f.mgr.sess.id, "batch-notice-phase", 600000);
    const first = (await f.mgr.orch.call("merge_batch", { workerSessionIds: ws.map((w) => w.id) })).data;
    const opId = first?.op?.opId ?? first?.opId;
    c.check("(setup) the batch answers pending with an op id", first?.status === "pending" && typeof opId === "string", JSON.stringify(first).slice(0, 400));
    const notes = await waitFor(async () => { const q = (await queueOf(c, f.mgr.sess.id)).filter((e) => e.text.includes(BATCH_DONE)); return q.length ? q : null; }, { what: "the batch-done note", timeoutMs: 90000 });
    const landedFiles = ["a", "b", "c"].map((n) => path.join(f.repo, `batch-${n}.txt`));
    await waitFor(() => landedFiles.every((p) => fs.existsSync(p)), { what: "the branches on main", timeoutMs: 20000 }).catch(() => null);
    c.eq("all three candidates' files are on main", landedFiles.map((p) => fs.existsSync(p)), [true, true, true]);
    await new Promise((r) => setTimeout(r, 1500)); // a per-branch note, if one were wrongly sent, is queued by the same settle step
    const done = await events(c, f.mgr, "merge_done");
    c.eq("each landed branch has exactly one merge-done event of its own", ws.map((w) => done.filter((e) => e.workerSessionId === w.id).length), [1, 1, 1]);
    const queue = await queueOf(c, f.mgr.sess.id);
    c.eq("the manager's whole queue is exactly the one batch-done note", [queue.length, notes.length], [1, 1]);
    const text = queue[0]?.text ?? "";
    c.eq("it names every branch and every task of the batch", ws.flatMap((w) => [text.includes(w.branch), text.includes(w.task.id)]), [true, true, true, true, true, true]);
    c.eq("it names the op id and never calls a branch already merged", [text.includes(opId), text.includes("ALREADY_MERGED"), queue.some((e) => e.text.includes(ALREADY))], [true, false, false]);
  }),

  S("pty-two-daemon-notices-of-the-agent-kind-queued-for-a-busy-manager-reach-it-as-two-turns", "with the manager busy, two merges of different workers whose gates fail after the synchronous wait queue one merge-rejected note each, both sent by the daemon itself as agent messages, and the manager receives them in two separate turns, one each, never joined into one", ["worker_merge_confirm", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const ready = async (title, name) => {
      const w = await c.worker(mgr, { title });
      await c.idle(w.id);
      c.commitIn(w.worktreePath, `${w.id.slice(0, 8)}.txt`, "change\n", title);
      return w;
    };
    const one = await ready("feat(judge): first late rejection", "first");
    const two = await ready("feat(judge): second late rejection", "second");
    c.status("(setup) the gate fails after more than the synchronous wait", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: { gateCommand: FAIL_AFTER(14000, "late.spec.js") } }), 200);
    await holdBusy(c, mgr.sess.id, "sentinel-phase", 60000);
    const pa = (await mgr.orch.call("worker_merge_confirm", { workerSessionId: one.id })).data;
    const pb = (await mgr.orch.call("worker_merge_confirm", { workerSessionId: two.id })).data;
    c.check("(setup) both merges answer pending", pa?.status === "pending" && pb?.status === "pending", JSON.stringify([pa, pb]).slice(0, 400));
    const both = await waitFor(async () => { const q = (await queueOf(c, mgr.sess.id)).filter((e) => e.text.includes(REJECTED)); return q.length >= 2 ? q : null; }, { what: "both rejection notes queued", timeoutMs: 90000 });
    c.eq("(setup) the two notes are agent messages, one naming each worker", [both.length, both.map((q) => q.kind), both.some((q) => q.text.includes(one.id)), both.some((q) => q.text.includes(two.id))], [2, ["agent", "agent"], true, true]);
    await waitFor(() => notesOf(c.promptsOf(mgr.sess.id), REJECTED).length >= 2, { what: "both rejection notes delivered to the engine", timeoutMs: 90000 });
    const prompts = c.promptsOf(mgr.sess.id);
    const turnOf = (id) => prompts.findIndex((t) => notesOf([t], REJECTED).some((seg) => seg.includes(id)));
    const perTurn = (id) => notesOf([prompts[turnOf(id)] ?? ""], REJECTED).length;
    c.eq("each note reached the engine, in two different turns, each holding exactly one rejection note", [turnOf(one.id) >= 0, turnOf(two.id) >= 0, turnOf(one.id) !== turnOf(two.id), perTurn(one.id), perTurn(two.id)], [true, true, true, 1, 1]);
  }),
];

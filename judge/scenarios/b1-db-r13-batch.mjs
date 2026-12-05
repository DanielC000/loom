// B1 DB round 13, the durable record of what merge_batch drops (TS test merge-batch-drop-reasons): one batch_merge_dropped event per dropped candidate, carrying the batch op id, the branch, the candidate's own reason and a conflict flag.
// Windows-only on a host whose git lacks merge-tree --write-tree (git < 2.38), like the other merge_batch scenarios.
import { waitFor } from "../lib/client.mjs";
import { openRead } from "../lib/legacy-db.mjs";
import { S } from "../lib/runner.mjs";
import { batchResultOfLanded, batchSettleNote, batchVerdictOfOp } from "../lib/verdict-of-op.mjs";
import { doneWorker, events, fixture, git, gitOk, holdGate, setCfg } from "../lib/fsgit.mjs";

const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const batch = async (f, ...ws) => (await batchResultOfLanded(f.mgr.orch, ws.map((w) => w.id))).data;
const mainBranch = (repo) => git(repo, "symbolic-ref", "--short", "HEAD");
const droppedFor = async (c, f, w) => (await events(c, f.mgr, "batch_merge_dropped")).filter((e) => e.workerSessionId === w.id);

export default [
  S("merge-batch-files-a-drop-event-per-dropped-candidate-with-its-own-reason-and-flags-a-conflict", "merge_batch files one batch_merge_dropped event per dropped candidate carrying the batch op id, its branch and its own reason, even when nothing landed, and flags a candidate that conflicts with a landed one", ["merge_batch", "worker_report", "GET /api/orchestration/events"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n", "shared.txt": "orig\n" });
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("raise the worker cap so four candidates can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const main = mainBranch(f.repo);
    const hand = await doneWorker(c, f.mgr, { "shared.txt": "worker-line\n" });
    const side = await doneWorker(c, f.mgr, { "side.txt": "own work\n" });
    c.commitIn(f.repo, "shared.txt", "main-line\n", "chore(judge): main edits the shared file");
    try { git(hand.worktreePath, "merge", "--no-ff", "-m", "Merge main with a hand-resolved conflict", main); } catch { /* the conflict is the point */ }
    c.commitIn(hand.worktreePath, "shared.txt", "resolved by hand\n", "Merge main with a hand-resolved conflict (resolved)");
    git(side.worktreePath, "checkout", "-q", "-b", "side-line");
    c.commitIn(side.worktreePath, "side-only.txt", "not on main\n", "feat(judge): a side line");
    git(side.worktreePath, "checkout", "-q", side.branch);
    git(side.worktreePath, "merge", "--no-ff", "-m", "Merge the side line", "side-line");

    const held1 = await batchVerdictOfOp(f.mgr.orch, [hand.id, side.id]);
    const r1 = { opId: held1.opId, ...(held1.pending ? {} : held1.verdict) };
    const fallbackOf = (w) => (r1.fallback ?? []).find((x) => x.workerSessionId === w.id);
    const note1 = held1.pending ? await batchSettleNote(c, f.mgr, held1.opId) : null;
    const clip = (reason) => (reason.length > 220 ? `${reason.slice(0, 220)}…` : reason);
    if (held1.pending) c.eq("(1) the batch went pending and settled with nothing landed because every candidate was dropped", [held1.status.state, held1.status.outcome, held1.status.skipReason, held1.status.batchLanded, typeof r1.opId], ["settled", "skipped", "all-candidates-dropped", false, "string"]);
    else c.eq("(1) nothing landed and the batch names an op id", [r1.ok, r1.landedCount ?? (r1.landed ?? []).length, typeof r1.opId], [false, 0, "string"]);
    const evHand = await droppedFor(c, f, hand);
    const evSide = await droppedFor(c, f, side);
    c.eq("(2) one drop event per candidate, both carrying the batch op id and the candidate's own branch", [evHand.length, evSide.length, evHand[0]?.detail?.opId, evSide[0]?.detail?.opId, evHand[0]?.detail?.branch, evSide[0]?.detail?.branch], [1, 1, r1.opId, r1.opId, hand.branch, side.branch]);
    if (held1.pending) c.eq("(2) the manager's settle note carries each candidate's event reason (clipped as the note clips it), and the two reasons differ", [note1.includes(`worker ${hand.id.slice(0, 8)}: ${clip(evHand[0]?.detail?.reason ?? "")}`), note1.includes(`worker ${side.id.slice(0, 8)}: ${clip(evSide[0]?.detail?.reason ?? "")}`), typeof evHand[0]?.detail?.reason, evHand[0]?.detail?.reason !== evSide[0]?.detail?.reason], [true, true, "string", true]);
    else c.eq("(2) each event carries the same reason as the candidate's fallback row, and the two reasons differ", [evHand[0]?.detail?.reason === fallbackOf(hand)?.reason, evSide[0]?.detail?.reason === fallbackOf(side)?.reason, typeof fallbackOf(hand)?.reason, fallbackOf(hand)?.reason !== fallbackOf(side)?.reason], [true, true, "string", true]);
    c.check("(2) the hand-resolved candidate's event names resolution content and the side-merge candidate's names unreachability", /conflict-resolution content/.test(evHand[0]?.detail?.reason ?? "") && /not reachable from main/.test(evSide[0]?.detail?.reason ?? ""), JSON.stringify([evHand[0]?.detail?.reason, evSide[0]?.detail?.reason]));
    c.eq("(2) neither event is flagged as a conflict", [evHand[0]?.detail?.conflict, evSide[0]?.detail?.conflict], [false, false]);

    const a = await doneWorker(c, f.mgr, { "dup.txt": "from a\n" });
    const b = await doneWorker(c, f.mgr, { "dup.txt": "from b\n" });
    const held2 = await batchVerdictOfOp(f.mgr.orch, [a.id, b.id]);
    const r2 = { opId: held2.opId, ...(held2.pending ? {} : held2.verdict) };
    const note2 = held2.pending ? await batchSettleNote(c, f.mgr, held2.opId) : null;
    const landed = held2.pending ? [a, b].filter((w) => note2.includes(`(branch ${w.branch}, commit `)).map((w) => w.branch) : (r2.landed ?? []).map((l) => l.branch);
    c.eq("(3) the first candidate lands and the second does not", [landed.includes(a.branch), landed.includes(b.branch)], [true, false]);
    const evB = await droppedFor(c, f, b);
    c.eq("(3) the conflicting candidate's event is flagged conflict:true under the second batch's op id and names the cherry-pick conflict", [evB.length, evB[0]?.detail?.conflict, evB[0]?.detail?.opId === r2.opId, evB[0]?.detail?.opId !== r1.opId, /conflict cherry-picking/.test(evB[0]?.detail?.reason ?? "")], [1, true, true, true, true]);
    c.eq("(3) the landed candidate has no drop event", (await droppedFor(c, f, a)).length, 0);
  }),
  S("merge-batch-called-twice-for-the-same-candidates-runs-one-batch-and-hands-both-callers-its-result", "a second merge_batch for the same candidate set, fired while the first batch's gate is held, attaches to the first: the gate runs once and both callers get the same op id and the same landed commits", ["merge_batch", "worker_report"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" }, { gate: false });
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("raise the worker cap so two candidates can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const hold = holdGate(c);
    c.status("install the holding gate", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
    const a = await doneWorker(c, f.mgr, { "feature-a.txt": "a\n" });
    const b = await doneWorker(c, f.mgr, { "feature-b.txt": "b\n" });
    const first = batch(f, a, b);
    await waitFor(() => hold.runs() >= 1, { what: "the first batch's gate running", timeoutMs: 120000 });
    const heldOps = () => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT op_id AS opId, state FROM pending_gate_ops WHERE project_id = ? AND kind = 'merge'").all(f.p.id); } finally { db.close(); } };
    const attached = (await f.mgr.orch.call("merge_batch", { workerSessionIds: [a.id, b.id] })).data;
    const heldRows = heldOps();
    c.eq("(held) a raw second call answers pending under the in-flight op's id, the one merge op row is that op and still unsettled, and the gate has run once", [attached?.status, typeof attached?.opId, heldRows.map((o) => [o.opId === attached?.opId, o.state !== "settled"]), hold.runs()], ["pending", "string", [[true, true]], 1]);
    const second = batch(f, a, b);
    hold.release();
    const [r1, r2] = await Promise.all([first, second]);
    c.eq("(held) the op the raw call attached to while the gate was held is the one both callers' verdict carries", [r1.opId === attached?.opId, r2.opId === attached?.opId], [true, true]);
    c.eq("both callers see an ok batch that landed both branches", [r1.ok, r2.ok, (r1.landed ?? []).length, (r2.landed ?? []).length], [true, true, 2, 2]);
    c.eq("both callers got the same op id and the same landed commits", [typeof r1.opId, r2.opId === r1.opId, JSON.stringify((r2.landed ?? []).map((l) => l.sha).sort()) === JSON.stringify((r1.landed ?? []).map((l) => l.sha).sort())], ["string", true, true]);
    c.eq("the gate ran exactly once for the two calls", hold.runs(), 1);
    const db = openRead(c.daemon.loomHome);
    const ops = (() => { try { return db.prepare("SELECT op_id AS opId, state FROM pending_gate_ops WHERE project_id = ? AND kind = 'merge'").all(f.p.id); } finally { db.close(); } })();
    c.eq("exactly one merge op row exists for the project, it is the batch both callers saw, and it is settled", ops.map((o) => [o.opId === r1.opId, o.state]), [[true, "settled"]]);
  }),
];

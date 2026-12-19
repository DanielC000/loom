// fs-git B1 round 27: card policies inside merge_batch (TS test card-policy-merge-batch, cases B and F). A candidate whose card a policy blocks is reported not started with the policy's refusal and never lands, never solo-confirmed by the batch; its unblocked batchmates land.
// A waiver recorded through the human REST route stands in for the TS test's filed review (a different way to satisfy the same policy). Windows-only on a host whose git lacks merge-tree --write-tree (git < 2.38).
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, fixture, gitOk, setCfg } from "../lib/fsgit.mjs";
import { awaitSettled } from "../lib/verdict-of-op.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const onMain = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);
/** One merge_batch whose answer is read as it is. A pending answer is waited out through gate_status and the same ids are asked once more for the settled verdict; a blocked candidate lowers the assembled count, so no count is demanded here and the checks read the rows. */
async function batchOf(orch, ids) {
  const first = await orch.call("merge_batch", { workerSessionIds: ids });
  if (first.data?.status !== "pending") return first.data;
  await awaitSettled(orch, first.data.opId);
  return (await orch.call("merge_batch", { workerSessionIds: ids })).data;
}
const policyFor =(taskId) => [{ id: "pc", name: "Blocked card policy", match: { cardIds: [taskId] }, require: [{ kind: "code-review-report" }] }];

async function blockedFixture(c, names) {
  const f = await fixture(c);
  if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return null; }
  c.status("raise the worker cap so three workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
  const ws = [];
  for (const n of names) ws.push(await doneWorker(c, f.mgr, { [`${n}.txt`]: `${n}\n` }));
  c.status("the policy blocking the first card", await setCfg(c, f.p, { cardPolicies: policyFor(ws[0].task.id) }), 200);
  return { f, ws };
}

export default [
  S("merge-batch-lands-the-unblocked-candidates-and-reports-the-policy-blocked-one-not-started-until-its-policy-is-met", "a merge_batch of three candidates with one blocked by a card policy lands the two others, reports the blocked one in fallback as not started with the policy's refusal and no landing of its own, and a later solo confirm after a waiver lands it, the refusal not cached", ["merge_batch", "worker_merge_confirm"], async (c) => {
    const s = await blockedFixture(c, ["a", "b", "x"]);
    if (!s) return;
    const { f, ws: [x0, b, x] } = s;
    const blocked = x0;
    const r = await batchOf(f.mgr.orch, [blocked.id, b.id, x.id]);
    dbg("batch", r);
    const fb = (r.fallback ?? []).find((e) => e.workerSessionId === blocked.id);
    c.eq("the unblocked candidates landed and the blocked one did not", [(r.landed ?? []).map((l) => l.branch).sort(), onMain(f.repo, "a.txt"), onMain(f.repo, "b.txt"), onMain(f.repo, "x.txt")], [[b.branch, x.branch].sort(), false, true, true]);
    c.check("the blocked candidate is in fallback as not started, its reason naming the policy and the waiver", fb?.started === false && /Blocked card policy/.test(fb.reason ?? "") && /waiver/.test(fb.reason ?? ""), JSON.stringify(fb));
    c.eq("no batchmate has a fallback entry of its own", (r.fallback ?? []).filter((e) => e.workerSessionId !== blocked.id).length, 0);
    const waived = await c.api.post(`/api/tasks/${blocked.task.id}/policy-waivers`, { policyId: "pc", requirement: "code-review-report", reason: "judge waiver" });
    c.status("the waiver is recorded", waived, 200);
    const land = await confirm(f.mgr, blocked);
    c.eq("after the waiver a solo confirm lands the blocked candidate (the batch refusal was not cached)", [land.merged, onMain(f.repo, "a.txt")], [true, true]);
  }),
  S("merge-batch-of-a-blocked-and-a-good-candidate-lands-only-the-good-one-and-reports-the-blocked-one-not-started", "a merge_batch of two candidates with one blocked by a card policy lands the good one and reports the blocked one in fallback as not started with the policy's refusal, nothing of it landed", ["merge_batch"], async (c) => {
    const s = await blockedFixture(c, ["x", "y"]);
    if (!s) return;
    const { f, ws: [blocked, good] } = s;
    const r = await batchOf(f.mgr.orch, [blocked.id, good.id]);
    dbg("batch", r);
    const fb = (r.fallback ?? []).find((e) => e.workerSessionId === blocked.id);
    c.eq("the good candidate landed and the blocked one did not", [onMain(f.repo, "y.txt"), onMain(f.repo, "x.txt")], [true, false]);
    c.check("the blocked candidate is in fallback as not started with the policy refusal", fb?.started === false && /Blocked card policy/.test(fb.reason ?? ""), JSON.stringify(fb));
  }),
];

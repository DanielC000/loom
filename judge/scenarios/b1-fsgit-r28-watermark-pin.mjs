// fs-git B1 round 28: the batch's fast-forward is pinned to the branch the stored mainline watermark names, not to whatever branch the canonical checkout is on when the batch is cut (TS test batch-merge-watermark-branch-pin, P1 and P2).
// The watermark is set by a real first landing (trustedFixture). The divert is a PLANTED state: a hand `git checkout -b` on the canonical repo, before the batch (P1) or from the batch's own gate run (P2).
// Not mapped: W1, U1 and U2 corrupt or stub the watermark row, which the judge cannot do (the test seed is closed by design); P3 (detached HEAD, no watermark) is not built.
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { batchVerdictOfOp } from "../lib/verdict-of-op.mjs";
import { doneWorker, git, gitOk, scriptGate, setCfg, trustedFixture } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");

async function twoWorkers(c, f) {
  c.status("raise the worker cap so two workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
  return [await doneWorker(c, f.mgr, { "a.txt": "a\n" }, "feat(judge): batch a"), await doneWorker(c, f.mgr, { "b.txt": "b\n" }, "feat(judge): batch b")];
}

/** What a diverted batch must leave: refused as branchDiverted, nothing started or landed, main and the stray branch where they were. */
function checkRefused(c, f, r, stray, sha0) {
  c.eq("the batch is refused as a branch divert, landing nothing and starting no fallback", [r.ok, r.branchDiverted, r.landed, Array.isArray(r.fallback) && r.fallback.every((x) => x.started !== true)], [false, true, [], true]);
  c.eq("main's ref and the stray branch are both where they were: the refusal came before anything was cherry-picked or merged", [git(f.repo, "rev-parse", `refs/heads/${f.main}`), git(f.repo, "rev-parse", `refs/heads/${stray}`)], [sha0, sha0]);
}

export default [
  S("merge-batch-refuses-a-divert-that-predates-the-batch-and-names-the-watermarks-branch-as-expected", "a canonical checkout switched to a stray branch by hand before the batch is dispatched refuses the batch, with the watermark's branch as the expected one and the stray branch as the observed one", ["merge_batch"], async (c) => {
    const f = await trustedFixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    const [a, b] = await twoWorkers(c, f);
    const sha0 = git(f.repo, "rev-parse", "HEAD");
    git(f.repo, "checkout", "-q", "-b", "stray-before-the-batch");
    c.eq("(PLANTED divert) canonical is on the stray branch at main's tip before the batch is dispatched", [f.head(), git(f.repo, "rev-parse", "HEAD")], ["stray-before-the-batch", sha0]);
    const v = await batchVerdictOfOp(f.mgr.orch, [a.id, b.id]);
    dbg("p1", v);
    c.eq("the first batch call answered without going pending", v.pending, false);
    const r = v.verdict;
    checkRefused(c, f, r, "stray-before-the-batch", sha0);
    c.eq("the reason names the watermark's branch as expected and the stray branch as observed", [(r.reason ?? "").includes(`"${f.main}"`), (r.reason ?? "").includes('"stray-before-the-batch"')], [true, true]);
    c.eq("the reason names the human-only reset route and the self-service checkout tool as remedies", [(r.reason ?? "").includes("POST /api/projects/:id/mainline-watermark/reset"), (r.reason ?? "").includes("project_checkout_branch")], [true, true]);
  }),
  S("merge-batch-refuses-a-divert-made-by-its-own-gate-run-and-leaves-main-and-the-stray-branch-untouched", "a canonical checkout switched to a stray branch while the batch's gate runs refuses the batch as a branch divert, and neither main nor the stray branch advances", ["merge_batch"], async (c) => {
    const f = await trustedFixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    const g = scriptGate(c);
    g.plan([{ steps: [{ git: ["-C", path.resolve(f.repo), "checkout", "-q", "-b", "stray-during-the-gate"] }] }, {}]);
    await g.install(f.p);
    const [a, b] = await twoWorkers(c, f);
    const sha0 = git(f.repo, "rev-parse", "HEAD");
    const v = await batchVerdictOfOp(f.mgr.orch, [a.id, b.id]);
    dbg("p2", v);
    c.eq("the first batch call answered without going pending, after the gate ran once", [v.pending, g.runs()], [false, 1]);
    c.eq("(PLANTED divert, made by the gate command) canonical is on the stray branch", f.head(), "stray-during-the-gate");
    checkRefused(c, f, v.verdict, "stray-during-the-gate", sha0);
  }),
];

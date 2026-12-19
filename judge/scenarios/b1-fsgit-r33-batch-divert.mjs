// fs-git B1 round 33: a batch refused because its own gate run diverted the canonical checkout (TS tests batch-merge-branch-diverted-no-fallback and batch-merge-diverted-not-cached, card b801bad0).
// Round 28's second scenario already reads the refusal, the untouched refs and that no fallback started; this one adds what those two TS tests read beyond it: the per-candidate guidance text, the candidates' branches and cards left alone, the durable batch_merge_branch_diverted event, and (the not-cached test) a second call, after the checkout is restored, that runs the gate again and lands.
// PLANTED: the divert (the gate command's own `git checkout -b` in the canonical repository, the same shape as round 28) and the human restore (a hand `git checkout` and `git branch -D`).
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { batchVerdictOfOp } from "../lib/verdict-of-op.mjs";
import { doneWorker, events, git, gitOk, scriptGate, setCfg, trustedFixture } from "../lib/fsgit.mjs";

const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const columnOf = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json?.columnKey;

export default [
  S("merge-batch-refused-by-a-divert-in-its-gate-starts-no-fallback-files-one-event-and-lands-on-a-second-call-after-the-restore", "a batch whose gate run diverts the canonical checkout is refused with each candidate's restore guidance, files one divert event and leaves both branches and cards alone; after the checkout is restored the same call runs the gate again and lands both", ["merge_batch"], async (c) => {
    const f = await trustedFixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    const g = scriptGate(c);
    g.plan([{ steps: [{ git: ["-C", path.resolve(f.repo), "checkout", "-q", "-b", "stray-r33"] }] }, {}]);
    await g.install(f.p);
    c.status("raise the worker cap so two workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const a = await doneWorker(c, f.mgr, { "a.txt": "a\n" }, "feat(judge): divert batch a");
    const b = await doneWorker(c, f.mgr, { "b.txt": "b\n" }, "feat(judge): divert batch b");
    const sha0 = git(f.repo, "rev-parse", "HEAD");
    const tipsBefore = [a, b].map((w) => git(f.repo, "rev-parse", w.branch));
    const first = await batchVerdictOfOp(f.mgr.orch, [a.id, b.id]);
    const r1 = first.verdict;
    c.eq("the first call answered without going pending, after the gate ran once, and canonical is on the stray branch (PLANTED, made by the gate command)", [first.pending, g.runs(), f.head()], [false, 1, "stray-r33"]);
    c.eq("it is refused as a branch divert, landing nothing, with both candidates reported as not started", [r1.ok, r1.branchDiverted, r1.landed, Array.isArray(r1.fallback) && r1.fallback.length === 2 && r1.fallback.every((x) => x.started === false)], [false, true, [], true]);
    c.eq("each candidate's reason names the restore-before-confirm guidance", (r1.fallback ?? []).map((x) => /restore it BEFORE any worker_merge_confirm/.test(x.reason ?? "")), [true, true]);
    c.eq("neither candidate's branch moved and both cards are still in review", [[a, b].map((w) => git(f.repo, "rev-parse", w.branch)), [await columnOf(c, a), await columnOf(c, b)]], [tipsBefore, ["review", "review"]]);
    c.eq("main's ref and the stray branch are both still at the pre-batch sha", [git(f.repo, "rev-parse", `refs/heads/${f.main}`), git(f.repo, "rev-parse", "refs/heads/stray-r33")], [sha0, sha0]);
    const diverted = await events(c, f.mgr, "batch_merge_branch_diverted");
    c.eq("exactly one durable divert event names the expected branch and the observed stray branch", diverted.map((e) => [e.detail.expectedBranch, e.detail.observedBranch]), [[f.main, "stray-r33"]]);
    git(f.repo, "checkout", "-q", f.main);
    git(f.repo, "branch", "-q", "-D", "stray-r33");
    c.eq("(PLANTED human restore) canonical is back on the main branch and the candidates' branches are unchanged", [f.head(), [a, b].map((w) => git(f.repo, "rev-parse", w.branch))], [f.main, tipsBefore]);
    const second = await batchVerdictOfOp(f.mgr.orch, [a.id, b.id]);
    const r2 = second.verdict;
    c.eq("the second call, with the same workers, ran the gate again (two runs in all), not a replay of the divert verdict", [second.pending, g.runs()], [false, 2]);
    c.eq("it landed both candidates", [r2.ok, [...(r2.landed ?? []).map((l) => l.branch)].sort()], [true, [a.branch, b.branch].sort()]);
    c.eq("main advanced past the pre-batch sha", git(f.repo, "rev-parse", `refs/heads/${f.main}`) !== sha0, true);
  }),
];

// fs-git B1 round 40 (card 31ab000b round 2): a batch landing advances an ESTABLISHED mainline watermark, the batch twin of the solo read in b1-fsgit-r1-trailers.
// The watermark is read as the start point `project_checkout_branch {create:true}` answers (sessions/service.ts createProjectBranch). The seeding landing is trustedFixture's solo landing.
// A mutant that leaves the watermark at the seed leaves the create answering the seed tip, so the read must equal the batch head.
import { S } from "../lib/runner.mjs";
import { batchResultOfLanded } from "../lib/verdict-of-op.mjs";
import { doneWorker, git, gitOk, setCfg, trustedFixture } from "../lib/fsgit.mjs";

const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");

export default [
  S("merge-batch-landing-advances-an-established-mainline-watermark-to-the-batch-head", "after a solo landing has established the mainline watermark, a two-worker merge_batch landing moves it to the batch head on the same branch, read as the start of a created branch", ["merge_batch", "project_checkout_branch"], async (c) => {
    const f = await trustedFixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("raise the worker cap so two workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const a = await doneWorker(c, f.mgr, { "a.txt": "a\n" }, "feat(judge): batch a");
    const b = await doneWorker(c, f.mgr, { "b.txt": "b\n" }, "feat(judge): batch b");
    const seedSha = git(f.repo, "rev-parse", "HEAD");
    const r = (await batchResultOfLanded(f.mgr.orch, [a.id, b.id])).data;
    const sha = git(f.repo, "rev-parse", "HEAD");
    c.eq("the batch lands and main moved past the seeding landing", [r.ok, sha !== seedSha, git(f.repo, "rev-parse", "--abbrev-ref", "HEAD")], [true, true, f.main]);
    const created = (await f.mgr.orch.call("project_checkout_branch", { branch: "wm-read-batch", create: true })).data;
    c.eq("the created branch starts at the batch head and names the landed branch as the previous one", [created.ok, created.sha, created.previousBranch], [true, sha, f.main]);
  }),
];

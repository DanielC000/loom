// fs-git B1 round 5: a merge_batch drops a candidate cut from a commit the checked-out mainline never incorporated and lands the others. Windows-only on a host whose
// git lacks merge-tree --write-tree (git < 2.38).
import { S } from "../lib/runner.mjs";
import { doneWorker, fixture, git, gitOk, setCfg } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 2500)); };
const onMain = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");

export default [
  S("merge-batch-drops-a-candidate-cut-from-another-lineage-and-lands-the-rest", "a merge_batch of one worker cut from the mainline and one cut from an unrelated branch the mainline never incorporated lands the first and drops the second naming the fork-point divergence, that recycling cannot clear it and that a fresh worker is the remedy, without aborting the batch or touching the checkout", ["merge_batch (fork point)"], async (c) => {
    const f = await fixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("raise the worker cap so both workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const main = git(f.repo, "symbolic-ref", "--short", "HEAD");
    const c0 = git(f.repo, "rev-parse", "HEAD");
    const good = await doneWorker(c, f.mgr, { "good.txt": "good work\n" });
    const good2 = await doneWorker(c, f.mgr, { "good2.txt": "second good work\n" });
    git(f.repo, "checkout", "-q", "-b", "atlas-d", c0);
    c.commitIn(f.repo, "atlas-d.txt", "atlas work\n", "chore(judge): atlas work");
    const atlasTip = git(f.repo, "rev-parse", "HEAD");
    const stray = await doneWorker(c, f.mgr, { "stray.txt": "stray work\n" });
    git(f.repo, "checkout", "-q", main);
    c.eq("(setup) the stray's cut point is not an ancestor of the mainline and the good one's is", [gitOk(f.repo, "merge-base", "--is-ancestor", atlasTip, "HEAD"), gitOk(f.repo, "merge-base", "--is-ancestor", c0, "HEAD")], [false, true]);
    const before = git(f.repo, "rev-parse", "HEAD");
    const r = (await f.mgr.orch.callSettled("merge_batch", { workerSessionIds: [good.id, good2.id, stray.id] })).data;
    dbg("batch", r);
    c.eq("(D) the batch is not aborted and exactly the two mainline-cut candidates landed", [r.ok, (r.landed ?? []).map((l) => l.branch).sort()], [true, [good.branch, good2.branch].sort()]);
    c.eq("(D) main gained both good files and not the stray's, and the checkout stays on the mainline branch", [onMain(f.repo, "good.txt"), onMain(f.repo, "good2.txt"), onMain(f.repo, "stray.txt"), git(f.repo, "symbolic-ref", "--short", "HEAD"), git(f.repo, "rev-parse", "HEAD") !== before], [true, true, false, main, true]);
    const row = (r.fallback ?? []).find((x) => x.workerSessionId === stray.id);
    c.check("(D) the stray is left to its own confirm with a reason naming the divergence, that recycling cannot clear it, and a fresh worker", !!row && /is not an ancestor of the current mainline target/.test(row.reason ?? "") && /cannot be cleared by recycling/i.test(row.reason ?? "") && (r.noteTag !== undefined || /fresh worker/.test(row.reason ?? "")), JSON.stringify(r.fallback));
  }),
];

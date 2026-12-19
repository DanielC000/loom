// fs-git B1 round 27: a tag named exactly like a worker's branch must never decide what lands (TS test branch-identity-ambiguity-2, sections 1, 2 and 4).
// The tag is PLANTED in the canonical repository after the worker reported done. A bare revision of the branch name resolves the tag before the branch, so a landing that squashed or cherry-picked the bare name would land the tag's content (or nothing).
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, fixture, git, gitOk, setCfg } from "../lib/fsgit.mjs";
import { batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const onMain = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);
const plumb = (repo, input, ...a) => execFileSync("git", a, { cwd: repo, input, encoding: "utf8" }).trim();
/** A commit that adds `attacker-content.txt` on top of main's head, reachable from no branch. */
const attackerCommit = (repo) => {
  const blob = plumb(repo, "planted by the tag\n", "hash-object", "-w", "--stdin");
  const tree = plumb(repo, `100644 blob ${blob}\tattacker-content.txt\n`, "mktree");
  return git(repo, "commit-tree", tree, "-p", "HEAD", "-m", "attacker commit");
};

export default [
  S("merge-confirm-lands-the-workers-commit-when-a-tag-named-like-its-branch-points-at-an-unrelated-commit", "a tag with the worker branch's exact name pointing at an unrelated commit does not change what a solo confirm lands: the worker's own file lands and the tag's file does not", ["worker_merge_confirm"], async (c) => {
    const f = await fixture(c);
    const w = await doneWorker(c, f.mgr, { "real-work.txt": "the worker's real content\n" });
    git(f.repo, "tag", w.branch, attackerCommit(f.repo));
    const r = await confirm(f.mgr, w);
    dbg("confirm", r);
    c.eq("(PLANTED tag) the confirm merges and main carries the worker's file and not the tag's", [r.merged, onMain(f.repo, "real-work.txt"), onMain(f.repo, "attacker-content.txt")], [true, true, false]);
  }),
  S("merge-confirm-lands-the-workers-commit-when-a-tag-named-like-its-branch-points-at-main", "a tag with the worker branch's exact name pointing at main's head, which would read as nothing to land, does not make a solo confirm a no-op: the worker's file lands", ["worker_merge_confirm"], async (c) => {
    const f = await fixture(c);
    const w = await doneWorker(c, f.mgr, { "real-work.txt": "the worker's real content\n" });
    git(f.repo, "tag", w.branch, git(f.repo, "rev-parse", "HEAD"));
    const r = await confirm(f.mgr, w);
    dbg("confirm", r);
    c.eq("(PLANTED tag) the confirm merges with no empty-landing verdict and main carries the worker's file", [r.merged, r.emptyKind, onMain(f.repo, "real-work.txt")], [true, undefined, true]);
  }),
  S("merge-batch-lands-the-workers-commit-when-a-tag-named-like-its-branch-points-at-an-unrelated-commit", "a tag with a candidate branch's exact name pointing at an unrelated commit does not change what merge_batch lands: the candidate's own file lands and the tag's file does not", ["merge_batch"], async (c) => {
    const f = await fixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("raise the worker cap so two workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const w = await doneWorker(c, f.mgr, { "real-work.txt": "the worker's real content\n" });
    const sibling = await doneWorker(c, f.mgr, { "sibling.txt": "sibling content\n" });
    git(f.repo, "tag", w.branch, attackerCommit(f.repo));
    const r = (await batchResultOfLanded(f.mgr.orch, [w.id, sibling.id])).data;
    dbg("batch", r);
    c.eq("(PLANTED tag) the batch lands both candidates and main carries the tagged one's file and not the tag's", [r.ok, (r.landed ?? []).length, onMain(f.repo, "real-work.txt"), onMain(f.repo, "sibling.txt"), onMain(f.repo, "attacker-content.txt")], [true, 2, true, true, false]);
  }),
];

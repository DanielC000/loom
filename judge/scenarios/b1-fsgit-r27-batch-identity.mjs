// fs-git B1 round 27: the committer of a commit that merge_batch makes when it cherry-picks a candidate's commits (TS test batch-merge-identity-fallback). The author is always the worker's own; the committer is the host's own identity when git resolves one and Loom's fallback when it does not.
// Each case runs its own daemon with the identity variables in its environment. Windows-only on a host whose git lacks merge-tree --write-tree (git < 2.38).
import { S } from "../lib/runner.mjs";
import { doneWorker, fixture, git, gitOk, setCfg } from "../lib/fsgit.mjs";
import { batchVerdictOfOp } from "../lib/verdict-of-op.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const FALLBACK = "Loom <loom@localhost>";
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");

const batchScenario = (id, title, env, prepare, committer) => S(id, title, ["merge_batch"], async (c) => {
  const f = await fixture(c);
  if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
  prepare(f.repo);
  c.status("raise the worker cap so two workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
  const w = await doneWorker(c, f.mgr, { "feature.txt": "worker content\n" });
  const sibling = await doneWorker(c, f.mgr, { "sibling.txt": "sibling content\n" });
  const workerAuthor = git(w.worktreePath, "log", "-1", "--format=%an <%ae>");
  const v = await batchVerdictOfOp(f.mgr.orch, [w.id, sibling.id]);
  dbg(id, v);
  const landedBoth = v.pending ? [v.status.outcome, v.status.batchLanded, v.status.batchBranchCount] : [v.verdict.ok ? "pass" : "fail", v.verdict.ok, (v.verdict.landed ?? []).length];
  c.eq("the batch lands both candidates", landedBoth, ["pass", true, 2]);
  const sha = git(f.repo, "log", "-1", "--format=%H", "--", "feature.txt");
  c.eq("the commit that added the worker's file is on main with the worker's own author and the expected committer", [sha !== "", sha === "" ? null : git(f.repo, "log", "-1", "--format=%an <%ae>", sha), sha === "" ? null : git(f.repo, "log", "-1", "--format=%cn <%ce>", sha)], [true, workerAuthor, committer]);
}, { own: true, env });

export default [
  batchScenario("merge-batch-with-no-git-identity-commits-under-the-fallback-identity-and-keeps-the-workers-author", "a merge_batch on a host with no git identity lands the candidate's commit with the worker's own author and Loom's fallback identity as committer", {}, () => {}, FALLBACK),
  batchScenario("merge-batch-keeps-a-repository-identity-as-the-committer", "a merge_batch in a repository that has its own identity lands the commit with that identity as committer, never the fallback", {}, (repo) => { git(repo, "config", "user.name", "configured-b"); git(repo, "config", "user.email", "configured-b@loom"); }, "configured-b <configured-b@loom>"),
  batchScenario("merge-batch-keeps-a-configured-name-with-an-email-from-the-environment-as-the-committer", "a merge_batch with the name in the repository config and the email only in the EMAIL variable lands the commit with that name and that address as committer", { EMAIL: "env-c@loom" }, (repo) => git(repo, "config", "user.name", "configured-c"), "configured-c <env-c@loom>"),
  batchScenario("merge-batch-keeps-an-identity-given-only-by-the-git-variables-as-the-committer", "a merge_batch with the identity only in the GIT_AUTHOR_* and GIT_COMMITTER_* variables lands the commit with the committer from them", { GIT_AUTHOR_NAME: "env-author-d", GIT_AUTHOR_EMAIL: "env-author-d@loom", GIT_COMMITTER_NAME: "env-committer-d", GIT_COMMITTER_EMAIL: "env-committer-d@loom" }, () => {}, "env-committer-d <env-committer-d@loom>"),
];

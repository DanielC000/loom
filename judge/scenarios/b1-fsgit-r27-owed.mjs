// fs-git B1 round 27: the owed-landing commit of a HELD branch (merge-main-into-worktree-owed-identity-fallback). A merge_batch candidate that moved during the gate is retained; its confirm unions main into the worktree by hand (commit-tree, then a fast-forward), which is the one commit call of the union that carries its own fallback identity.
// A failing gate refuses the confirm and keeps the worktree holding that commit, so its parents, author and committer can be read. Windows-only on a host whose git lacks merge-tree --write-tree (git < 2.38).
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { confirm, doneWorker, events, fixture, git, gitOk, holdGate, setCfg } from "../lib/fsgit.mjs";
import { batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const FALLBACK = "Loom <loom@localhost>";
const idents = (cwd) => [git(cwd, "log", "-1", "--format=%an <%ae>"), git(cwd, "log", "-1", "--format=%cn <%ce>")];
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");

const owedScenario = (id, title, env, prepare, expected) => S(id, title, ["merge_batch", "worker_merge_confirm"], async (c) => {
  const f = await fixture(c, undefined, { gate: false });
  if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
  prepare(f.repo);
  c.status("raise the worker cap so two workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
  const hold = holdGate(c);
  await setCfg(c, f.p, { gateCommand: hold.command });
  const a = await doneWorker(c, f.mgr, { "feature-a.txt": "a\n" });
  const b = await doneWorker(c, f.mgr, { "feature-b.txt": "b\n" });
  const running = batchResultOfLanded(f.mgr.orch, [a.id, b.id]);
  await waitFor(() => hold.runs() >= 1, { what: "the batch's gate running", timeoutMs: 120000 });
  c.commitIn(a.worktreePath, "late-commit.txt", "late\n", "feat(judge): late-commit.txt");
  hold.release();
  const batch = (await running).data;
  dbg(id + " batch", batch);
  c.eq("(setup) the batch landed A's and B's gated work and retained A with its late commit", [batch.ok, (batch.landed ?? []).some((l) => l.branch === a.branch), (await events(c, f.mgr, "batch_merge_branch_retained")).length, gitOk(f.repo, "cat-file", "-e", "HEAD:late-commit.txt")], [true, true, 1, false]);
  c.status("a gate that fails", await setCfg(c, f.p, { gateCommand: `node -e "process.exit(1)"` }), 200);
  const branchTip = git(a.worktreePath, "rev-parse", "HEAD");
  const mainHead = git(f.repo, "rev-parse", "HEAD");
  const r = await confirm(f.mgr, a);
  dbg(id, r);
  c.eq("the failing gate refuses the confirm of the held branch (reason: build gate failed) and keeps the worktree", [r.merged, r.reason, fs.existsSync(a.worktreePath)], [false, "build gate failed", true]);
  c.eq("the worktree's head is a merge commit whose parents are the branch tip and main's head", git(a.worktreePath, "rev-list", "--parents", "-1", "HEAD").split(" ").slice(1), [branchTip, mainHead]);
  c.eq("the owed-landing commit's author and committer", idents(a.worktreePath), expected);
  c.eq("the worktree holds the late commit and main's work", [fs.existsSync(path.join(a.worktreePath, "late-commit.txt")), fs.existsSync(path.join(a.worktreePath, "feature-b.txt"))], [true, true]);
}, { own: true, env });

const ASKPASS = path.join(path.sep, "nonexistent", "askpass-stub.exe");

export default [
  owedScenario("merge-main-into-the-worktree-of-a-held-branch-with-no-git-identity-commits-under-the-fallback-identity", "the owed-landing commit of a held branch on a host with no git identity is made under Loom's fallback identity as author and committer", {}, () => {}, [FALLBACK, FALLBACK]),
  owedScenario("merge-main-into-the-worktree-of-a-held-branch-keeps-an-author-from-the-environment-and-gives-the-committer-the-fallback", "the owed-landing commit with the author given by GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL and nothing given for the committer keeps the author and gives only the committer the fallback", { GIT_AUTHOR_NAME: "Alice", GIT_AUTHOR_EMAIL: "alice@real" }, () => {}, ["Alice <alice@real>", FALLBACK]),
  owedScenario("merge-main-into-the-worktree-of-a-held-branch-survives-an-ambient-askpass-variable", "the owed-landing commit is still made, with the author kept and the committer under the fallback, when the daemon's environment carries a GIT_ASKPASS", { GIT_ASKPASS: ASKPASS, GIT_AUTHOR_NAME: "AskpassAuthor", GIT_AUTHOR_EMAIL: "askpass-author@example.com" }, () => {}, ["AskpassAuthor <askpass-author@example.com>", FALLBACK]),
];

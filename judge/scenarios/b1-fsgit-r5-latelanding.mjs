// fs-git B1 round 5: a branch a merge_batch retained (it moved during the batch gate) is reviewed and landed by the range it still owes, never by its fork-point diff.
// The scripted gate (lib/fsgit.mjs scriptGate) reverts one of the candidate's files on its own branch while the batch gate runs. Windows-only on a host whose git
// lacks merge-tree --write-tree (git < 2.38).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, events, fixture, git, gitOk, scriptGate, setCfg } from "../lib/fsgit.mjs";
import { batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 2500)); };
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const skip = (c) => c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)");
const onMain = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);
const REVERT = (wt) => [{ git: ["-C", wt, "rm", "-q", "extra-a.txt"] }, { git: ["-C", wt, "commit", "-q", "-m", "feat(judge): late-revert"] }];

/** A merge_batch of A (feature-a.txt and extra-a.txt) and B whose gate removes extra-a.txt on A's branch: A lands as gated and is retained with its revert owed. */
export async function retained(c, { preMain, files } = {}) {
  const f = await fixture(c, files, { gate: false });
  if (!canBatch(f.repo)) { skip(c); return null; }
  c.status("raise the worker cap so both workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
  const sg = scriptGate(c);
  await sg.install(f.p);
  const a = await doneWorker(c, f.mgr, { "feature-a.txt": "a\n", "extra-a.txt": "x\n" });
  const b = await doneWorker(c, f.mgr, { "feature-b.txt": "b\n" });
  const forkPoint = git(a.worktreePath, "rev-parse", "HEAD~2");
  if (preMain) { fs.writeFileSync(path.join(f.repo, preMain), "pre\n"); git(f.repo, "add", "-A"); git(f.repo, "commit", "-q", "-m", `chore(judge): main adds ${preMain} after the branch was cut`); }
  const m0 = git(f.repo, "rev-parse", "HEAD");
  sg.plan([{ steps: REVERT(a.worktreePath) }, {}]);
  const r = (await batchResultOfLanded(f.mgr.orch, [a.id, b.id])).data;
  dbg("batch", r);
  const row = (w) => (r.landed ?? []).find((l) => l.branch === w.branch);
  c.eq("(setup) the batch landed both, A flagged as having moved during the gate, B not", [r.ok, !!row(a), !!row(b), row(a)?.branchAdvancedDuringGate?.phase, row(b)?.branchAdvancedDuringGate], [true, true, true, "pre-stop", undefined]);
  c.eq("(setup) main carries A's batch-landed extra-a.txt and feature-a.txt: the late revert is not on it", [onMain(f.repo, "extra-a.txt"), onMain(f.repo, "feature-a.txt")], [true, true]);
  const retain = (await events(c, f.mgr, "batch_merge_branch_retained")).filter((e) => e.workerSessionId === a.id || e.detail?.workerSessionId === a.id);
  c.eq("(setup) one retain event records the branch tip as liveTip", [retain.length, retain[0]?.detail?.liveTip], [1, git(f.repo, "rev-parse", a.branch)]);
  const assembledTip = retain[0]?.detail?.assembledTip;
  c.eq("(setup) the recorded assembledTip is a commit sha and the branch tip's parent: the late commit is the one commit owed", [/^[0-9a-f]{40}$/.test(assembledTip ?? ""), retain[0]?.detail?.liveTip ? git(f.repo, "rev-parse", `${retain[0].detail.liveTip}^`) === assembledTip : false], [true, true]);
  return { ...f, sg, a, forkPoint, m0, assembledTip, liveTip: retain[0]?.detail?.liveTip };
}
const review = async (s) => (await s.mgr.orch.call("worker_merge", { workerSessionId: s.a.id })).data;
const column = async (c, s) => { const r = await c.api.get(`/api/tasks/${s.a.task.id}`); return [r.status, r.json?.columnKey]; };

export default [
  S("merge-batch-retained-branch-lands-only-the-late-range-it-owes-and-releases-the-hold", "a branch a batch retained after it reverted one of its own files during the gate is reviewed with that late range shown on its own, and its confirm lands exactly that range as one commit that touches only the reverted file, so main ends without the file and with the branch's other work, the branch is finalized and the commit carries the branch trailer", ["merge_batch", "worker_merge", "worker_merge_confirm"], async (c) => {
    const s = await retained(c);
    if (!s) return;
    const rev = await review(s);
    dbg("review", rev);
    const lr = rev.lateRange;
    c.eq("(review) the ordinary fork-point diff is unchanged: one file, feature-a.txt", [rev.filesChanged, (rev.files ?? []).map((x) => x.file)], [1, ["feature-a.txt"]]);
    c.eq("(review) the late range is shown on its own: both tips, one file extra-a.txt, one deletion and no insertion", [lr?.assembledTip, lr?.liveTip, lr?.filesChanged, (lr?.files ?? []).map((x) => x.file), lr?.deletions, lr?.insertions], [s.assembledTip, s.liveTip, 1, ["extra-a.txt"], 1, 0]);
    c.eq("(review) the late range lists the late commit's subject", lr?.commitSubjects, ["feat(judge): late-revert"]);
    const before = git(s.repo, "rev-parse", "HEAD");
    const land = await confirm(s.mgr, s.a);
    dbg("land", land);
    c.eq("(land) the confirm merges and main ends without the reverted file but with the branch's other work", [land.merged, onMain(s.repo, "extra-a.txt"), onMain(s.repo, "feature-a.txt")], [true, false, true]);
    const after = git(s.repo, "rev-parse", "HEAD");
    c.eq("(land) exactly one new commit lands and it touches only extra-a.txt", [git(s.repo, "rev-list", "--count", `${before}..${after}`), git(s.repo, "diff", "--name-only", before, after)], ["1", "extra-a.txt"]);
    c.eq("(land) that commit carries the branch trailer", git(s.repo, "log", "-1", "--format=%B").split("\n").includes(`Loom-Worker-Branch: ${s.a.branch}`), true);
    c.eq("(land) one merge_done is filed for the worker", (await events(c, s.mgr, "merge_done")).filter((e) => e.workerSessionId === s.a.id || e.detail?.workerSessionId === s.a.id).length, 1);
    c.eq("(land) the branch is deleted and the card moved to done", [git(s.repo, "branch", "--list", s.a.branch), await column(c, s)], ["", [200, "done"]]);
  }),

  S("merge-batch-retained-branch-rewritten-is-refused-as-held-and-nothing-lands", "a retained branch whose history was rewritten so the batch's assembled tip is no longer its ancestor is reviewed with no late range and a warning and its confirm is refused as HELD naming the rewrite, leaving main, the branch and the worktree as they were", ["merge_batch", "worker_merge", "worker_merge_confirm"], async (c) => {
    const w = await retained(c);
    if (!w) return;
    git(w.a.worktreePath, "reset", "-q", "--hard", w.forkPoint);
    c.commitIn(w.a.worktreePath, "feature-a.txt", "rewritten\n", "feat(judge): rewritten");
    c.eq("(rewritten setup) the batch's assembled tip is not an ancestor of the rewritten branch", gitOk(w.repo, "merge-base", "--is-ancestor", w.assembledTip, w.a.branch), false);
    const rev = await review(w);
    dbg("review rewritten", rev);
    c.eq("(rewritten) the review presents no late range and warns that the held branch was rewritten", [rev.lateRange, /is not an ancestor of the branch tip/.test(rev.warning ?? "")], [undefined, true]);
    const before = git(w.repo, "rev-parse", "HEAD");
    const r = await confirm(w.mgr, w.a);
    dbg("confirm rewritten", r);
    c.eq("(rewritten) the confirm is refused as HELD naming the rewrite, with main untouched and the branch and worktree intact", [r.merged, /is HELD but its recorded assembledTip/.test(r.reason ?? ""), /\(the branch was rewritten\)/.test(r.reason ?? ""), git(w.repo, "rev-parse", "HEAD"), git(w.repo, "branch", "--list", w.a.branch) !== "", fs.existsSync(w.a.worktreePath)], [false, true, true, before, true, true]);
  }),

  S("merge-batch-retained-branch-moved-after-review-is-refused-by-the-reviewed-tip-rule", "a retained branch that gains a commit after its review is refused by the reviewed-tip rule and nothing lands", ["merge_batch", "worker_merge", "worker_merge_confirm"], async (c) => {
    const m = await retained(c);
    if (!m) return;
    await review(m);
    c.commitIn(m.a.worktreePath, "after-review.txt", "unreviewed\n", "feat(judge): after review");
    const mBefore = git(m.repo, "rev-parse", "HEAD");
    const rm = await confirm(m.mgr, m.a);
    dbg("confirm moved", rm);
    c.eq("(moved) a commit made after the review is refused by the reviewed-tip rule and nothing lands", [rm.merged, /reviewed/i.test(rm.reason ?? ""), git(m.repo, "rev-parse", "HEAD"), onMain(m.repo, "after-review.txt")], [false, true, mBefore, false]);
  }),

  S("merge-batch-keeps-reporting-a-retained-branch-held-after-its-branch-is-deleted-by-hand", "a branch a batch retained is reported held, not started, with a reason naming worker_merge and that its commits were never gated, in a later batch, and still so once its branch ref was deleted by hand, with main unmoved", ["merge_batch"], async (c) => {
    const s = await retained(c);
    if (!s) return;
    const heldEntry = (r) => (r.fallback ?? []).find((x) => x.workerSessionId === s.a.id);
    const before = git(s.repo, "rev-parse", "HEAD");
    const r1 = (await s.mgr.orch.callSettled("merge_batch", { workerSessionIds: [s.a.id] })).data;
    dbg("held", r1);
    c.eq("(held) the retained branch is reported held and not started", [heldEntry(r1)?.started, /worker_merge/.test(heldEntry(r1)?.reason ?? ""), /were never gated/.test(heldEntry(r1)?.reason ?? "")], [false, true, true]);
    git(s.repo, "update-ref", "-d", `refs/heads/${s.a.branch}`);
    c.eq("(gone setup) the branch ref is gone", git(s.repo, "branch", "--list", s.a.branch), "");
    const r2 = (await s.mgr.orch.callSettled("merge_batch", { workerSessionIds: [s.a.id] })).data;
    dbg("gone", r2);
    c.eq("(gone) a hand-deleted branch does not release the hold: still reported held and not started", [heldEntry(r2)?.started, /worker_merge/.test(heldEntry(r2)?.reason ?? ""), /were never gated/.test(heldEntry(r2)?.reason ?? "")], [false, true, true]);
    c.eq("(gone) main did not move and the late revert is not on it", [git(s.repo, "rev-parse", "HEAD"), onMain(s.repo, "extra-a.txt")], [before, true]);
  }),

  S("merge-batch-retained-branch-late-commit-main-changed-is-refused-by-name-and-one-main-already-made-lands-nothing", "when main edited the file a retained branch's late commit deletes, the review shows no late range and names the commit that does not apply, and the confirm is refused by name with main and the branch unchanged; when main itself deleted that file the review lists the late commit as empty on main with no diff and the confirm lands nothing", ["merge_batch", "worker_merge", "worker_merge_confirm"], async (c) => {
    const cf = await retained(c);
    if (!cf) return;
    fs.writeFileSync(path.join(cf.repo, "extra-a.txt"), "edited on main\n");
    git(cf.repo, "add", "-A"); git(cf.repo, "commit", "-q", "-m", "chore(judge): main edits extra-a.txt");
    const rev = await review(cf);
    dbg("review conflict", rev);
    c.eq("(conflict) the review shows no late range and its warning names the commit that does not apply", [rev.lateRange, /the late commit [0-9a-f]{8} \("feat\(judge\): late-revert"\) does not apply cleanly onto current main/.test(rev.warning ?? "")], [undefined, true]);
    const before = git(cf.repo, "rev-parse", "HEAD");
    const tip = git(cf.repo, "rev-parse", cf.a.branch);
    const r = await confirm(cf.mgr, cf.a);
    dbg("confirm conflict", r);
    c.eq("(conflict) the confirm is refused by name and never resolved for the worker", [r.merged, /the late commit [0-9a-f]{8} \("feat\(judge\): late-revert"\) does not apply cleanly onto current main/.test(r.reason ?? "")], [false, true]);
    c.eq("(conflict) main and the branch tip are unchanged and main still holds the edit", [git(cf.repo, "rev-parse", "HEAD"), git(cf.repo, "rev-parse", cf.a.branch), fs.readFileSync(path.join(cf.repo, "extra-a.txt"), "utf8").trim()], [before, tip, "edited on main"]);

    const em = await retained(c);
    git(em.repo, "rm", "-q", "extra-a.txt"); git(em.repo, "commit", "-q", "-m", "chore(judge): main removes extra-a.txt");
    const rv = await review(em);
    dbg("review empty", rv);
    c.eq("(empty) the review lists the one late commit as empty on main, with no diff", [(rv.lateRange?.commits ?? []).map((x) => [x.subject, x.emptyOnMain]), rv.lateRange?.filesChanged], [[["feat(judge): late-revert", true]], 0]);
    const eBefore = git(em.repo, "rev-parse", "HEAD");
    const re = await confirm(em.mgr, em.a);
    dbg("confirm empty", re);
    c.eq("(empty) the confirm lands nothing: not merged, main unmoved and the branch kept", [re.merged, git(em.repo, "rev-parse", "HEAD"), git(em.repo, "branch", "--list", em.a.branch) !== ""], [false, eBefore, true]);
  }),

  S("merge-batch-retained-branch-late-revert-still-lands-after-the-worker-merged-main-into-it", "a retained branch whose worker then merged an older main commit, or the current main that brought the reverted file back, and committed one more file still lands its late revert and the new file, with the older commit's file and the branch's other work kept", ["merge_batch", "worker_merge", "worker_merge_confirm"], async (c) => {
    for (const [label, older] of [["older", true], ["current", false]]) {
      const s = await retained(c, older ? { preMain: "pre.txt" } : {});
      if (!s) return;
      git(s.a.worktreePath, "merge", "--no-ff", "-q", "-m", `feat(judge): worker merges ${label} main`, older ? s.m0 : git(s.repo, "rev-parse", "HEAD"));
      if (!older) c.eq("(current setup) the worker's own merge of current main brought extra-a.txt back on its branch", fs.existsSync(path.join(s.a.worktreePath, "extra-a.txt")), true);
      c.commitIn(s.a.worktreePath, "late-z.txt", "z\n", "feat(judge): late-z");
      const rev = await review(s);
      dbg(`review ${label}`, rev);
      const r = await confirm(s.mgr, s.a);
      dbg(`confirm ${label}`, r);
      c.eq(`(${label}) the confirm merges and main lost extra-a.txt, gained late-z.txt and kept feature-a.txt${older ? " and pre.txt" : ""}`, [r.merged, onMain(s.repo, "extra-a.txt"), onMain(s.repo, "late-z.txt"), onMain(s.repo, "feature-a.txt"), older ? onMain(s.repo, "pre.txt") : true], [true, false, true, true, true]);
      c.eq(`(${label}) the review's late-range subjects are the landing's: the revert and the new file's commit`, rev.lateRange?.commitSubjects, ["feat(judge): late-revert", "feat(judge): late-z"]);
    }
  }),

  S("merge-batch-retained-branch-with-a-late-merge-carrying-its-own-content-or-from-a-branch-main-lacks-is-refused-by-name-and-nothing-lands", "a retained branch whose worker merged main and added content inside that merge, or merged a side branch that is not on main, is reviewed with no late range and a warning naming the merge, and its confirm is refused with main unmoved and neither the merge's own file nor the file the side branch removed changing on main", ["merge_batch", "worker_merge", "worker_merge_confirm"], async (c) => {
    const cm = await retained(c);
    if (!cm) return;
    git(cm.a.worktreePath, "merge", "--no-ff", "--no-commit", git(cm.repo, "rev-parse", "HEAD"));
    fs.writeFileSync(path.join(cm.a.worktreePath, "h.txt"), "content carried by the merge itself\n");
    git(cm.a.worktreePath, "add", "h.txt");
    git(cm.a.worktreePath, "commit", "-q", "-m", "worker-merge-with-h");
    c.commitIn(cm.a.worktreePath, "late-z.txt", "z\n", "feat(judge): late-z");
    const rev = await review(cm);
    dbg("review content-merge", rev);
    c.eq("(content-merge) the review shows no late range and its warning names the merge and its resolution content", [rev.lateRange, /worker-merge-with-h/.test(rev.warning ?? ""), /resolution content of its own/.test(rev.warning ?? "")], [undefined, true, true]);
    const before = git(cm.repo, "rev-parse", "HEAD");
    const r = await confirm(cm.mgr, cm.a);
    dbg("confirm content-merge", r);
    c.eq("(content-merge) the confirm is refused naming the merge, main is unmoved and h.txt is not silently dropped onto it", [r.merged, /worker-merge-with-h/.test(r.reason ?? ""), git(cm.repo, "rev-parse", "HEAD"), onMain(cm.repo, "h.txt")], [false, true, before, false]);

    const sm = await retained(c);
    const wt = sm.a.worktreePath;
    const at = (date, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: wt, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    fs.writeFileSync(path.join(wt, "z.txt"), "z\n"); git(wt, "add", "z.txt"); at("2026-01-10T00:00:00Z", "commit", "-q", "-m", "L1-add-z");
    git(wt, "checkout", "-q", "-b", "side-x", sm.forkPoint);
    fs.writeFileSync(path.join(wt, "x1.txt"), "x1\n"); git(wt, "add", "x1.txt"); at("2026-01-08T00:00:00Z", "commit", "-q", "-m", "X1");
    git(wt, "checkout", "-q", sm.a.branch);
    git(wt, "rm", "-q", "z.txt"); at("2026-01-05T00:00:00Z", "commit", "-q", "-m", "L2-rm-z");
    at("2026-01-11T00:00:00Z", "merge", "--no-ff", "-q", "-m", "merge-x", "side-x");
    c.eq("(side-merge setup) the branch tip has no z.txt and carries the side branch's x1.txt", [fs.existsSync(path.join(wt, "z.txt")), fs.existsSync(path.join(wt, "x1.txt"))], [false, true]);
    const rs = await review(sm);
    dbg("review side-merge", rs);
    c.eq("(side-merge) the review shows no late range and its warning names the merge of a branch not on main", [rs.lateRange, /merge-x/.test(rs.warning ?? ""), /not reachable from main/.test(rs.warning ?? "")], [undefined, true, true]);
    const sBefore = git(sm.repo, "rev-parse", "HEAD");
    const rc = await confirm(sm.mgr, sm.a);
    dbg("confirm side-merge", rc);
    c.eq("(side-merge) the confirm is refused and nothing lands: main is unmoved and has no z.txt", [rc.merged, git(sm.repo, "rev-parse", "HEAD"), onMain(sm.repo, "z.txt")], [false, sBefore, false]);
  }),
];

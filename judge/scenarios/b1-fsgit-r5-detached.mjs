// fs-git B1 round 5: a gate PASS earned on a worktree that was detached before the gate started is never landed from the branch ref.
import fs from "node:fs";
import { S } from "../lib/runner.mjs";
import { confirm, confirmMcp, doneWorker, fixture, git, gitOk, scriptGate } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1800)); };
const onMain = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);

export default [
  S("merge-confirm-refuses-a-pass-gated-on-a-worktree-detached-before-the-gate", "a worker whose worktree was detached and committed to before the confirm gets its passing gate refused as gateTipMoved with headOffBranch, naming the worktree's own head apart from the branch tip, with nothing landed, the detached commit kept and the worktree retained, and once the worktree is back on its branch a re-call gates again and lands", ["worker_merge_confirm (detached before the gate)"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const sg = scriptGate(c);
    await sg.install(f.p);
    const w = await doneWorker(c, f.mgr, { "feature.txt": "work\n" });
    const branchTip = git(f.repo, "rev-parse", w.branch);
    git(w.worktreePath, "checkout", "-q", "--detach");
    c.commitIn(w.worktreePath, "t3.txt", "T3\n", "feat(judge): detached work");
    const t3 = git(w.worktreePath, "rev-parse", "HEAD");
    c.eq("(setup) the worktree is detached on a new commit while the branch ref is where the worker left it", [git(w.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"), git(f.repo, "rev-parse", w.branch), t3 === branchTip], ["HEAD", branchTip, false]);
    const r1 = await confirm(f.mgr, w);
    dbg("D", r1);
    c.eq("(D) the gate ran once and its PASS was refused: nothing merged", [sg.runs(), r1.merged], [1, false]);
    c.eq("(D) refused as gateTipMoved headOffBranch, with live and gated the branch tip and the worktree's own head named separately", [r1.gateTipMoved?.headOffBranch, r1.gateTipMoved?.worktreeHead, r1.gateTipMoved?.live, r1.gateTipMoved?.gated], [true, t3, branchTip, branchTip]);
    c.eq("(D) main did not receive the branch's never-gated work", onMain(f.repo, "feature.txt"), false);
    c.eq("(D) the detached commit still exists and the worktree is retained", [git(f.repo, "cat-file", "-t", t3), fs.existsSync(w.worktreePath)], ["commit", true]);
    git(w.worktreePath, "checkout", "-q", w.branch);
    const r2 = await confirm(f.mgr, w);
    dbg("D2", r2);
    c.eq("(D) control: once the worktree is back on its branch the re-call gates again and lands", [sg.runs(), r2.merged, onMain(f.repo, "feature.txt")], [2, true, true]);
  }),

  S("merge-confirm-replays-a-clean-failure-and-re-gates-a-failure-earned-on-a-branch-that-moved-and-stayed", "a failing gate that touched nothing is replayed from the cache on a same-tip re-call with no void or unverified flag and no second run, while a failing gate that committed to the branch and left it there is re-gated on the re-call, which announces that it superseded the earlier verdict as an identity mismatch", ["worker_merge_confirm (verdict cache)"], async (c) => {
    const x = await fixture(c, undefined, { gate: false });
    const sx = scriptGate(c);
    sx.plan([{ exit: 1 }]);
    await sx.install(x.p);
    const wx = await doneWorker(c, x.mgr, { "feature.txt": "work\n" });
    const r1 = await confirm(x.mgr, wx);
    const r2 = await confirmMcp(x.mgr, wx);
    dbg("X1", r2);
    c.eq("(X1) a clean failure is a rejection, and the same-tip re-call is that verdict served from the cache with no further run", [r1.merged, r2.opId === r1.opId, r2.servedFromCache, sx.runs()], [false, true, true, 1]);
    c.eq("(X1) a clean failure carries neither gateIdentityVoid nor gateTipUnverified", [r2.gateIdentityVoid, r2.gateTipUnverified], [undefined, undefined]);

    const y = await fixture(c, undefined, { gate: false });
    const sy = scriptGate(c);
    sy.plan([{ steps: [{ write: ["t2.txt", "T2\n"] }, { git: ["add", "t2.txt"] }, { git: ["commit", "-q", "-m", "feat(judge): t2"] }], exit: 1 }, { exit: 1 }]);
    await sy.install(y.p);
    const wy = await doneWorker(c, y.mgr, { "feature.txt": "work\n" });
    await confirm(y.mgr, wy);
    const y2 = await confirmMcp(y.mgr, wy);
    dbg("X2", y2);
    c.eq("(X2) the branch moved during the failing gate and stayed at the new commit: the re-call re-gates and announces an identity mismatch", [sy.runs(), y2.supersededBy, y2.servedFromCache], [2, "identity-mismatch", undefined]);
  }),
];

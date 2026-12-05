// fs-git B1 round 4: when a merge-confirm verdict is replayed and when it is re-made, driven through worker_merge_confirm with a scripted gate (lib/fsgit.mjs scriptGate).
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { confirm, confirmMcp, doneWorker, fixture, git, gitOk, scriptGate } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1800)); };
const onMain = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);

/** A project whose gate is scripted and one worker that has reported done with `files` (none: a branch with no commit of its own). */
async function gated(c, plan, files = { "feature.txt": "work\n" }) {
  const f = await fixture(c, undefined, { gate: false });
  const sg = scriptGate(c);
  sg.plan(typeof plan === "function" ? plan(f) : plan);
  await sg.install(f.p);
  const w = await doneWorker(c, f.mgr, files);
  return { ...f, sg, w };
}

export default [
  S("merge-confirm-never-caches-or-lands-a-verdict-the-worktrees-uncommitted-files-decided", "a gate that leaves an uncommitted file in the worker's worktree is refused as gateWorktreeDirty during-gate whether it flipped the verdict to fail or to pass, the refusal is never cached and the re-call re-gates, a worktree already dirty before the gate is refused up front at confirm time with no gate run, and a clean pass merges and a clean fail is replayed", ["worker_merge_confirm (dirty worktree)"], async (c) => {
    const a = await gated(c, [{ steps: [{ write: ["poison.flag", "uncommitted\n"] }], exitIf: "poison.flag" }, {}]);
    const ra = await confirm(a.mgr, a.w);
    dbg("A", ra);
    c.eq("(A) the contaminated FAIL is a rejection flagged gateWorktreeDirty during-gate with no gated identity", [ra.merged, ra.gateWorktreeDirty?.phase, ra.gatedIdentity], [false, "during-gate", undefined]);
    c.check("(A) the rejection text says the verdict is not cached", /NOT cached/.test(ra.detailText ?? ""), ra.detailText);
    fs.rmSync(path.join(a.w.worktreePath, "poison.flag"), { force: true });
    const ra2 = await confirm(a.mgr, a.w);
    c.eq("(A) after the worker discards the file the re-call re-gates (a second run), is not the first op's verdict, and merges", [a.sg.runs(), ra2.opId !== ra.opId, ra2.merged, onMain(a.repo, "feature.txt")], [2, true, true, true]);

    const b = await gated(c, [{ steps: [{ write: ["fix.flag", "uncommitted\n"] }], exitUnless: "fix.flag" }, { exitUnless: "fix.flag" }]);
    const rb = await confirm(b.mgr, b.w);
    dbg("B", rb);
    c.eq("(B) the contaminated PASS is refused as gateWorktreeDirty during-gate and nothing landed", [rb.merged, rb.gateWorktreeDirty?.phase, onMain(b.repo, "feature.txt")], [false, "during-gate", false]);
    c.check("(B) the reason names the worktree change", /worktree changed while the gate ran/.test(rb.reason ?? ""), rb.reason);
    fs.rmSync(path.join(b.w.worktreePath, "fix.flag"), { force: true });
    const rb2 = await confirm(b.mgr, b.w);
    c.eq("(B) the re-call re-gated for real, and on the clean tree the committed work genuinely fails", [b.sg.runs(), rb2.opId !== rb.opId, rb2.merged, rb2.gateWorktreeDirty, onMain(b.repo, "feature.txt")], [2, true, false, undefined, false]);

    const p = await gated(c, [{}]);
    const rp = await confirm(p.mgr, p.w);
    c.eq("(C1) a clean tree and a passing gate merge with no dirty flag", [rp.merged, rp.gateWorktreeDirty, onMain(p.repo, "feature.txt")], [true, undefined, true]);

    const q = await gated(c, [{ exit: 1 }]);
    const rq = await confirm(q.mgr, q.w);
    const rq2 = await confirm(q.mgr, q.w);
    c.eq("(C2) a clean tree and a failing gate: rejected with no dirty flag, and the same-tip re-call replays that verdict without a second run", [rq.merged, rq.gateWorktreeDirty, q.sg.runs(), rq2.opId === rq.opId], [false, undefined, 1, true]);

    const d = await gated(c, [{}]);
    fs.writeFileSync(path.join(d.w.worktreePath, "scratch.txt"), "uncommitted before the gate\n");
    const rd = await confirm(d.mgr, d.w);
    dbg("D", rd);
    c.eq("(D) already dirty before the gate: refused up front as gateWorktreeDirty before-gate, the gate never ran and nothing landed", [rd.merged, rd.gateWorktreeDirty?.phase, d.sg.runs(), onMain(d.repo, "feature.txt")], [false, "before-gate", 0, false]);
    c.check("(D) the detail names confirm time", /at confirm time/.test(rd.gateWorktreeDirty?.detail ?? ""), rd.gateWorktreeDirty?.detail);
    fs.rmSync(path.join(d.w.worktreePath, "scratch.txt"), { force: true });
    const rd2 = await confirm(d.mgr, d.w);
    c.eq("(D) after cleanup the re-call gates once and merges (the refusal was not cached)", [d.sg.runs(), rd2.opId !== rd.opId, rd2.merged], [1, true, true]);
  }),

  S("merge-confirm-replays-a-rejection-only-while-nothing-it-depends-on-moved", "a failed gate is replayed on a same-tip re-call, and re-run once main has advanced, whether or not the branch had been forwarded; a squash refused by a dirty canonical checkout, at admission or after a passing gate, is never replayed, the premature re-call spends no gate, and a branch with nothing to squash does replay its refusal", ["worker_merge_confirm (verdict cache)"], async (c) => {
    const ctl = await gated(c, [{ exit: 1 }]);
    const r1 = await confirm(ctl.mgr, ctl.w);
    const r2 = await confirm(ctl.mgr, ctl.w);
    c.eq("(control) a failed gate runs once and the unchanged re-call is its replay", [r1.merged, ctl.sg.runs(), r2.opId === r1.opId], [false, 1, true]);

    const nf = await gated(c, [{ exit: 1 }]);
    const n1 = await confirm(nf.mgr, nf.w);
    c.commitIn(nf.repo, "main-fix.txt", "main fixed\n", "chore(judge): main fixed");
    const n2 = await confirm(nf.mgr, nf.w);
    dbg("nofwd", [n1, n2]);
    c.eq("(never-forwarded) one run, main then advances, and the re-call re-gates for real instead of replaying", [n1.merged, nf.sg.runs(), n2.opId !== n1.opId], [false, 2, true]);

    const fw = await fixture(c, undefined, { gate: false });
    const sfw = scriptGate(c);
    sfw.plan([{ exit: 1 }]);
    await sfw.install(fw.p);
    c.commitIn(fw.repo, "adv1.txt", "1\n", "chore(judge): main ahead");
    const w3 = await doneWorker(c, fw.mgr, { "feature.txt": "work\n" });
    const f1 = await confirm(fw.mgr, w3);
    c.commitIn(fw.repo, "adv2.txt", "2\n", "chore(judge): main ahead again");
    const f2 = await confirm(fw.mgr, w3);
    c.eq("(forwarded) a branch main was already ahead of: one run, main advances again, the re-call re-gates", [f1.merged, sfw.runs(), f2.opId !== f1.opId], [false, 2, true]);

    const late = await gated(c, (f) => [{ steps: [{ write: [`${f.repo.replaceAll("\\", "/")}/feature.txt`, "live overlap appeared DURING the gate\n"] }] }, {}]);
    const l1 = await confirm(late.mgr, late.w);
    dbg("late", l1);
    c.eq("(squash after a pass) a canonical file dirtied during the gate refuses the squash after a passing gate", [l1.merged, late.sg.runs(), /would be overwritten by this merge/.test(l1.reason ?? ""), onMain(late.repo, "feature.txt")], [false, 1, true, false]);
    fs.rmSync(path.join(late.repo, "feature.txt"), { force: true });
    const l2 = await confirm(late.mgr, late.w);
    dbg("late2", l2);
    c.eq("(squash after a pass) once the checkout is clean the re-call is a new op, not a replay of the refusal, and lands", [l2.opId !== l1.opId, l2.merged, onMain(late.repo, "feature.txt")], [true, true, true]);

    const pre = await gated(c, [{}]);
    fs.writeFileSync(path.join(pre.repo, "feature.txt"), "dirty before admission\n");
    const p1 = await confirm(pre.mgr, pre.w);
    dbg("pre", p1);
    c.eq("(preflight) a canonical checkout already dirty on a path the branch touches refuses before any gate", [p1.merged, pre.sg.runs()], [false, 0]);
    const p2 = await confirm(pre.mgr, pre.w);
    c.eq("(preflight) the premature re-call is a fresh refusal, not a replay, and spends no gate", [p2.merged, p2.opId !== p1.opId, pre.sg.runs()], [false, true, 0]);
    fs.rmSync(path.join(pre.repo, "feature.txt"), { force: true });
    const p3 = await confirm(pre.mgr, pre.w);
    c.eq("(preflight) after cleaning, the re-call gates once and lands", [p3.merged, pre.sg.runs(), p3.opId !== p2.opId], [true, 1, true]);

    const emp = await gated(c, [{}], {});
    const e1 = await confirm(emp.mgr, emp.w);
    dbg("empty", e1);
    c.eq("(stage-empty) a branch with no diff against main is refused as STAGE_EMPTY_RETRY", [e1.merged, e1.emptyKind], [false, "STAGE_EMPTY_RETRY"]);
    const runsAfter = emp.sg.runs();
    const e2 = await confirmMcp(emp.mgr, emp.w);
    c.eq("(stage-empty) the re-call replays that refusal: same op, no new gate, served from the cache", [e2.opId === e1.opId, emp.sg.runs() - runsAfter, e2.servedFromCache], [true, 0, true]);
  }),

  S("merge-confirm-never-replays-a-failure-earned-while-the-branch-or-head-moved-or-a-refusal-for-a-canonical-index-lock", "a failing gate that committed to the branch, or detached HEAD and committed there, is not replayed once the worker puts the branch back, the re-call re-gates and lands the original commit alone, and a canonical checkout's git index lock refuses the confirm before any gate runs, again on a re-call while it stays, and is not replayed once it is gone", ["worker_merge_confirm (verdict cache)"], async (c) => {
    const COMMIT = (file) => [{ write: [file, "t\n"] }, { git: ["add", file] }, { git: ["commit", "-q", "-m", `feat(judge): ${file}`] }];
    const p1 = await gated(c, [{ steps: COMMIT("t2.txt"), exit: 1 }, {}]);
    const t1 = git(p1.repo, "rev-parse", p1.w.branch);
    const a1 = await confirm(p1.mgr, p1.w);
    c.eq("(P1) the gate failed on a branch that moved during it: a rejection, one run", [a1.merged, p1.sg.runs(), git(p1.repo, "rev-parse", p1.w.branch) === t1], [false, 1, false]);
    c.eq("(P1) the rejection is flagged gateIdentityVoid (the gatedIdentity-undefined half is not mutant-sensitive: no round mutant stamps one on a failing gate)", [a1.gateIdentityVoid, a1.gatedIdentity], [true, undefined]);
    git(p1.w.worktreePath, "reset", "-q", "--hard", t1);
    const a2 = await confirmMcp(p1.mgr, p1.w);
    dbg("P1", a2);
    c.eq("(P1) after the worker resets the branch to where it started the re-call re-gates and lands that commit alone", [p1.sg.runs(), a2.opId !== a1.opId, a2.merged, onMain(p1.repo, "feature.txt"), onMain(p1.repo, "t2.txt")], [2, true, true, true, false]);
    c.eq("(P1) the re-call announces that it superseded the earlier verdict as an identity mismatch and was not served from the cache", [a2.supersededBy, a2.servedFromCache], ["identity-mismatch", undefined]);

    const p2 = await gated(c, [{ steps: [{ git: ["checkout", "-q", "--detach"] }, ...COMMIT("t3.txt")], exit: 1 }, {}]);
    const b1 = await confirm(p2.mgr, p2.w);
    c.eq("(P2) the gate failed with HEAD left detached on a new commit: a rejection, one run", [b1.merged, p2.sg.runs()], [false, 1]);
    git(p2.w.worktreePath, "checkout", "-q", p2.w.branch);
    const b2 = await confirm(p2.mgr, p2.w);
    c.eq("(P2) after the worktree is put back on its branch the re-call re-gates and lands the branch's own commit alone", [p2.sg.runs(), b2.opId !== b1.opId, b2.merged, onMain(p2.repo, "feature.txt"), onMain(p2.repo, "t3.txt")], [2, true, true, true, false]);

    const lk = await gated(c, [{}]);
    const lock = path.join(lk.repo, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    const l1 = await confirm(lk.mgr, lk.w);
    dbg("lock", l1);
    c.eq("(lock) the confirm is refused with indexLockPresent before any gate lane, naming the reason code and the lock", [l1.merged, l1.indexLockPresent, lk.sg.runs(), /canonical_index_lock_present/.test(l1.reason ?? ""), /index\.lock/.test(l1.reason ?? "")], [false, true, 0, true, true]);
    const l2 = await confirm(lk.mgr, lk.w);
    c.eq("(lock) a re-call while the lock stays is refused again with no gate lane", [l2.merged, l2.indexLockPresent, lk.sg.runs()], [false, true, 0]);
    fs.rmSync(lock, { force: true });
    const l3 = await confirm(lk.mgr, lk.w);
    c.eq("(lock) once the lock is gone the re-call is a new attempt that gates for real and merges", [lk.sg.runs(), l3.opId !== l2.opId, l3.merged, onMain(lk.repo, "feature.txt")], [1, true, true, true]);
  }),
];

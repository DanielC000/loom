// fs-git B1 round 4: a merge-confirm gate PASS is only good for the tip the gate ran on. The gate command is scripted (lib/fsgit.mjs scriptGate) to move the
// worker's branch while it runs.
import fs from "node:fs";
import { S } from "../lib/runner.mjs";
import { confirm, confirmMcp, doneWorker, events, fixture, git, gitOk, scriptGate } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1800)); };
const onMain = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);
const sha = (repo, ref) => git(repo, "rev-parse", ref);

/** A project whose gate is scripted, and a worker that has reported done. */
async function gated(c, plan, files = { "feature.txt": "work\n" }) {
  const f = await fixture(c, undefined, { gate: false });
  const sg = scriptGate(c);
  sg.plan(plan);
  await sg.install(f.p);
  const w = await doneWorker(c, f.mgr, files);
  return { ...f, sg, w };
}
const LATE = [{ steps: [{ write: ["late.txt", "landed mid-gate\n"] }, { git: ["add", "late.txt"] }, { git: ["commit", "-q", "-m", "feat(judge): late commit"] }], say: "tip-moved-marker" }, {}];

export default [
  S("merge-confirm-refuses-a-pass-when-a-commit-landed-on-the-branch-during-the-gate", "a gate that passes while the worker's branch gains a commit is refused as gateTipMoved naming both tips and carrying the gate output, nothing lands, a sibling's confirm is admitted straight after, and a re-call re-gates the new tip and merges it, while a gate with no mid-gate commit merges", ["worker_merge_confirm (gate tip pin)"], async (c) => {
    const f = await gated(c, LATE);
    const r1 = await confirm(f.mgr, f.w);
    dbg("A", r1);
    c.eq("(A) the gate ran once and the PASS is refused, nothing landed", [f.sg.runs(), r1.merged, onMain(f.repo, "late.txt"), onMain(f.repo, "feature.txt")], [1, false, false, false]);
    c.check("(A) the refusal names the gated and the live tip, before the squash, and they differ", r1.gateTipMoved?.phase === "pre-squash" && typeof r1.gateTipMoved.gated === "string" && typeof r1.gateTipMoved.live === "string" && r1.gateTipMoved.gated !== r1.gateTipMoved.live, JSON.stringify(r1.gateTipMoved));
    c.eq("(A) the live tip is the branch's real tip", r1.gateTipMoved?.live, sha(f.repo, f.w.branch));
    c.eq("(A) it is not a generic gate failure", r1.gateDetail, undefined);
    c.check("(A) it carries the gate's own output", typeof r1.outputTail === "string" && r1.outputTail.includes("tip-moved-marker"), r1.outputTail);
    c.eq("(A) the manager's event log has the rejection with the gate_tip_moved reason", (await events(c, f.mgr, "merge_rejected")).some((e) => e.detail?.reason === "gate_tip_moved"), true);

    const sib = await doneWorker(c, f.mgr, { "sib.txt": "s\n" }, "feat(judge): sibling");
    f.sg.plan([{}]);
    const rs = await confirm(f.mgr, sib);
    c.eq("(A) the repo guard was released: a same-repo sibling confirm right after the refusal merges", [rs.merged, onMain(f.repo, "sib.txt")], [true, true]);
    const runsBefore = f.sg.runs();
    const r2 = await confirmMcp(f.mgr, f.w);
    c.eq("(A) the re-call re-gates the new tip (never served from a cache) and merges it, late commit included", [f.sg.runs() - runsBefore, r2.servedFromCache, r2.merged, onMain(f.repo, "late.txt"), onMain(f.repo, "feature.txt")], [1, undefined, true, true, true]);

    const ctl = await gated(c, [{}]);
    const rc = await confirm(ctl.mgr, ctl.w);
    c.eq("(B) control: no mid-gate commit merges normally", [rc.merged, rc.gateTipMoved, onMain(ctl.repo, "feature.txt")], [true, undefined, true]);
  }),

  S("merge-confirm-refuses-a-pass-when-the-branch-or-head-left-the-gated-commit-and-came-back", "a gate that commits and resets back (branch-ref round trip) or detaches, commits and checks the branch out again (HEAD-only round trip) is refused as gateTipMoved movedAndBack with gated equal to live, while a no-op reset passes, a HEAD move that never returns is refused as head-off-branch and not as a round trip, and a failing gate that did the round trip is not stamped or cached", ["worker_merge_confirm (round trip)"], async (c) => {
    const BACK = [{ steps: [{ save: ["t1", "rev-parse", "HEAD"] }, { write: ["t2.txt", "t2\n"] }, { git: ["add", "t2.txt"] }, { git: ["commit", "-q", "-m", "feat(judge): t2"] }, { git: ["reset", "--hard", "$t1"] }, { save: ["after", "rev-parse", "HEAD"] }], say: "aba-marker" }, {}];
    const COMMIT_T2 = [{ write: ["t2.txt", "t2\n"] }, { git: ["add", "t2.txt"] }, { git: ["commit", "-q", "-m", "feat(judge): t2"] }];
    const h = await gated(c, BACK);
    const t1 = sha(h.repo, h.w.branch);
    const rh = await confirm(h.mgr, h.w);
    dbg("H", rh);
    c.eq("(H) inside the gate the tip really did come back to the gated commit (the round-trip shape, not a plain move)", h.sg.saved("after"), t1);
    c.eq("(H) the PASS is refused and nothing landed", [rh.merged, onMain(h.repo, "feature.txt"), onMain(h.repo, "t2.txt")], [false, false, false]);
    c.eq("(H) the refusal is flagged movedAndBack with gated equal to live equal to the gated commit", [rh.gateTipMoved?.movedAndBack, rh.gateTipMoved?.gated, rh.gateTipMoved?.live], [true, t1, t1]);
    c.check("(H) it carries the gate's own output and no gateDetail", typeof rh.outputTail === "string" && rh.outputTail.includes("aba-marker") && rh.gateDetail === undefined, rh.outputTail);
    c.eq("(H) the rejection event names movedAndBack", (await events(c, h.mgr, "merge_rejected")).some((e) => e.detail?.reason === "gate_tip_moved" && e.detail?.movedAndBack === true), true);
    const before = h.sg.runs();
    const rh2 = await confirmMcp(h.mgr, h.w);
    c.eq("(H) never cached: the re-call re-gates for real and merges the gated commit alone", [h.sg.runs() - before, rh2.servedFromCache, rh2.merged, onMain(h.repo, "feature.txt"), onMain(h.repo, "t2.txt")], [1, undefined, true, true, false]);

    const noop = await gated(c, [{ steps: [{ git: ["reset", "--hard", "HEAD"] }] }]);
    const rn = await confirm(noop.mgr, noop.w);
    c.eq("(I) control: a no-op reset inside the gate does not refuse the pass", [rn.merged, rn.gateTipMoved, onMain(noop.repo, "feature.txt")], [true, undefined, true]);

    const detach = [{ save: ["br", "symbolic-ref", "--short", "HEAD"] }, { git: ["checkout", "-q", "--detach"] }, ...COMMIT_T2];
    const j = await gated(c, [{ steps: [...detach, { git: ["checkout", "-q", "$br"] }] }, {}]);
    const rj = await confirm(j.mgr, j.w);
    dbg("J", rj);
    c.eq("(J) the HEAD-only round trip is refused as movedAndBack and nothing landed", [rj.merged, rj.gateTipMoved?.movedAndBack, onMain(j.repo, "feature.txt"), onMain(j.repo, "t2.txt")], [false, true, false, false]);

    const l = await gated(c, [{ steps: [...detach, { save: ["head", "rev-parse", "HEAD"] }] }, {}]);
    const rl = await confirm(l.mgr, l.w);
    dbg("L", rl);
    const t2 = l.sg.saved("head");
    c.eq("(L) a HEAD move that never returns is refused and nothing landed", [rl.merged, !!rl.gateTipMoved, onMain(l.repo, "feature.txt")], [false, true, false]);
    c.eq("(L) it is not labelled movedAndBack, it is head-off-branch and names the worktree HEAD it was left on", [rl.gateTipMoved?.movedAndBack, rl.gateTipMoved?.headOffBranch, rl.gateTipMoved?.worktreeHead, rl.gateTipMoved?.live === rl.gateTipMoved?.gated], [undefined, true, t2, true]);

    const m = await gated(c, [{ steps: BACK[0].steps, exit: 1, say: "aba-fail" }, { exit: 1 }]);
    const rm = await confirm(m.mgr, m.w);
    dbg("M", rm);
    c.eq("(M) a FAIL that did the round trip is a rejection, nothing landed, and carries no gated identity", [rm.merged, onMain(m.repo, "feature.txt"), rm.gatedIdentity], [false, false, undefined]);
    const rm2 = await confirmMcp(m.mgr, m.w);
    c.eq("(M) never cached: the re-call runs the gate again", [m.sg.runs(), rm2.servedFromCache, rm2.merged], [2, undefined, false]);
    const rm3 = await confirmMcp(m.mgr, m.w);
    c.eq("(M) control: an ordinary FAIL at an unchanged tip is replayed from the cache (servedFromCache), no third gate run", [m.sg.runs(), rm3.merged, rm3.servedFromCache], [2, false, true]);
  }),

  S("merge-confirm-does-not-reuse-a-self-check-whose-head-was-off-the-branch", "a worker's passing run_gate self-check is reused by the merge when its head was the branch tip, and is neither reported current nor reused when it ran detached, when the branch moved after it ran, or when the branch cannot be read, the merge re-gating each time", ["run_gate (headCurrent)", "worker_merge_confirm (self-check reuse)"], async (c) => {
    const k = await gated(c, [{}]);
    const sck = (await (await k.w.mcp()).call("run_gate", {})).data;
    c.eq("(control) an attached self-check on the branch tip is green and current", [sck.passed, sck.headCurrent], [true, true]);
    const rk = await confirm(k.mgr, k.w);
    dbg("reuse", rk);
    c.eq("(control) the merge reuses it: merged, no second gate run, reusedOpId names the self-check, gateRan false", [rk.merged, k.sg.runs(), rk.reusedOpId === sck.opId, rk.gateRan], [true, 1, true, false]);

    const d = await gated(c, [{}]);
    git(d.w.worktreePath, "checkout", "-q", "--detach");
    c.commitIn(d.w.worktreePath, "t3.txt", "T3", "feat(judge): t3");
    const t3 = git(d.w.worktreePath, "rev-parse", "HEAD");
    const sd = (await (await d.w.mcp()).call("run_gate", {})).data;
    dbg("DR-self", sd);
    c.eq("(DR) the detached self-check passed but is headCurrent false with a warning that the head differed at read time", [sd.passed, sd.headCurrent, /differed at read time/.test(sd.headWarning ?? "")], [true, false, true]);
    const rd = await confirm(d.mgr, d.w);
    dbg("DR", rd);
    c.eq("(DR) the merge did not reuse it, re-gated (two runs) and refused that PASS as head-off-branch naming the detached commit", [rd.reusedOpId, d.sg.runs(), rd.merged, rd.gateTipMoved?.headOffBranch, rd.gateTipMoved?.worktreeHead], [undefined, 2, false, true, t3]);
    c.eq("(DR) nothing landed and the worktree is retained", [onMain(d.repo, "feature.txt"), fs.existsSync(d.w.worktreePath)], [false, true]);

    const b = await gated(c, [{}]);
    const t1 = sha(b.repo, b.w.branch);
    const sb = (await (await b.w.mcp()).call("run_gate", {})).data;
    c.eq("(BELT) setup: the attached self-check is current", sb.headCurrent, true);
    git(b.w.worktreePath, "checkout", "-q", "--detach");
    const t2 = git(b.repo, "commit-tree", `${t1}^{tree}`, "-p", t1, "-m", "never-gated");
    git(b.repo, "branch", "-f", b.w.branch, t2);
    c.eq("(BELT) setup: the worktree head is still the gated commit while the branch moved on", [git(b.w.worktreePath, "rev-parse", "HEAD"), sha(b.repo, b.w.branch)], [t1, t2]);
    const rb = await confirm(b.mgr, b.w);
    const bg = (await events(c, b.mgr, "build_gate"))[0];
    dbg("BELT", [rb, bg]);
    c.eq("(BELT) the merge did not reuse the self-check, re-gated, and landed nothing", [rb.reusedOpId, b.sg.runs(), rb.merged, onMain(b.repo, "feature.txt")], [undefined, 2, false, false]);
    c.check("(BELT) the gate event's reuse refusal reasons name head-off-branch", Array.isArray(bg?.detail?.reuseRefusalReasons) && bg.detail.reuseRefusalReasons.includes("head-off-branch"), JSON.stringify(bg?.detail));

    const u = await gated(c, [{}]);
    const su = (await (await u.w.mcp()).call("run_gate", {})).data;
    c.eq("(BELT-U) setup: the attached self-check is current", su.headCurrent, true);
    git(u.w.worktreePath, "checkout", "-q", "--detach");
    git(u.repo, "branch", "-m", u.w.branch, `${u.w.branch}-gone`);
    await u.mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: u.w.id }).catch(() => undefined);
    const ug = (await events(c, u.mgr, "build_gate"))[0];
    dbg("BELT-U", ug);
    c.check("(BELT-U) the reuse refusal reasons name head-off-branch-unknown and not head-off-branch", Array.isArray(ug?.detail?.reuseRefusalReasons) && ug.detail.reuseRefusalReasons.includes("head-off-branch-unknown") && !ug.detail.reuseRefusalReasons.includes("head-off-branch"), JSON.stringify(ug?.detail));
  }),
];

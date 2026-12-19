// fs-git B1 round 5: a branch whose content main already carries is finished without a gate (a solo confirm of a branch landed by hand), and what keeps it from that shortcut.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, fixture, forWorker, git, landByHand, setCfg } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1800)); };
const mergeDone = async (c, f, w) => (await forWorker(c, f.mgr, "merge_done", w));
const column = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json;

export default [
  S("merge-confirm-finishes-a-branch-main-already-carries-without-a-gate-or-a-counter-tick", "a confirm of a branch whose work was landed by hand finishes ALREADY_MERGED without running the gate, files one merge_done naming the introducing commit as landedSha and no build_gate event, and leaves main and the interval counter untouched", ["worker_merge_confirm (already landed)", "GET /api/projects/:id/merge-gate/status", "GET /api/orchestration/events"], async (c) => {
    const a = await fixture(c);
    await setCfg(c, a.p, { mergeGate: "off", mergeGateInterval: 3 });
    const wa = await doneWorker(c, a.mgr, { "src/ala.ts": "export const ala = 1;\n" });
    const introA = landByHand(a.repo, wa.branch, "feat(judge): ala");
    const statusUrl = `/api/projects/${a.p.id}/merge-gate/status`;
    const before = (await c.api.get(statusUrl)).json;
    const ra = await confirm(a.mgr, wa);
    dbg("A", ra);
    c.eq("(A) the confirm finishes ALREADY_MERGED, names the skip, and no gate ran", [ra.merged, ra.emptyKind, ra.gateSkipped, a.gate.ran()], [true, "ALREADY_MERGED", "already-landed", false]);
    const doneA = await mergeDone(c, a, wa);
    c.eq("(A) exactly one merge_done is filed, carrying the skip and the introducing commit as landedSha", [doneA.length, doneA[0]?.detail?.gateSkipped, doneA[0]?.detail?.landedSha], [1, "already-landed", introA]);
    c.eq("(A) no build_gate event is filed for it", (await forWorker(c, a.mgr, "build_gate", wa)).length, 0);
    c.eq("(A) main gained no commit and the card is done", [git(a.repo, "rev-parse", "HEAD"), (await column(c, wa)).columnKey], [introA, "done"]);
    c.eq("(D) the interval counter is exactly what it was before the skip", (await c.api.get(statusUrl)).json, before);
    const wc = await doneWorker(c, a.mgr, { "src/alc.ts": "export const alc = 3;\n" });
    const rc = await confirm(a.mgr, wc);
    c.eq("(D) control: an ordinary landing in the same project does tick that counter", [rc.merged, rc.gateSkipped, (await c.api.get(statusUrl)).json.ungatedSinceLastPass], [true, undefined, before.ungatedSinceLastPass + 1]);

    const k = await fixture(c);
    const wk = await doneWorker(c, k.mgr, { "src/alk.ts": "export const alk = 4;\n" });
    landByHand(k.repo, wk.branch, "feat(judge): alk");
    const rk = await confirm(k.mgr, wk);
    dbg("K", rk);
    c.eq("(A) under a gate that runs on every landing the same finish runs the gate zero times", [rk.merged, rk.gateSkipped, k.gate.ran(), (await forWorker(c, k.mgr, "build_gate", wk)).length], [true, "already-landed", false, 0]);
    const rk2 = await confirm(k.mgr, wk);
    dbg("K2", rk2);
    c.eq("(A) a later re-call of the finished worker still runs the gate zero times and is not refused", [k.gate.ran(), rk2.merged === true], [false, true]);
    const wl = await doneWorker(c, k.mgr, { "src/all.ts": "export const all = 5;\n" });
    c.eq("(A) control: an ordinary landing under that same gate does run it", [(await confirm(k.mgr, wl)).merged, k.gate.ran()], [true, true]);
  }),

  S("merge-confirm-still-finishes-without-a-gate-when-main-changed-a-landed-path-or-a-late-commit-reverted-the-branch", "a branch landed by hand is still finished as already landed with no gate when main later changed a path the branch landed, and when a late commit reverted the branch's own file to its fork-point content", ["worker_merge_confirm (already landed)"], async (c) => {
    const e = await fixture(c);
    const we = await doneWorker(c, e.mgr, { "src/rva.ts": "export const rva = 1;\n" });
    landByHand(e.repo, we.branch, "feat(judge): rva");
    git(we.worktreePath, "rm", "-q", "src/rva.ts");
    git(we.worktreePath, "commit", "-q", "-m", "feat(judge): late revert to the fork point");
    const re = await confirm(e.mgr, we);
    dbg("E", re);
    c.eq("(E) a late commit that reverts the branch's own file to the fork point leaves nothing owed: finished as already landed, no gate", [re.merged, re.gateSkipped, e.gate.ran()], [true, "already-landed", false]);

    const f = await fixture(c);
    const wf = await doneWorker(c, f.mgr, { "src/mma.ts": "export const mma = 1;\n" });
    landByHand(f.repo, wf.branch, "feat(judge): mma");
    fs.writeFileSync(path.join(f.repo, "src", "mma.ts"), "export const mma = 'main moved on';\n");
    git(f.repo, "add", "-A"); git(f.repo, "commit", "-q", "-m", "chore(judge): main modifies a landed path");
    const rf = await confirm(f.mgr, wf);
    dbg("F", rf);
    c.eq("(F) main changed a path the branch landed: the confirm still finishes as already landed with no gate", [rf.merged, rf.gateSkipped, f.gate.ran()], [true, "already-landed", false]);

    const r = await fixture(c);
    const wr = await doneWorker(c, r.mgr, { "feature.txt": "work\n" });
    landByHand(r.repo, wr.branch, "feat(judge): feature");
    git(r.repo, "revert", "--no-edit", "HEAD");
    const revertHead = git(r.repo, "rev-parse", "HEAD");
    const rr = await confirm(r.mgr, wr);
    dbg("R", rr);
    c.eq("(R) main reverted the landing: the confirm finishes as already landed with no gate and does not bring the reverted file back", [rr.merged, rr.gateSkipped, r.gate.ran(), fs.existsSync(path.join(r.repo, "feature.txt")), git(r.repo, "rev-parse", "HEAD")], [true, "already-landed", false, false, revertHead]);
  }),

  S("merge-confirm-on-a-project-without-a-gate-refuses-a-branch-whose-landing-main-reverted-and-brings-nothing-back", "on a project with no gate command, a confirm of a branch landed by hand whose landing main then reverted is refused as landedContentDiverged: merged is false, the reverted file stays absent, main stays on the revert commit and the canonical index is clean", ["worker_merge_confirm (already landed, no gate)"], async (c) => {
    const n = await fixture(c, undefined, { gate: false });
    const wn = await doneWorker(c, n.mgr, { "feature.txt": "work\n" });
    landByHand(n.repo, wn.branch, "feat(judge): feature");
    git(n.repo, "revert", "--no-edit", "HEAD");
    const revertHead = git(n.repo, "rev-parse", "HEAD");
    c.check("setup: the landing is reverted and the file is gone", !fs.existsSync(path.join(n.repo, "feature.txt")));
    git(n.repo, "config", "user.email", "judge@loom.test"); git(n.repo, "config", "user.name", "judge");
    const rn = await confirm(n.mgr, wn);
    dbg("N", rn);
    c.eq("(N) the confirm is refused as landedContentDiverged, not merged", [rn.merged, rn.landedContentDiverged], [false, true]);
    c.eq("(N) the reverted file stays absent and main is still on the revert commit", [fs.existsSync(path.join(n.repo, "feature.txt")), git(n.repo, "rev-parse", "HEAD")], [false, revertHead]);
    c.eq("(N) the canonical index and tree are clean after the refusal", git(n.repo, "status", "--porcelain"), "");
  }),

  S("merge-confirm-names-the-commit-that-introduced-the-content-when-a-later-main-commit-re-uses-the-branch-trailer", "when a later main commit re-uses the branch trailer over an unrelated path, the already-landed finish still skips the gate and reports the commit that introduced the content as landedSha and in its warning, while the card's recorded merge commit stays the newest trailer commit", ["worker_merge_confirm (already landed)", "GET /api/orchestration/events"], async (c) => {
    const g = await fixture(c);
    const wg = await doneWorker(c, g.mgr, { "src/ata.ts": "export const ata = 1;\n" });
    const introG = landByHand(g.repo, wg.branch, "feat(judge): ata");
    fs.writeFileSync(path.join(g.repo, "src", "unrelated-at.ts"), "export const unrelated = 1;\n");
    git(g.repo, "add", "-A"); git(g.repo, "commit", "-q", "-m", "feat(judge): a later task re-using the branch name", "-m", `Loom-Worker-Branch: ${wg.branch}`);
    const newestG = git(g.repo, "rev-parse", "HEAD");
    c.check("(G) setup: two commits carry the branch trailer and the newest is not the introducer", newestG !== introG && git(g.repo, "log", "--format=%H", "-F", `--grep=Loom-Worker-Branch: ${wg.branch}`).split("\n").length === 2);
    const rg = await confirm(g.mgr, wg);
    dbg("G", rg);
    const doneG = await mergeDone(c, g, wg);
    c.eq("(G) it finishes as already landed with no gate, and merge_done.landedSha is the commit that introduced the content", [rg.merged, rg.gateSkipped, g.gate.ran(), doneG[0]?.detail?.landedSha], [true, "already-landed", false, introG]);
    c.eq("(G) the warning names the introducing commit and not the newer trailer commit", [typeof rg.warning === "string" && rg.warning.includes(introG.slice(0, 8)), typeof rg.warning === "string" && rg.warning.includes(newestG.slice(0, 8))], [true, false]);
    c.eq("(G) the card's recorded merge commit is the newest trailer commit (attribution only)", (await column(c, wg)).mergedSha, newestG.slice(0, 7));
  }),

  S("merge-confirm-never-finishes-a-branch-as-already-landed-when-it-carries-work-main-lacks", "a branch landed by hand that then gains a commit on a new path still runs the gate and is not a gate-skipped finish, and one that gains a new edit of a landed path is not finished as already landed, with its branch and worktree untouched", ["worker_merge_confirm (already landed)"], async (c) => {
    const b1 = await fixture(c);
    const w1 = await doneWorker(c, b1.mgr, { "src/dla.ts": "export const dla = 1;\n" });
    landByHand(b1.repo, w1.branch, "feat(judge): dla");
    c.commitIn(w1.worktreePath, "src/dla-late.ts", "export const dlaLate = 999;\n", "feat(judge): late change on a new path");
    const r1 = await confirm(b1.mgr, w1);
    dbg("B1", r1);
    const done1 = await mergeDone(c, b1, w1);
    c.eq("(B1) a late commit on a new path still gates, lands, and files one merge_done that is not a gate-skipped finish", [b1.gate.ran(), r1.merged, r1.gateSkipped, done1.length, done1.every((e) => e.detail?.gateSkipped === undefined)], [true, true, undefined, 1, true]);

    const b2 = await fixture(c);
    const w2 = await doneWorker(c, b2.mgr, { "src/dca.ts": "export const dca = 1;\n" });
    landByHand(b2.repo, w2.branch, "feat(judge): dca");
    c.commitIn(w2.worktreePath, "src/dca.ts", "export const dca = 12345;\n", "feat(judge): late edit of a landed path");
    const r2 = await confirm(b2.mgr, w2);
    dbg("B2", r2);
    c.eq("(B2) a late edit of an already-landed path is not finished as already landed: nothing finishes", [r2.gateSkipped, r2.merged, (await mergeDone(c, b2, w2)).length], [undefined, false, 0]);
    c.eq("(B2) the branch and its worktree are untouched", [git(b2.repo, "branch", "--list", w2.branch) !== "", fs.existsSync(w2.worktreePath)], [true, true]);
  }),

  S("merge-confirm-never-finishes-an-already-landed-branch-whose-worktree-holds-an-uncommitted-file", "a branch landed by hand whose worktree holds an uncommitted file is refused rather than finished as already landed, files no merge_done and leaves the file in place", ["worker_merge_confirm (already landed)"], async (c) => {
    const d = await fixture(c);
    const w3 = await doneWorker(c, d.mgr, { "src/dta.ts": "export const dta = 1;\n" });
    landByHand(d.repo, w3.branch, "feat(judge): dta");
    fs.writeFileSync(path.join(w3.worktreePath, "src", "uncommitted.ts"), "export const x = 1;\n");
    const r3 = await confirm(d.mgr, w3);
    dbg("C", r3);
    c.eq("(C) a dirty worktree is not finished as already landed: refused, nothing filed", [r3.gateSkipped, r3.merged, (await mergeDone(c, d, w3)).length], [undefined, false, 0]);
    c.eq("(C) the uncommitted file is still on disk", fs.readFileSync(path.join(w3.worktreePath, "src", "uncommitted.ts"), "utf8"), "export const x = 1;\n");
  }),
];

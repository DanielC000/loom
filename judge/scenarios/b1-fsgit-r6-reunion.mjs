// fs-git B1 round 6: a branch a merge_batch retained is re-confirmed after main moved, and its refusals when the hold's record or branch cannot be used.
// Built on b1-fsgit-r5-latelanding.mjs's `retained` (a real merge_batch whose scripted gate reverts a file on candidate A's own branch). Windows-only on a host whose git lacks merge-tree --write-tree (git < 2.38).
// The rows that edit the hold's retain event (L145/L148-style unreadable tip, no recorded tip) do so through the legacy-db row-edit method: planted state, not a product route.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { confirm, git, setCfg } from "../lib/fsgit.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { retained } from "./b1-fsgit-r5-latelanding.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 2500)); };
const FILES = { "shared.txt": "orig\n", "unrelated.txt": "orig-unrelated\n", "other.txt": "x\n" };
const UNION_SUBJECT = "Merge main into branch (owed commits over";
const review = async (s) => (await s.mgr.orch.call("worker_merge", { workerSessionId: s.a.id })).data;
const onMain = (repo, f) => { try { return git(repo, "show", `HEAD:${f}`); } catch { return null; } };
const mainCommit = (repo, file, text, subject) => { fs.writeFileSync(path.join(repo, file), text); git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", subject); };
const subjects = (repo, branch) => git(repo, "log", branch, "--format=%s").split("\n");
const unionsOn = (repo, branch) => subjects(repo, branch).filter((l) => l.startsWith(UNION_SUBJECT)).length;
const refused = (c, label, r, repo, before, s, wording) => c.eq(label, [r.merged, /HELD/.test(r.reason ?? ""), wording.test(r.reason ?? ""), git(repo, "rev-parse", "HEAD"), git(repo, "rev-parse", s.a.branch) === s.liveTip], [false, true, true, before, true]);

export default [
  S("merge-batch-retained-branch-reconfirmed-after-main-reverted-keeps-main-s-revert", "a retained branch whose first confirm is rejected by a red gate keeps the union of main it made, and after main reverts its own change the review lists only the branch's late commit and the re-confirm lands it without bringing main's reverted change back", ["merge_batch", "worker_merge", "worker_merge_confirm"], async (c) => {
    const s = await retained(c, { files: FILES });
    if (!s) return;
    await review(s);
    mainCommit(s.repo, "other.txt", "y\n", "chore(judge): main changes other.txt to y");
    s.sg.reset();
    s.sg.plan([{ exit: 1 }]);
    const red = await confirm(s.mgr, s.a);
    dbg("red", red);
    c.eq("(red setup) the first confirm ran the gate once and was rejected: nothing landed, main did not move off its change", [red.merged, s.sg.runs(), onMain(s.repo, "other.txt"), onMain(s.repo, "extra-a.txt") !== null], [false, 1, "y", true]);
    c.eq("(red setup) the union of main stays on the branch as exactly one commit", unionsOn(s.repo, s.a.branch), 1);
    mainCommit(s.repo, "other.txt", "x\n", "chore(judge): main reverts other.txt to x");
    c.eq("(red setup) main now carries the reverted other.txt", onMain(s.repo, "other.txt"), "x");
    const rev = await review(s);
    dbg("review", rev);
    const lr = rev.lateRange;
    c.eq("(review) the late range lists only what will land: the one file the branch's late commit deleted", [lr?.filesChanged, (lr?.files ?? []).map((f) => f.file), lr?.deletions, lr?.insertions], [1, ["extra-a.txt"], 1, 0]);
    c.eq("(review) its commit subjects are only the branch's own late commit, none of main's", lr?.commitSubjects, ["feat(judge): late-revert"]);
    s.sg.reset();
    s.sg.plan([{}]);
    const land = await confirm(s.mgr, s.a);
    dbg("land", land);
    c.eq("(land) the re-confirm merges with one green gate run", [land.merged, s.sg.runs()], [true, 1]);
    c.eq("(land) main keeps its own revert of other.txt, lost the late-reverted extra-a.txt and still has feature-a.txt", [onMain(s.repo, "other.txt"), onMain(s.repo, "extra-a.txt"), onMain(s.repo, "feature-a.txt")], ["x", null, "a"]);
  }),

  S("merge-batch-retained-branch-reconfirmed-after-main-moved-during-the-gate-keeps-main-s-revert", "a retained branch whose first confirm is refused because main moved during its passing gate lands on the next confirm without bringing main's reverted change back", ["merge_batch", "worker_merge_confirm"], async (c) => {
    const s = await retained(c, { files: FILES });
    if (!s) return;
    await review(s);
    mainCommit(s.repo, "other.txt", "y\n", "chore(judge): main changes other.txt to y");
    s.sg.reset();
    s.sg.plan([{ steps: [{ write: [path.join(s.repo, "other.txt"), "x\n"] }, { git: ["-C", s.repo, "add", "-A"] }, { git: ["-C", s.repo, "commit", "-q", "-m", "chore(judge): main reverts other.txt during the gate"] }] }, {}]);
    const first = await confirm(s.mgr, s.a);
    dbg("first", first);
    c.eq("(moved setup) the gate ran once and moved main under the confirm, which did not land", [s.sg.runs(), first.merged, onMain(s.repo, "other.txt"), onMain(s.repo, "extra-a.txt") !== null], [1, false, "x", true]);
    let last = first;
    let attempts = 0;
    for (; attempts < 3 && last.merged !== true; attempts++) last = await confirm(s.mgr, s.a);
    dbg("last", last);
    c.eq("(moved) a later confirm lands", last.merged, true);
    c.eq("(moved) main keeps its own revert of other.txt, lost the late-reverted extra-a.txt and still has feature-a.txt", [onMain(s.repo, "other.txt"), onMain(s.repo, "extra-a.txt"), onMain(s.repo, "feature-a.txt")], ["x", null, "a"]);
  }),

  S("merge-batch-retained-branch-with-an-unusable-hold-record-is-refused-naming-what-is-missing", "a retained branch whose retain event records an assembled tip that is not a commit, or records no tip at all, is refused as held, naming the cause and leaving main and the branch alone", ["merge_batch", "worker_merge", "worker_merge_confirm"], async (c) => {
    const unreadable = await retained(c, { files: FILES });
    if (!unreadable) return;
    editLive(c, (db) => db.prepare("UPDATE orchestration_events SET detail_json = json_set(detail_json, '$.assembledTip', ?) WHERE kind = 'batch_merge_branch_retained' AND worker_session_id = ?").run("0".repeat(40), unreadable.a.id));
    const rev = await review(unreadable);
    dbg("review unreadable", rev);
    c.eq("(unreadable) the review presents no late range and warns that the recorded tip could not be read as a commit", [rev.lateRange, /could not be read as a commit/.test(rev.warning ?? "")], [undefined, true]);
    const b0 = git(unreadable.repo, "rev-parse", "HEAD");
    refused(c, "(unreadable) the confirm is refused as HELD naming the unreadable assembledTip, with main untouched and the branch at its tip", await confirm(unreadable.mgr, unreadable.a), unreadable.repo, b0, unreadable, /assembledTip 00000000 could not be read as a commit/);

    const noTip = await retained(c, { files: FILES });
    editLive(c, (db) => db.prepare("UPDATE orchestration_events SET detail_json = json_remove(detail_json, '$.assembledTip', '$.landedSha') WHERE kind = 'batch_merge_branch_retained' AND worker_session_id = ?").run(noTip.a.id));
    const revNoTip = await review(noTip);
    dbg("review no-tip", revNoTip);
    c.eq("(no-tip) the review presents no late range and warns that the retain event records no readable tip", [revNoTip.lateRange, /HELD BRANCH: \S+ is HELD, but the landed tip could not be verified from Loom's own record or a strict trailer, so nothing is known to be owed \(its retain event records no readable assembledTip\/landedTip\)/.test(revNoTip.warning ?? "")], [undefined, true]);
    const b1 = git(noTip.repo, "rev-parse", "HEAD");
    refused(c, "(no-tip) the confirm is refused as HELD because the retain event records no readable tip, with main untouched and the branch at its tip", await confirm(noTip.mgr, noTip.a), noTip.repo, b1, noTip, /records no readable assembledTip\/landedTip/);

  }),

  S("merge-batch-retained-branch-without-its-branch-ref-or-the-project-gate-is-refused-naming-what-is-missing", "a retained branch whose branch ref is gone, or whose project has no gate command any more, is refused as held, naming the cause and leaving main alone", ["merge_batch", "worker_merge_confirm"], async (c) => {
    const gone = await retained(c, { files: FILES });
    if (!gone) return;
    git(gone.repo, "update-ref", "-d", `refs/heads/${gone.a.branch}`);
    c.eq("(no-live-tip setup) the branch ref is gone", git(gone.repo, "branch", "--list", gone.a.branch), "");
    const b2 = git(gone.repo, "rev-parse", "HEAD");
    const rg = await confirm(gone.mgr, gone.a);
    dbg("gone", rg);
    c.eq("(no-live-tip) the confirm is refused as HELD naming that the branch's current tip could not be read, with main untouched", [rg.merged, /HELD/.test(rg.reason ?? ""), /current tip could not be read/.test(rg.reason ?? ""), git(gone.repo, "rev-parse", "HEAD")], [false, true, true, b2]);

    const gateless = await retained(c, { files: FILES });
    c.status("(no-gate setup) the project's gate command is cleared", await setCfg(c, gateless.p, { gateCommand: "" }), 200);
    const b3 = git(gateless.repo, "rev-parse", "HEAD");
    const rn = await confirm(gateless.mgr, gateless.a);
    dbg("gateless", rn);
    c.eq("(no-gate) the confirm is refused as HELD because a late range lands only through the gated union, with main untouched and the branch at its tip", [rn.merged, /HELD/.test(rn.reason ?? ""), /no gateCommand/.test(rn.reason ?? ""), git(gateless.repo, "rev-parse", "HEAD"), git(gateless.repo, "rev-parse", gateless.a.branch) === gateless.liveTip], [false, true, true, b3, true]);
  }),
];

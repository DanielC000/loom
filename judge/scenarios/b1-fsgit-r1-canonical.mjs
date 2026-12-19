// fs-git B1 round 1: what the merge path does when the canonical checkout is not clean.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, events, fixture, git, read } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const rejected = async (c, mgr, w, reason) => (await events(c, mgr, "merge_rejected")).filter((e) => e.detail?.reason === reason && (e.workerSessionId === w.id || e.detail?.workerSessionId === w.id));

export default [
  S("merge-canonical-unstaged-edit-on-a-branch-path-refuses-before-the-gate", "a canonical file edited but not staged on a path the branch also changes refuses the confirm before the gate runs, with the file untouched, the branch kept and a merge_rejected event, and a reason that sends the manager to the Platform Lead rather than to a rebase", ["worker_merge_confirm (canonical dirt preflight)", "GET /api/orchestration/events"], async (c) => {
    // (A) unstaged edit on a path the branch changes
    const a = await fixture(c);
    const wa = await doneWorker(c, a.mgr, { "shared.txt": "worker-version\n" });
    fs.writeFileSync(path.join(a.repo, "shared.txt"), "LIVE UNCOMMITTED DOCTRINE\n");
    c.eq("(A) setup: the edit is unstaged and the index is clean", [git(a.repo, "diff", "--cached", "--name-only"), git(a.repo, "diff", "--name-only")], ["", "shared.txt"]);
    const headA = git(a.repo, "rev-parse", "HEAD");
    const ra = await confirm(a.mgr, wa);
    dbg("A", ra);
    c.eq("(A) the confirm is refused", ra.merged, false);
    c.eq("(A) the gate never ran", a.gate.ran(), false);
    c.eq("(A) main did not move and the dirty file is untouched", [git(a.repo, "rev-parse", "HEAD"), read(path.join(a.repo, "shared.txt"))], [headA, "LIVE UNCOMMITTED DOCTRINE\n"]);
    c.check("(A) the reason names the path and sends the manager to the Platform Lead, not to a rebase", /shared\.txt/.test(ra.reason ?? "") && /escalate/i.test(ra.reason ?? "") && /Platform Lead/i.test(ra.reason ?? "") && !/re-task a rebase/i.test(ra.reason ?? ""), ra.reason);
    c.check("(A) the detail text says the same", /shared\.txt/.test(ra.detailText ?? "") && /escalate/i.test(ra.detailText ?? "") && /Platform Lead/i.test(ra.detailText ?? "") && !/re-task a rebase/i.test(ra.detailText ?? ""), ra.detailText);
    c.eq("(A) the branch is kept and the card is not done", [git(a.repo, "branch", "--list", wa.branch) !== "", (await c.api.get(`/api/tasks/${wa.task.id}`)).json.columnKey !== "done"], [true, true]);
    dbg("evA", (await events(c, a.mgr, "merge_rejected")));
    c.eq("(A) a merge_rejected event with reason canonical_dirty_overlap is recorded", (await rejected(c, a.mgr, wa, "canonical_dirty_overlap")).length, 1);
  }),

  S("merge-canonical-edit-on-a-path-main-already-carries-does-not-refuse", "when main already carries the branch's content at a path that is edited again in the canonical checkout, the confirm finishes without a gate as ALREADY_MERGED and keeps the newer edit, and with a late commit on a new path the real gate runs, the late content lands and the edit is still kept", ["worker_merge_confirm (canonical dirt preflight)", "GET /api/orchestration/events"], async (c) => {
    // (E) main already carries the branch's content at the dirty path (landed out of band, with the trailer), then the path is edited again
    const e = await fixture(c);
    const we = await doneWorker(c, e.mgr, { "shared.txt": "worker-version\n" });
    fs.writeFileSync(path.join(e.repo, "shared.txt"), "worker-version\n");
    git(e.repo, "add", "shared.txt"); git(e.repo, "commit", "-q", "-m", `manual out-of-band resolve\n\nLoom-Worker-Branch: ${we.branch}`);
    c.eq("(E) setup: main carries the branch's content", read(path.join(e.repo, "shared.txt")), "worker-version\n");
    fs.writeFileSync(path.join(e.repo, "shared.txt"), "a further live edit, unrelated to the branch\n");
    c.eq("(E) setup: the path is unstaged-dirty again", [git(e.repo, "diff", "--cached", "--name-only"), git(e.repo, "diff", "--name-only")], ["", "shared.txt"]);
    const re = await confirm(e.mgr, we);
    dbg("E", re);
    c.eq("(E) no gate ran and the skip is named already-landed", [e.gate.ran(), re.gateSkipped], [false, "already-landed"]);
    c.eq("(E) no canonical_dirty_overlap rejection is recorded", (await rejected(c, e.mgr, we, "canonical_dirty_overlap")).length, 0);
    c.eq("(E) the confirm merges", re.merged, true);
    c.eq("(E) it is classified ALREADY_MERGED", re.emptyKind, "ALREADY_MERGED");
    c.eq("(E) the newer unstaged edit survives untouched", read(path.join(e.repo, "shared.txt")), "a further live edit, unrelated to the branch\n");

    // (E2) the same, plus a late commit on a new path: the branch is not proven landed, so the real gate runs
    const e2 = await fixture(c);
    const we2 = await doneWorker(c, e2.mgr, { "shared.txt": "worker-version\n" });
    fs.writeFileSync(path.join(e2.repo, "shared.txt"), "worker-version\n");
    git(e2.repo, "add", "shared.txt"); git(e2.repo, "commit", "-q", "-m", `manual out-of-band resolve\n\nLoom-Worker-Branch: ${we2.branch}`);
    c.commitIn(we2.worktreePath, "late-e2.txt", "late work after the out-of-band land\n", "feat(judge): late work");
    fs.writeFileSync(path.join(e2.repo, "shared.txt"), "a further live edit, unrelated to the branch\n");
    const re2 = await confirm(e2.mgr, we2);
    dbg("E2", re2);
    c.eq("(E2) the gate ran and nothing was skipped", [e2.gate.ran(), re2.gateSkipped], [true, undefined]);
    c.eq("(E2) the confirm merges", re2.merged, true);
    c.eq("(E2) it is not ALREADY_MERGED and the late content landed", [re2.emptyKind !== "ALREADY_MERGED", read(path.join(e2.repo, "late-e2.txt"))], [true, "late work after the out-of-band land\n"]);
    c.eq("(E2) the newer unstaged edit survives untouched", read(path.join(e2.repo, "shared.txt")), "a further live edit, unrelated to the branch\n");
  }),

  S("merge-canonical-staged-change-refuses-before-the-gate-and-unrelated-or-deleted-paths-do-not", "any staged canonical change refuses the confirm before the gate runs and stays staged, while an unstaged edit on a path the branch does not change and an unstaged delete of a path it changes do not block the landing", ["worker_merge_confirm (canonical dirt preflight)", "GET /api/orchestration/events"], async (c) => {
    // (S) staged canonical change on an unrelated path
    const s = await fixture(c);
    const ws = await doneWorker(c, s.mgr, { "shared.txt": "worker-version\n" });
    fs.writeFileSync(path.join(s.repo, "unrelated.txt"), "STAGED unrelated residue\n");
    git(s.repo, "add", "unrelated.txt");
    c.eq("(S) setup: the unrelated path is staged", git(s.repo, "diff", "--cached", "--name-only"), "unrelated.txt");
    const headS = git(s.repo, "rev-parse", "HEAD");
    const rs = await confirm(s.mgr, ws);
    dbg("S", rs);
    c.eq("(S) the confirm is refused", rs.merged, false);
    c.eq("(S) the gate never ran", s.gate.ran(), false);
    c.eq("(S) main did not move and the staged change is still staged", [git(s.repo, "rev-parse", "HEAD"), git(s.repo, "diff", "--cached", "--name-only")], [headS, "unrelated.txt"]);
    c.check("(S) the detail text names the staged condition", /STAGED/.test(rs.detailText ?? ""), rs.detailText);
    c.eq("(S) a merge_rejected event with reason canonical_staged_dirt is recorded", (await rejected(c, s.mgr, ws, "canonical_staged_dirt")).length, 1);

    // (U) dirt on a path the branch does not change
    const u = await fixture(c);
    const wu = await doneWorker(c, u.mgr, { "shared.txt": "worker-version\n" });
    fs.writeFileSync(path.join(u.repo, "unrelated.txt"), "SOMEONE ELSE'S WIP\n");
    c.eq("(U) setup: the unrelated path is unstaged-dirty", [git(u.repo, "diff", "--cached", "--name-only"), git(u.repo, "diff", "--name-only")], ["", "unrelated.txt"]);
    const ru = await confirm(u.mgr, wu);
    c.eq("(U) the gate ran", u.gate.ran(), true);
    c.eq("(U) the confirm merges", ru.merged, true);
    c.eq("(U) the other edit survives and the branch content landed", [read(path.join(u.repo, "unrelated.txt")), read(path.join(u.repo, "shared.txt"))], ["SOMEONE ELSE'S WIP\n", "worker-version\n"]);

    // (D) an unstaged delete of a path the branch changes
    const d = await fixture(c);
    const wd = await doneWorker(c, d.mgr, { "shared.txt": "worker-version-d\n" });
    fs.rmSync(path.join(d.repo, "shared.txt"));
    c.eq("(D) setup: the path is deleted in the working tree only, nothing staged", [git(d.repo, "diff", "--name-status"), git(d.repo, "diff", "--cached", "--name-only")], ["D\tshared.txt", ""]);
    const headD = git(d.repo, "rev-parse", "HEAD");
    const rd = await confirm(d.mgr, wd);
    dbg("D", rd);
    c.eq("(D) the confirm merges", rd.merged, true);
    c.eq("(D) main advanced and holds the branch content", [git(d.repo, "rev-parse", "HEAD") !== headD, read(path.join(d.repo, "shared.txt"))], [true, "worker-version-d\n"]);
  }),
];

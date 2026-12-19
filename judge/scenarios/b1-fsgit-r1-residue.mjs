// fs-git B1 round 1: residue a dead or human merge leaves in the canonical checkout, and untracked collisions.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, events, fixture, git, gitOk, read, setCfg } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1800)); };
const rejected = async (c, mgr, w, reason) => (await events(c, mgr, "merge_rejected")).filter((e) => e.detail?.reason === reason && (e.workerSessionId === w.id || e.detail?.workerSessionId === w.id));
const mergeHeadSet = (repo) => fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"));
const mainBranch = (repo) => git(repo, "rev-parse", "--abbrev-ref", "HEAD");
/** A real conflict left in the canonical checkout by a merge the judge runs itself (never through Loom). */
const conflictInCanonical = (repo, { squash }) => {
  const main = mainBranch(repo);
  git(repo, "checkout", "-q", "-b", `side-${squash ? "squash" : "merge"}`);
  fs.writeFileSync(path.join(repo, "conflict.txt"), "side-change\n");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "side");
  git(repo, "checkout", "-q", main);
  fs.writeFileSync(path.join(repo, "conflict.txt"), "main-change\n");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "main-conflicting");
  return !gitOk(repo, "merge", ...(squash ? ["--squash"] : ["--no-edit"]), `side-${squash ? "squash" : "merge"}`);
};

export default [
  S("merge-canonical-untracked-collision-refused-before-the-gate", "a canonical file that is not tracked but sits on a path the branch adds refuses the confirm before the gate runs, whatever its content, with the file untouched, while an untracked file on another path does not block", ["worker_merge_confirm (canonical untracked preflight)", "GET /api/orchestration/events"], async (c) => {
    const a = await fixture(c, { "unrelated.txt": "orig-unrelated\n" });
    const wa = await doneWorker(c, a.mgr, { "new.txt": "worker-version\n" });
    fs.writeFileSync(path.join(a.repo, "new.txt"), "LIVE UNCOMMITTED UNTRACKED CONTENT\n");
    c.check("(A) setup: new.txt is untracked in canonical", /^\?\? new\.txt$/m.test(git(a.repo, "status", "--porcelain")), git(a.repo, "status", "--porcelain"));
    const headA = git(a.repo, "rev-parse", "HEAD");
    const ra = await confirm(a.mgr, wa);
    dbg("A", ra);
    c.eq("(A) the confirm is refused", ra.merged, false);
    c.eq("(A) the gate never ran", a.gate.ran(), false);
    c.eq("(A) main did not move and the untracked file is untouched", [git(a.repo, "rev-parse", "HEAD"), read(path.join(a.repo, "new.txt"))], [headA, "LIVE UNCOMMITTED UNTRACKED CONTENT\n"]);
    c.check("(A) the reason names the path and sends the manager to the Platform Lead, not to a rebase", /new\.txt/.test(ra.reason ?? "") && /escalate/i.test(ra.reason ?? "") && /Platform Lead/i.test(ra.reason ?? "") && !/re-task a rebase/i.test(ra.reason ?? ""), ra.reason);
    c.check("(A) the detail text names the path, escalates to the Platform Lead, does not say rebase and does not call the file unstaged", /new\.txt/.test(ra.detailText ?? "") && /escalate/i.test(ra.detailText ?? "") && /Platform Lead/i.test(ra.detailText ?? "") && !/re-task a rebase/i.test(ra.detailText ?? "") && !/unstaged/i.test(ra.detailText ?? ""), ra.detailText);
    c.eq("(A) the branch is kept and the card is not done", [git(a.repo, "branch", "--list", wa.branch) !== "", (await c.api.get(`/api/tasks/${wa.task.id}`)).json.columnKey !== "done"], [true, true]);
    c.eq("(A) a merge_rejected event with reason canonical_dirty_overlap is recorded", (await rejected(c, a.mgr, wa, "canonical_dirty_overlap")).length, 1);

    const b = await fixture(c, { "unrelated.txt": "orig-unrelated\n" });
    const wb = await doneWorker(c, b.mgr, { "new.txt": "worker-version\n" });
    fs.writeFileSync(path.join(b.repo, "new.txt"), "worker-version\n");
    c.eq("(B) setup: the untracked content equals the branch's", [/^\?\? new\.txt$/m.test(git(b.repo, "status", "--porcelain")), read(path.join(b.repo, "new.txt")), read(path.join(wb.worktreePath, "new.txt"))], [true, "worker-version\n", "worker-version\n"]);
    const headB = git(b.repo, "rev-parse", "HEAD");
    const rb = await confirm(b.mgr, wb);
    c.eq("(B) the confirm is refused even with identical content", rb.merged, false);
    c.eq("(B) the gate never ran and main did not move", [b.gate.ran(), git(b.repo, "rev-parse", "HEAD")], [false, headB]);

    const u = await fixture(c, { "unrelated.txt": "orig-unrelated\n" });
    const wu = await doneWorker(c, u.mgr, { "new.txt": "worker-version\n" });
    fs.writeFileSync(path.join(u.repo, "someone-elses.txt"), "SOMEONE ELSE'S UNTRACKED FILE\n");
    const ru = await confirm(u.mgr, wu);
    c.eq("(U) the gate ran and the confirm merges", [u.gate.ran(), ru.merged], [true, true]);
    c.eq("(U) the other untracked file survives and the branch content landed", [read(path.join(u.repo, "someone-elses.txt")), read(path.join(u.repo, "new.txt"))], ["SOMEONE ELSE'S UNTRACKED FILE\n", "worker-version\n"]);
  }),

  S("merge-staged-residue-of-a-dead-squash-refuses-the-next-merge-until-a-human-clears-it", "a squash of one branch left staged in the canonical checkout makes the next confirm refuse with a deliberate not-the-branch's-fault wording, leaves the residue and main as they were and lands nothing under the second branch, and the same confirm merges once the residue is reset", ["worker_merge_confirm (staged residue)"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const wa = await doneWorker(c, f.mgr, { "file-a.txt": "a-content\n" }, "feat(judge): branch a");
    const wb = await doneWorker(c, f.mgr, { "file-b.txt": "b-content\n" }, "feat(judge): branch b");
    const head = git(f.repo, "rev-parse", "HEAD");
    git(f.repo, "merge", "--squash", wa.branch);
    c.eq("(setup) branch A's squash is staged", git(f.repo, "diff", "--cached", "--name-only"), "file-a.txt");
    c.eq("(setup) a squash sets neither MERGE_HEAD nor unmerged entries", [mergeHeadSet(f.repo), git(f.repo, "ls-files", "--unmerged")], [false, ""]);
    const rb = await confirm(f.mgr, wb);
    dbg("B", rb);
    const text = `${rb.reason ?? ""}\n${rb.detailText ?? ""}`;
    c.eq("the confirm refuses", rb.merged, false);
    c.check("the refusal names the staged file", /file-a\.txt/.test(text), text);
    c.check("it says the branch is not the problem, that a human must resolve it and that the refusal is deliberate", /not a problem with/i.test(text) && /human/i.test(text) && /deliberate/i.test(text), text);
    c.eq("main did not move", git(f.repo, "rev-parse", "HEAD"), head);
    c.eq("branch A's staged residue is still staged", git(f.repo, "diff", "--cached", "--name-only"), "file-a.txt");
    c.eq("branch B's content did not land", git(f.repo, "ls-tree", "-r", "--name-only", "HEAD").split("\n").includes("file-b.txt"), false);
    c.eq("no commit carries branch B's trailer", git(f.repo, "--no-pager", "log", "--format=%B").includes(`Loom-Worker-Branch: ${wb.branch}`), false);
    git(f.repo, "reset", "--hard", "HEAD");
    const again = await confirm(f.mgr, wb);
    c.eq("after the residue is cleared the retry merges", [again.merged, git(f.repo, "ls-tree", "-r", "--name-only", "HEAD").split("\n").includes("file-b.txt")], [true, true]);
  }),

  S("merge-leftover-merge-state-is-cleared-and-unstaged-work-is-never-touched", "a merge left conflicted in the canonical checkout (with or without MERGE_HEAD) is cleared by the next confirm, which still lands its branch, while an unrelated unstaged edit survives untouched", ["worker_merge_confirm (merge residue clear)"], async (c) => {
    // (A) a real merge that conflicted and left MERGE_HEAD
    const a = await fixture(c, { "conflict.txt": "base\n", "unrelated.txt": "unrelated-base\n" });
    const wa = await doneWorker(c, a.mgr, { "file-mh.txt": "mh-content\n" });
    c.eq("(A) setup: the direct merge conflicted and left MERGE_HEAD", [conflictInCanonical(a.repo, { squash: false }), mergeHeadSet(a.repo)], [true, true]);
    c.eq("(A) setup: unmerged entries exist", git(a.repo, "ls-files", "--unmerged") !== "", true);
    fs.writeFileSync(path.join(a.repo, "unrelated.txt"), "MY-UNSAVED-WORK\n");
    c.eq("(A) setup: unrelated.txt is unstaged-dirty and not staged", [git(a.repo, "diff", "--cached", "--name-only").split("\n").includes("unrelated.txt"), git(a.repo, "diff", "--name-only").split("\n").includes("unrelated.txt")], [false, true]);
    const ra = await confirm(a.mgr, wa);
    dbg("A", ra);
    c.eq("(A) the branch's squash lands after the residue clear", ra.merged, true);
    c.eq("(A) MERGE_HEAD is gone and no unmerged entries remain", [mergeHeadSet(a.repo), git(a.repo, "ls-files", "--unmerged")], [false, ""]);
    c.eq("(A) the unrelated unstaged edit survives untouched", read(path.join(a.repo, "unrelated.txt")), "MY-UNSAVED-WORK\n");

    // (B) a squash that conflicted: unmerged entries and no MERGE_HEAD
    const b = await fixture(c, { "conflict.txt": "base\n", "unrelated.txt": "unrelated-base\n" });
    const wb = await doneWorker(c, b.mgr, { "file-bu.txt": "bu-content\n" });
    c.eq("(B) setup: the direct squash conflicted", conflictInCanonical(b.repo, { squash: true }), true);
    c.eq("(B) setup: no MERGE_HEAD and unmerged entries exist", [mergeHeadSet(b.repo), git(b.repo, "ls-files", "--unmerged") !== ""], [false, true]);
    fs.writeFileSync(path.join(b.repo, "unrelated.txt"), "MY-OTHER-UNSAVED-WORK\n");
    c.eq("(B) setup: unrelated.txt is unstaged-dirty and not staged", [git(b.repo, "diff", "--cached", "--name-only").split("\n").includes("unrelated.txt"), git(b.repo, "diff", "--name-only").split("\n").includes("unrelated.txt")], [false, true]);
    const rb = await confirm(b.mgr, wb);
    dbg("B", rb);
    c.eq("(B) the branch's squash lands after the residue clear", rb.merged, true);
    c.eq("(B) no unmerged entries remain", git(b.repo, "ls-files", "--unmerged"), "");
    c.eq("(B) the unrelated unstaged edit survives untouched", read(path.join(b.repo, "unrelated.txt")), "MY-OTHER-UNSAVED-WORK\n");
  }),

  S("merge-confirm-merges-first-call-despite-residue-and-classifies-an-empty-stage", "a confirm merges a two-commit branch in one squash commit on its first call despite a stale MERGE_HEAD or unmerged entries without one, finishes a branch whose work main already carries as ALREADY_MERGED without a new commit, and refuses a branch whose only commit is empty as STAGE_EMPTY_RETRY with the worktree kept, as a soft no-diff refusal when its worker never reported and as the orphaned-work hard error when it reported done", ["worker_merge_confirm (idempotent completion)"], async (c) => {
    const twoCommits = { "feat.txt": "part 1\n", "feat.txt.2": "part 2\n" };
    // (a) a stale MERGE_HEAD
    const a = await fixture(c, { "README.md": "# fsgit\n" });
    const wa = await doneWorker(c, a.mgr, twoCommits);
    const headA = git(a.repo, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(a.repo, ".git", "MERGE_HEAD"), `${headA}\n`);
    c.eq("(a) precondition: a stale MERGE_HEAD is planted", mergeHeadSet(a.repo), true);
    const ra = await confirm(a.mgr, wa);
    dbg("a", ra);
    c.eq("(a) the first confirm merges the two-commit branch", ra.merged, true);
    c.eq("(a) it is not reported as an empty no-op", ra.emptyKind, undefined);
    c.eq("(a) both worker files landed", [fs.existsSync(path.join(a.repo, "feat.txt")), fs.existsSync(path.join(a.repo, "feat.txt.2"))], [true, true]);
    c.eq("(a) exactly one new commit on main", git(a.repo, "rev-list", "--count", `${headA}..HEAD`), "1");
    c.eq("(a) the stale MERGE_HEAD was cleared", mergeHeadSet(a.repo), false);
    c.eq("(a) the card is done", (await c.api.get(`/api/tasks/${wa.task.id}`)).json.columnKey, "done");
    c.eq("(a) the worktree is removed", fs.existsSync(wa.worktreePath), false);

    // (b1) the branch's work is already on main under its trailer, the branch ref still present
    const b = await fixture(c, { "README.md": "# fsgit\n" });
    const wb = await doneWorker(c, b.mgr, { "feat-b.txt": "already merged work\n" });
    git(b.repo, "merge", "--squash", wb.branch);
    git(b.repo, "commit", "-q", "-m", `fsgit already merged\n\nLoom-Worker-Branch: ${wb.branch}`);
    c.eq("(b1) precondition: the branch's work is on main and its ref is still present", [read(path.join(b.repo, "feat-b.txt")), git(b.repo, "branch", "--list", wb.branch) !== ""], ["already merged work\n", true]);
    const headB = git(b.repo, "rev-parse", "HEAD");
    const rbm = await confirm(b.mgr, wb);
    dbg("b1", rbm);
    c.eq("(b1) the confirm completes idempotently as ALREADY_MERGED", [rbm.merged, rbm.emptyKind], [true, "ALREADY_MERGED"]);
    c.eq("(b1) no new commit on main", git(b.repo, "rev-list", "--count", `${headB}..HEAD`), "0");
    c.eq("(b1) the card is done and the worktree removed", [(await c.api.get(`/api/tasks/${wb.task.id}`)).json.columnKey, fs.existsSync(wb.worktreePath)], ["done", false]);

    // (b2) an empty commit: ahead of main, nothing to stage
    const e = await fixture(c, { "README.md": "# fsgit\n" });
    const we = await c.worker(e.mgr, { title: "feat(judge): empty change" });
    await c.idle(we.id);
    git(we.worktreePath, "commit", "-q", "--allow-empty", "-m", "empty change ahead");
    await (await we.mcp()).call("worker_report", { status: "done", summary: "s" });
    const headE = git(e.repo, "rev-parse", "HEAD");
    const rem = await confirm(e.mgr, we);
    dbg("b2", rem);
    c.eq("(b2) the confirm fails closed as STAGE_EMPTY_RETRY", [rem.merged, rem.emptyKind], [false, "STAGE_EMPTY_RETRY"]);
    c.check("(b2) for a worker that reported done the reason is the orphaned-work refusal naming the branch as 0 commits ahead, a hard error", /^orphaned work: .* is 0 commits ahead of main/.test(rem.reason ?? "") && rem.hardError === true, rem.reason);
    c.eq("(b2) main is untouched, the worktree is kept and the card is not done", [git(e.repo, "rev-list", "--count", `${headE}..HEAD`), fs.existsSync(we.worktreePath), (await c.api.get(`/api/tasks/${we.task.id}`)).json.columnKey !== "done"], ["0", true, true]);

    // (b3) the same empty commit for a worker that never reported done: the daemon splits on the report (an unreported empty branch is a soft no-op, a reported one the orphaned-work hard error)
    const n = await fixture(c, { "README.md": "# fsgit\n" });
    const wn = await c.worker(n.mgr, { title: "feat(judge): empty change, never reported" });
    await c.idle(wn.id);
    git(wn.worktreePath, "commit", "-q", "--allow-empty", "-m", "empty change ahead");
    const headN = git(n.repo, "rev-parse", "HEAD");
    const rnm = await confirm(n.mgr, wn);
    dbg("b3", rnm);
    c.eq("(b3) the confirm fails closed as STAGE_EMPTY_RETRY", [rnm.merged, rnm.emptyKind], [false, "STAGE_EMPTY_RETRY"]);
    c.eq("(b3) with no done report the reason is the soft no-diff refusal, not a hard error", [rnm.reason, rnm.hardError], ["no diff to merge (STAGE_EMPTY_RETRY)", undefined]);
    c.eq("(b3) main is untouched, the worktree is kept and the card is not done", [git(n.repo, "rev-list", "--count", `${headN}..HEAD`), fs.existsSync(wn.worktreePath), (await c.api.get(`/api/tasks/${wn.task.id}`)).json.columnKey !== "done"], ["0", true, true]);

    // (d) unmerged entries and no MERGE_HEAD
    const d = await fixture(c, { "README.md": "# fsgit\n" });
    const wd = await doneWorker(c, d.mgr, { "feat-d.txt": "part 1\n", "feat-d.txt.2": "part 2\n" });
    const main = mainBranch(d.repo);
    const base = git(d.repo, "rev-parse", "HEAD");
    git(d.repo, "checkout", "-q", "-b", "fsgit-d-theirs", base);
    fs.writeFileSync(path.join(d.repo, "README.md"), "theirs side\n");
    git(d.repo, "add", "-A"); git(d.repo, "commit", "-q", "-m", "theirs side");
    git(d.repo, "checkout", "-q", main);
    fs.writeFileSync(path.join(d.repo, "README.md"), "main side\n");
    git(d.repo, "add", "-A"); git(d.repo, "commit", "-q", "-m", "main side");
    gitOk(d.repo, "merge", "fsgit-d-theirs");
    fs.rmSync(path.join(d.repo, ".git", "MERGE_HEAD"), { force: true });
    c.eq("(d) precondition: no MERGE_HEAD and unmerged entries present", [mergeHeadSet(d.repo), git(d.repo, "ls-files", "--unmerged") !== ""], [false, true]);
    const headD = git(d.repo, "rev-parse", "HEAD");
    const rd = await confirm(d.mgr, wd);
    dbg("d", rd);
    c.eq("(d) the first confirm merges the two-commit branch and is not an empty no-op", [rd.merged, rd.emptyKind], [true, undefined]);
    c.eq("(d) both worker files landed", [fs.existsSync(path.join(d.repo, "feat-d.txt")), fs.existsSync(path.join(d.repo, "feat-d.txt.2"))], [true, true]);
    c.eq("(d) exactly one new commit on main and the index is clean", [git(d.repo, "rev-list", "--count", `${headD}..HEAD`), git(d.repo, "ls-files", "--unmerged")], ["1", ""]);
    c.eq("(d) the card is done and the worktree removed", [(await c.api.get(`/api/tasks/${wd.task.id}`)).json.columnKey, fs.existsSync(wd.worktreePath)], ["done", false]);
  }),

  S("merge-unstaged-edits-and-a-moved-submodule-never-block-a-landing-and-survive-a-conflict-cleanup", "an unstaged edit to a tracked file and a submodule checked out ahead of its recorded commit do not block a landing and are left as they were, and a landing refused for a real conflict (before its squash phase), or because main gained a conflicting commit during the gate (a gate-base refusal before any write), leaves an unrelated unstaged edit untouched", ["worker_merge_confirm (unstaged canonical edits)"], async (c) => {
    // (1) ordinary unstaged dirt
    const u = await fixture(c, { "human-wip.txt": "original\n" });
    const wu = await doneWorker(c, u.mgr, { "file-u.txt": "u-content\n" });
    fs.writeFileSync(path.join(u.repo, "human-wip.txt"), "MY-UNSAVED-WORK\n");
    c.eq("(1) setup: human-wip.txt is unstaged-dirty and not staged", [git(u.repo, "diff", "--cached", "--name-only"), git(u.repo, "diff", "--name-only")], ["", "human-wip.txt"]);
    const ru = await confirm(u.mgr, wu);
    c.eq("(1) the landing succeeds", ru.merged, true);
    c.eq("(1) the unstaged edit survives and the branch content landed", [read(path.join(u.repo, "human-wip.txt")), git(u.repo, "ls-tree", "-r", "--name-only", "HEAD").split("\n").includes("file-u.txt")], ["MY-UNSAVED-WORK\n", true]);

    // (2) a submodule whose checked-out commit is ahead of its recorded pointer
    const subSrc = tempDir("ljs-");
    c._cleanup.push(subSrc);
    git(subSrc, "init", "-q");
    fs.writeFileSync(path.join(subSrc, "s.txt"), "s1\n");
    git(subSrc, "add", "-A"); git(subSrc, "commit", "-q", "-m", "s1");
    const s1 = git(subSrc, "rev-parse", "HEAD");
    const s = await fixture(c, { "base.txt": "base\n" });
    git(s.repo, "-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub");
    git(s.repo, "add", "-A"); git(s.repo, "commit", "-q", "-m", "add submodule");
    const [mode, recorded] = git(s.repo, "ls-files", "-s", "--", "sub").split(/\s+/);
    c.eq("(2) setup: the submodule is a gitlink recorded at its first commit", [mode, recorded], ["160000", s1]);
    fs.writeFileSync(path.join(subSrc, "s.txt"), "s2\n");
    git(subSrc, "add", "-A"); git(subSrc, "commit", "-q", "-m", "s2");
    const s2 = git(subSrc, "rev-parse", "HEAD");
    git(path.join(s.repo, "sub"), "-c", "protocol.file.allow=always", "fetch", "-q", "origin");
    git(path.join(s.repo, "sub"), "checkout", "-q", s2);
    c.eq("(2) setup: the submodule shows as an unstaged modification and nothing is staged", [git(s.repo, "diff", "--name-status"), git(s.repo, "diff", "--cached", "--name-only")], ["M\tsub", ""]);
    const wsub = await doneWorker(c, s.mgr, { "file-s.txt": "s-content\n" });
    const rs = await confirm(s.mgr, wsub);
    dbg("sub", rs);
    c.eq("(2) the landing succeeds", rs.merged, true);
    c.eq("(2) the recorded gitlink is unchanged", git(s.repo, "ls-files", "-s", "--", "sub").split(/\s+/).slice(0, 2), ["160000", s1]);
    c.eq("(2) the submodule's own checked-out commit is unchanged", git(path.join(s.repo, "sub"), "rev-parse", "HEAD"), s2);

    // (3) a landing that conflicts, with an unstaged edit elsewhere
    const k = await fixture(c, { "conflict.txt": "orig\n", "human-wip.txt": "original\n" });
    const wa = await doneWorker(c, k.mgr, { "conflict.txt": "A-version\n" }, "feat(judge): branch a");
    const wb = await doneWorker(c, k.mgr, { "conflict.txt": "B-version\n" }, "feat(judge): branch b");
    c.eq("(3) setup: branch A lands cleanly first", (await confirm(k.mgr, wa)).merged, true);
    fs.writeFileSync(path.join(k.repo, "human-wip.txt"), "MY-UNSAVED-WORK\n");
    c.eq("(3) setup: human-wip.txt is unstaged-dirty and not staged", [git(k.repo, "diff", "--cached", "--name-only"), git(k.repo, "diff", "--name-only")], ["", "human-wip.txt"]);
    const rk = await confirm(k.mgr, wb);
    dbg("conflict", rk);
    c.check("(3) branch B is refused for the real conflict", rk.merged === false && /conflict/i.test(rk.reason ?? ""), rk.reason);
    c.check("(3) the refusal is the pre-squash conflict detection: the squash phase is never reached and the canonical repo is untouched", /squash phase never reached, canonical repo untouched/.test(rk.detailText ?? ""), rk.detailText);
    c.eq("(3) the unstaged edit survives untouched", read(path.join(k.repo, "human-wip.txt")), "MY-UNSAVED-WORK\n");

    // (4) main gains a conflicting commit WHILE the gate runs
    const g = await fixture(c, { "conflict.txt": "orig\n", "human-wip.txt": "original\n" }, { gate: false });
    const wg = await doneWorker(c, g.mgr, { "conflict.txt": "B-version\n" }, "feat(judge): branch g");
    fs.writeFileSync(path.join(g.repo, "human-wip.txt"), "MY-UNSAVED-WORK\n");
    const dir = tempDir("ljg-");
    c._cleanup.push(dir);
    const script = path.join(dir, "gate.mjs");
    fs.writeFileSync(script, [
      `import fs from "node:fs"; import path from "node:path"; import { execFileSync } from "node:child_process";`,
      `const repo = ${JSON.stringify(g.repo)};`,
      `fs.writeFileSync(path.join(repo, "conflict.txt"), "main-during-gate\\n");`,
      `const git = (...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: repo, stdio: "ignore" });`,
      `git("add", "conflict.txt"); git("commit", "-q", "-m", "chore(judge): main moves during the gate");`,
    ].join("\n"));
    await setCfg(c, g.p, { gateCommand: `node "${script.replaceAll("\\", "/")}"` });
    const rg = await confirm(g.mgr, wg);
    dbg("during-gate", rg);
    c.eq("(4) the confirm is refused as a benign gate-base race, not as a conflict", [rg.merged, rg.gateBaseInvalidated, rg.conflict], [false, true, undefined]);
    c.check("(4) the refusal says the squash phase aborted before writing", /squash phase aborted before writing/.test(rg.detailText ?? ""), rg.detailText);
    c.eq("(4) main holds the gate's commit and not the branch's content, and the unstaged edit survives untouched", [read(path.join(g.repo, "conflict.txt")), git(g.repo, "log", "-1", "--format=%s"), read(path.join(g.repo, "human-wip.txt"))], ["main-during-gate\n", "chore(judge): main moves during the gate", "MY-UNSAVED-WORK\n"]);
  }),
];

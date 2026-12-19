// fs-git B1 round 1: landings the merge path refuses, and the controls beside each refusal.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { tempDir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, events, fixture, git, gitOk, markerGate, read, setCfg } from "../lib/fsgit.mjs";
import { batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const onMain = (repo, file) => gitOk(repo, "cat-file", "-e", `HEAD:${file}`);
const review = (mgr, w) => mgr.orch.call("worker_merge", { workerSessionId: w.id });
const forWorker = async (c, mgr, kind, w) => (await events(c, mgr, kind)).filter((e) => e.workerSessionId === w.id || e.detail?.workerSessionId === w.id);
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
/** A shallow clone of a fresh origin is the project's repo: what the canonical checkout looks like on a depth-limited clone. */
function shallowRepo(c, depth) {
  const origin = c.makeRepo();
  for (let i = 1; i <= 4; i++) { fs.writeFileSync(path.join(origin, `h${i}.txt`), `${i}\n`); git(origin, "add", "-A"); git(origin, "commit", "-q", "-m", `chore: history ${i}`); }
  const clone = tempDir("ljc-");
  c._cleanup.push(clone);
  fs.rmSync(clone, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", ...(depth ? ["--depth", String(depth)] : []), `file://${origin.replaceAll("\\", "/")}`, clone], { stdio: "ignore" });
  return clone;
}
async function cloneFixture(c, clone) {
  const p = await c.project(undefined, { repoPath: clone });
  const mgr = await c.manager(p);
  const gate = markerGate(c);
  await setCfg(c, p, { gateCommand: gate.command });
  return { repo: clone, p, mgr, gate };
}

export default [
  S("merge-solo-confirm-refuses-work-committed-after-the-review-until-it-is-re-reviewed", "a worker commit made after the manager's worker_merge review makes the confirm refuse with a re-review message before the gate runs and land nothing, a repeat confirm is refused again, and a fresh review lets the same confirm land both commits", ["worker_merge", "worker_merge_confirm (reviewed tip)", "GET /api/orchestration/events"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const w = await doneWorker(c, f.mgr, { "feature-a.txt": "a\n" });
    await review(f.mgr, w);
    c.commitIn(w.worktreePath, "late-commit.txt", "after review\n", "feat(judge): late commit");
    const r1 = await confirm(f.mgr, w);
    dbg("r1", r1);
    c.check("the confirm is refused with the re-review message", r1.merged === false && /re-review with worker_merge/.test(r1.reason ?? ""), r1.reason);
    c.eq("nothing landed: neither the reviewed work nor the late commit", [onMain(f.repo, "feature-a.txt"), onMain(f.repo, "late-commit.txt")], [false, false]);
    c.eq("the gate never ran", f.gate.ran(), false);
    c.eq("no build_gate event exists for the worker and a merge_rejected event names reviewed_tip_moved", [(await forWorker(c, f.mgr, "build_gate", w)).length, (await forWorker(c, f.mgr, "merge_rejected", w)).filter((e) => e.detail?.reason === "reviewed_tip_moved").length], [0, 1]);
    const r2 = await confirm(f.mgr, w);
    c.check("a repeat confirm is refused again, freshly evaluated", r2.merged === false && /re-review/.test(r2.reason ?? ""), r2.reason);
    await review(f.mgr, w);
    const r3 = await confirm(f.mgr, w);
    c.eq("after a re-review the confirm lands both commits", [r3.merged, onMain(f.repo, "late-commit.txt"), onMain(f.repo, "feature-a.txt")], [true, true, true]);
    c.eq("control: the landed confirm did run a gate and file a build_gate event", [f.gate.ran(), (await forWorker(c, f.mgr, "build_gate", w)).length > 0], [true, true]);
  }),

  S("merge-solo-confirm-is-not-fooled-by-a-forged-tip-advance-ref-and-never-refuses-an-unreviewed-worker", "a worker that writes a refs/loom/tip-advance ref naming its reviewed tip does not launder a later commit, which is still refused, while a worker that was never reviewed lands as before", ["worker_merge_confirm (reviewed tip)"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const w = await doneWorker(c, f.mgr, { "feature-a.txt": "a\n" });
    await review(f.mgr, w);
    const reviewed = git(w.worktreePath, "rev-parse", "HEAD");
    c.commitIn(w.worktreePath, "late-commit.txt", "after review\n", "feat(judge): late commit");
    const late = git(w.worktreePath, "rev-parse", "HEAD");
    git(w.worktreePath, "update-ref", `refs/loom/tip-advance/${reviewed}`, late);
    c.eq("setup: the forged ref exists", git(w.worktreePath, "rev-parse", `refs/loom/tip-advance/${reviewed}`), late);
    const r = await confirm(f.mgr, w);
    c.check("(forge) the confirm is refused with the re-review message and nothing landed", r.merged === false && /re-review with worker_merge/.test(r.reason ?? "") && !onMain(f.repo, "late-commit.txt"), r.reason);

    const n = await doneWorker(c, f.mgr, { "feature-n.txt": "n\n" });
    const rn = await confirm(f.mgr, n);
    c.eq("(never-reviewed) a solo confirm with no review on record lands as before", [rn.merged, onMain(f.repo, "feature-n.txt")], [true, true]);
  }),

  S("merge-solo-confirm-does-not-count-the-daemons-own-main-union-as-unreviewed-work", "when main moves after the review the confirm unions main into the worker's branch itself and still lands, keeping the commit main gained", ["worker_merge_confirm (reviewed tip)"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    if (!gitOk(f.repo, "--attr-source=HEAD", "rev-parse", "HEAD")) { c.skip("the daemon's union of main is verified against the review", "this host's git lacks --attr-source (needs git >= 2.41), so the daemon refuses to verify a union-merged branch"); return; }
    const w = await doneWorker(c, f.mgr, { "feature-a.txt": "a\n" });
    await review(f.mgr, w);
    fs.writeFileSync(path.join(f.repo, "main-moved.txt"), "main moved\n");
    git(f.repo, "add", "-A"); git(f.repo, "commit", "-q", "-m", "chore(judge): main moves");
    const r = await confirm(f.mgr, w);
    dbg("union", r);
    c.check("the union is not refused for being unverifiable", !/could not verify/.test(r.reason ?? ""), r.reason);
    c.check("the daemon's own union is not refused as a moved tip (no re-review message, no reviewed_tip_moved event)", !/re-review/.test(r.reason ?? "") && !(await forWorker(c, f.mgr, "merge_rejected", w)).some((e) => e.detail?.reason === "reviewed_tip_moved"), r.reason);
    c.eq("a daemon-only advance is not refused: the confirm lands", [r.merged, onMain(f.repo, "feature-a.txt")], [true, true]);
    c.eq("main still holds the commit it gained", read(path.join(f.repo, "main-moved.txt")), "main moved\n");
  }),

  S("merge-batch-assembles-only-reviewed-unmoved-and-never-reviewed-branches", "merge_batch does not assemble a branch that gained a commit after its review, reports it started:false with the re-review message and both tips, never confirms it on its own and keeps its branch, commit and card, while a reviewed unmoved branch and a never reviewed one land", ["merge_batch", "worker_merge"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    const a = await doneWorker(c, f.mgr, { "feature-a.txt": "a\n" });
    const b = await doneWorker(c, f.mgr, { "feature-b.txt": "b\n" });
    const cc = await doneWorker(c, f.mgr, { "feature-c.txt": "c\n" });
    await review(f.mgr, a);
    await review(f.mgr, b);
    c.commitIn(a.worktreePath, "late-commit.txt", "after review\n", "feat(judge): late commit");
    const res = (await f.mgr.orch.callSettled("merge_batch", { workerSessionIds: [a.id, b.id, cc.id] })).data;
    dbg("batch", res);
    c.eq("the batch itself succeeded", res.ok, true);
    c.eq("A's post-review commit and A's own reviewed work are not on main", [onMain(f.repo, "late-commit.txt"), onMain(f.repo, "feature-a.txt")], [false, false]);
    c.eq("control: B (reviewed, unmoved) landed and C (never reviewed) landed", [onMain(f.repo, "feature-b.txt"), onMain(f.repo, "feature-c.txt")], [true, true]);
    const fa = (res.fallback ?? []).find((x) => x.workerSessionId === a.id);
    c.check("A is reported in fallback with started:false", !!fa && fa.started === false, JSON.stringify(res.fallback));
    c.check("A's reason says to re-review with worker_merge and names both tips", !!fa && (res.noteTag !== undefined || /re-review with worker_merge/.test(fa.reason)) && /reviewed [0-9a-f]{8}/.test(fa.reason) && /now [0-9a-f]{8}/.test(fa.reason), fa?.reason);
    const evA = [...(await forWorker(c, f.mgr, "merge_done", a)), ...(await forWorker(c, f.mgr, "merge_rejected", a)), ...(await forWorker(c, f.mgr, "build_gate", a))];
    c.eq("A was never solo-confirmed: no merge_done, merge_rejected or build_gate event names it", evA.length, 0);
    c.eq("control: the landed B has a merge_done event, so the absence above could have been seen", (await forWorker(c, f.mgr, "merge_done", b)).length > 0, true);
    c.eq("A's branch keeps its late commit and its card is still where the worker's done report put it (review), not done", [git(f.repo, "log", a.branch, "--format=%s").split("\n").includes("feat(judge): late commit"), (await c.api.get(`/api/tasks/${a.task.id}`)).json.columnKey], [true, "review"]);
  }),

  S("merge-forged-landing-with-the-right-trailer-and-the-wrong-content-is-not-read-as-merged", "a commit on main that carries one card's Loom-Worker-Branch trailer but another branch's content leaves that card reading not merged while its branch is live, and a commit with the card's own content under its trailer reads merged by content", ["GET /api/tasks/:id", "worker_merge_confirm (landing attribution)"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const a = await doneWorker(c, f.mgr, { "file-a.txt": "real branch-a content\n" });
    const b = await doneWorker(c, f.mgr, { "file-b.txt": "real branch-b content\n" });
    const before = git(f.repo, "rev-parse", "HEAD");
    git(f.repo, "merge", "--squash", b.branch);
    git(f.repo, "commit", "-q", "-m", "chore: forged card A title", "-m", `Loom-Worker-Branch: ${a.branch}`);
    const forged = git(f.repo, "rev-parse", "HEAD");
    c.eq("(1) precondition: the forged commit carries branch A's trailer", git(f.repo, "log", "-1", "--format=%(trailers:key=Loom-Worker-Branch,valueonly)").trim(), a.branch);
    c.eq("(1) precondition: its content is branch B's file and not branch A's", [onMain(f.repo, "file-b.txt"), onMain(f.repo, "file-a.txt")], [true, false]);
    const readForged = (await c.api.get(`/api/tasks/${a.task.id}`)).json;
    c.check("(1) the board's merged fields of card A stay null, not a false positive", "mergedSha" in readForged && readForged.mergedSha === null && readForged.mergedVerification === null, JSON.stringify([readForged.mergedSha, readForged.mergedVerification]));
    git(f.repo, "reset", "--hard", before);
    git(f.repo, "merge", "--squash", a.branch);
    git(f.repo, "commit", "-q", "-m", "feat: card A title", "-m", `Loom-Worker-Branch: ${a.branch}`);
    const genuine = git(f.repo, "rev-parse", "HEAD");
    const readGenuine = (await c.api.get(`/api/tasks/${a.task.id}`)).json;
    c.eq("(2) a commit with branch A's own content under its trailer is accepted", readGenuine.mergedSha, genuine.slice(0, 7));
    c.eq("(2) it is reported with the content verification of a still-live branch", readGenuine.mergedVerification, "content");
    c.eq("control: the forged and the genuine commit are different commits", forged !== genuine, true);
  }),

  S("merge-batch-retains-a-worktree-edited-during-the-gate-and-removes-a-clean-one", "a merge_batch whose gate edits two candidates' worktrees without committing lands all three branches, keeps the two edited worktrees and their branches with the edited files listed on the landed rows, keeps the uncommitted files off main, and removes the clean third candidate's worktree and branch", ["merge_batch (worktree retention)"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" }, { gate: false });
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    const a = await doneWorker(c, f.mgr, { "feature-a.txt": "work a\n" });
    const b = await doneWorker(c, f.mgr, { "feature-b.txt": "work b\n" });
    const d = await doneWorker(c, f.mgr, { "feature-d.txt": "work d\n" });
    const dir = tempDir("ljg-");
    c._cleanup.push(dir);
    const script = path.join(dir, "gate.mjs");
    fs.writeFileSync(script, [
      `import fs from "node:fs"; import path from "node:path";`,
      `const A = ${JSON.stringify(a.worktreePath)}, B = ${JSON.stringify(b.worktreePath)};`,
      `fs.writeFileSync(path.join(A, "scratch-untracked.txt"), "uncommitted, made during the gate\\n");`,
      `fs.appendFileSync(path.join(B, "feature-b.txt"), "tracked edit made during the gate\\n");`,
      `process.exit(0);`,
    ].join("\n"));
    await setCfg(c, f.p, { gateCommand: `node "${script.replaceAll("\\", "/")}"` });
    const r = (await batchResultOfLanded(f.mgr.orch, [a.id, b.id, d.id])).data;
    dbg("dirty batch", r);
    const row = (w) => (r.landed ?? []).find((l) => l.branch === w.branch);
    c.eq("the batch is ok and A, B and D all landed on main", [r.ok, !!row(a), !!row(b), !!row(d), onMain(f.repo, "feature-a.txt"), onMain(f.repo, "feature-b.txt"), onMain(f.repo, "feature-d.txt")], [true, true, true, true, true, true, true]);
    c.eq("control: clean D's worktree was removed and its branch deleted", [fs.existsSync(d.worktreePath), git(f.repo, "branch", "--list", d.branch)], [false, ""]);
    c.eq("control: clean D's landed row carries no worktreeRetainedDirty and no branchAdvancedDuringGate", [row(d)?.worktreeRetainedDirty, row(d)?.branchAdvancedDuringGate], [undefined, undefined]);
    c.eq("control: clean D's card left review and a merge_done event names its worker", [(await c.api.get(`/api/tasks/${d.task.id}`)).json.columnKey, (await forWorker(c, f.mgr, "merge_done", d)).length > 0], ["done", true]);
    c.eq("A's untracked file survives on disk with its content", fs.existsSync(path.join(a.worktreePath, "scratch-untracked.txt")) && /made during the gate/.test(read(path.join(a.worktreePath, "scratch-untracked.txt"))), true);
    c.eq("B's tracked-file edit survives on disk", fs.existsSync(path.join(b.worktreePath, "feature-b.txt")) && /tracked edit made during the gate/.test(read(path.join(b.worktreePath, "feature-b.txt"))), true);
    const fa = row(a)?.worktreeRetainedDirty, fb = row(b)?.worktreeRetainedDirty;
    c.check("A's landed row names the retention (unverified false) and lists the untracked file", !!fa && fa.unverified === false && fa.files.includes("scratch-untracked.txt"), JSON.stringify(fa));
    c.check("B's landed row names the retention and lists the modified tracked file", !!fb && fb.unverified === false && fb.files.includes("feature-b.txt"), JSON.stringify(fb));
    c.eq("A's and B's branch refs are kept", [git(f.repo, "branch", "--list", a.branch) !== "", git(f.repo, "branch", "--list", b.branch) !== ""], [true, true]);
    c.eq("the merge stands: main carries the committed work and neither uncommitted change", [onMain(f.repo, "feature-a.txt"), onMain(f.repo, "scratch-untracked.txt"), /tracked edit/.test(git(f.repo, "show", "HEAD:feature-b.txt"))], [true, false, false]);
    c.eq("A's card left review and a merge_done event names its worker", [(await c.api.get(`/api/tasks/${a.task.id}`)).json.columnKey, (await forWorker(c, f.mgr, "merge_done", a)).length > 0], ["done", true]);
    c.eq("it is not confused with the tip-moved signal", [row(a)?.branchAdvancedDuringGate, row(b)?.branchAdvancedDuringGate], [undefined, undefined]);
  }),

  S("merge-batch-of-one-already-landed-branch-finishes-through-the-fallback-without-a-new-commit-or-a-gate", "a merge_batch naming one branch whose work main already carries routes it to the per-branch fallback as started, adds no commit and runs no gate, files exactly one merge_done and moves the card to done, and naming it again changes nothing", ["merge_batch (already landed)"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const w = await doneWorker(c, f.mgr, { "feat-mbfi.txt": "mbfi\n" }, "feat: MBFI-TASK");
    git(f.repo, "merge", "--squash", w.branch);
    git(f.repo, "commit", "-q", "-m", "feat: MBFI-TASK", "-m", `Loom-Worker-Branch: ${w.branch}`);
    const head = git(f.repo, "rev-parse", "HEAD");
    const r1 = (await f.mgr.orch.callSettled("merge_batch", { workerSessionIds: [w.id] })).data;
    dbg("batch one", r1);
    c.eq("(batch) nothing was eligible to batch, so the branch went to the per-branch fallback", [r1.ok, r1.reason], [false, "nothing eligible to batch"]);
    const fb = (r1.fallback ?? []).find((x) => x.workerSessionId === w.id);
    c.check("(batch) the fallback candidate's own confirm started", !!fb && fb.started === true, JSON.stringify(r1.fallback));
    c.eq("(batch) main gained no commit and no gate ran", [git(f.repo, "rev-parse", "HEAD"), f.gate.ran()], [head, false]);
    c.eq("(batch) exactly one merge_done event is filed", (await forWorker(c, f.mgr, "merge_done", w)).length, 1);
    c.eq("(batch) the card moved to done", (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey, "done");
    const r2 = (await f.mgr.orch.callSettled("merge_batch", { workerSessionIds: [w.id] })).data;
    dbg("batch two", r2);
    c.eq("(re-confirm) main still gained no commit", git(f.repo, "rev-parse", "HEAD"), head);
    c.eq("(re-confirm) the merge_done count stays at one and the card stays done", [(await forWorker(c, f.mgr, "merge_done", w)).length, (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey], [1, "done"]);
  }),

  S("merge-confirm-refuses-a-shallow-canonical-repo-before-the-gate-and-lands-on-a-full-clone", "a confirm on a project whose repo is a depth-limited clone refuses before the gate with a shallow reason that names git fetch --unshallow and changes nothing, while the same confirm on a full clone lands", ["worker_merge_confirm (shallow repo)"], async (c) => {
    const sh = await cloneFixture(c, shallowRepo(c, 1));
    c.eq("setup: the clone is shallow", git(sh.repo, "rev-parse", "--is-shallow-repository"), "true");
    const w = await doneWorker(c, sh.mgr, { "solo.txt": "solo\n" });
    const head = git(sh.repo, "rev-parse", "HEAD");
    const r = await confirm(sh.mgr, w);
    dbg("solo shallow", r);
    c.eq("(SOLO) the confirm is refused and flagged canonicalRepoShallow", [r.merged, r.canonicalRepoShallow], [false, true]);
    c.check("(SOLO) the reason names the shallow state and git fetch --unshallow", /shallow/i.test(r.reason ?? "") && /git fetch --unshallow/.test(r.reason ?? ""), r.reason);
    c.eq("(SOLO) the gate never ran", sh.gate.ran(), false);
    c.eq("(SOLO) main did not move and the feature never landed", [git(sh.repo, "rev-parse", "HEAD"), fs.existsSync(path.join(sh.repo, "solo.txt"))], [head, false]);
    c.eq("(SOLO) the worktree is retained and the card is still in review, not done", [fs.existsSync(w.worktreePath), (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey], [true, "review"]);

    const full = await cloneFixture(c, shallowRepo(c, 0));
    c.eq("setup: the control clone is not shallow", git(full.repo, "rev-parse", "--is-shallow-repository"), "false");
    const wf = await doneWorker(c, full.mgr, { "solook.txt": "ok\n" });
    const rf = await confirm(full.mgr, wf);
    c.eq("(SOLO-OK) a full clone lands normally and is not flagged", [rf.merged, rf.canonicalRepoShallow, full.gate.ran(), fs.existsSync(path.join(full.repo, "solook.txt"))], [true, undefined, true, true]);
  }),

  S("merge-batch-refuses-a-shallow-canonical-repo-before-assembly-and-lands-on-a-full-clone", "merge_batch on a depth-limited clone refuses before the gate with canonicalRepoShallow, no fallback attempt and nothing landed, while the same two-branch batch on a full clone lands both", ["merge_batch (shallow repo)"], async (c) => {
    const sh = await cloneFixture(c, shallowRepo(c, 1));
    const w1 = await doneWorker(c, sh.mgr, { "batcha.txt": "a\n" }, "feat(judge): change batcha");
    const w2 = await doneWorker(c, sh.mgr, { "batchb.txt": "b\n" }, "feat(judge): change batchb");
    const head = git(sh.repo, "rev-parse", "HEAD");
    const r = (await sh.mgr.orch.callSettled("merge_batch", { workerSessionIds: [w1.id, w2.id] })).data;
    dbg("batch shallow", r);
    c.eq("(BATCH) it refuses with ok:false and canonicalRepoShallow", [r.ok, r.canonicalRepoShallow], [false, true]);
    c.check("(BATCH) the reason names the shallow state and git fetch --unshallow", /shallow/i.test(r.reason ?? "") && /git fetch --unshallow/.test(r.reason ?? ""), r.reason);
    c.eq("(BATCH) the gate never ran", sh.gate.ran(), false);
    c.check("(BATCH) fallback and landed are both present and empty", Array.isArray(r.fallback) && r.fallback.length === 0 && Array.isArray(r.landed) && r.landed.length === 0, JSON.stringify(r));
    c.eq("(BATCH) main did not move", git(sh.repo, "rev-parse", "HEAD"), head);
    c.eq("(BATCH) neither branch carries a squash commit and neither card left review", [git(sh.repo, "log", "-1", "--format=%s", w1.branch), git(sh.repo, "log", "-1", "--format=%s", w2.branch), (await c.api.get(`/api/tasks/${w1.task.id}`)).json.columnKey, (await c.api.get(`/api/tasks/${w2.task.id}`)).json.columnKey], ["feat(judge): change batcha", "feat(judge): change batchb", "review", "review"]);

    const full = await cloneFixture(c, shallowRepo(c, 0));
    if (!canBatch(full.repo)) { c.skip("(BATCH-OK) the full-clone batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    const f1 = await doneWorker(c, full.mgr, { "batchoka.txt": "a\n" });
    const f2 = await doneWorker(c, full.mgr, { "batchokb.txt": "b\n" });
    const rf = (await full.mgr.orch.callSettled("merge_batch", { workerSessionIds: [f1.id, f2.id] })).data;
    c.eq("(BATCH-OK) a full clone lands both and is not flagged", [rf.ok, rf.canonicalRepoShallow, (rf.landed ?? []).length, full.gate.ran()], [true, undefined, 2, true]);
    c.eq("(BATCH-OK) both contents are on main", [fs.existsSync(path.join(full.repo, "batchoka.txt")), fs.existsSync(path.join(full.repo, "batchokb.txt"))], [true, true]);
  }),
];

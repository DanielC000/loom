// fs-git B1 round 4: a merge_batch candidate whose branch moved during the gate is retained and then held. The scripted gate (lib/fsgit.mjs scriptGate) commits to
// the candidate's own worktree while the batch gate runs. Windows-only on a host whose git lacks merge-tree --write-tree (git < 2.38).
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, events, fixture, git, gitOk, scriptGate, setCfg } from "../lib/fsgit.mjs";
import { batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 2500)); };
const onMain = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const batch = async (f, ...ws) => (await batchResultOfLanded(f.mgr.orch, ws.map((w) => w.id))).data;
const lateCommit = (wt, file) => [{ write: [path.join(wt, file).replaceAll("\\", "/"), "late\n"] }, { git: ["-C", wt, "add", file] }, { git: ["-C", wt, "commit", "-q", "-m", `feat(judge): ${file}`] }];

export default [
  S("merge-batch-holds-a-branch-that-moved-during-the-gate-until-a-real-confirm-lands-it", "a merge_batch candidate whose branch gained a commit while the batch gate ran lands only its gated work, keeps its branch, worktree, card and late commit and is flagged branchAdvancedDuringGate, while an unmoved sibling is finalized; a later batch reports it held without assembling or confirming it, even after it moved again, and only a real worker_merge_confirm lands the late commits", ["merge_batch", "worker_merge_confirm"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("raise the worker cap so five workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const sg = scriptGate(c);
    await sg.install(f.p);
    const a = await doneWorker(c, f.mgr, { "feature-a.txt": "a\n" });
    const b = await doneWorker(c, f.mgr, { "feature-b.txt": "b\n" });
    sg.plan([{ steps: lateCommit(a.worktreePath, "late-commit.txt") }, {}]);
    const r1 = await batch(f, a, b);
    dbg("first", r1);
    const row = (r, w) => (r.landed ?? []).find((l) => l.branch === w.branch);
    c.eq("(setup) the batch is ok and both landed", [r1.ok, !!row(r1, a), !!row(r1, b)], [true, true, true]);
    c.eq("(retain) main carries A's and B's gated work and not the late commit", [onMain(f.repo, "feature-a.txt"), onMain(f.repo, "feature-b.txt"), onMain(f.repo, "late-commit.txt")], [true, true, false]);
    c.eq("(retain) A's row carries branchAdvancedDuringGate and B's does not", [row(r1, a)?.branchAdvancedDuringGate?.phase, row(r1, b)?.branchAdvancedDuringGate], ["pre-stop", undefined]);
    c.eq("(retain) A's branch and worktree survive with the late commit, B's were finalized", [git(f.repo, "log", a.branch, "--format=%s").split("\n").includes("feat(judge): late-commit.txt"), fs.existsSync(path.join(a.worktreePath, "late-commit.txt")), git(f.repo, "branch", "--list", b.branch), fs.existsSync(b.worktreePath)], [true, true, "", false]);
    c.eq("(retain) A's card is not done and no merge_done names A, while B has one", [(await c.api.get(`/api/tasks/${a.task.id}`)).json.columnKey !== "done", (await events(c, f.mgr, "merge_done")).filter((e) => e.workerSessionId === a.id).length, (await events(c, f.mgr, "merge_done")).filter((e) => e.workerSessionId === b.id).length > 0], [true, 0, true]);
    const retained = async () => (await events(c, f.mgr, "batch_merge_branch_retained")).filter((e) => e.workerSessionId === a.id || e.detail?.workerSessionId === a.id);
    c.eq("(retain) exactly one batch_merge_branch_retained event names A, with its branch and both tips, and none names B", [(await retained()).length, (await retained())[0]?.detail?.branch, typeof (await retained())[0]?.detail?.assembledTip, typeof (await retained())[0]?.detail?.liveTip, (await events(c, f.mgr, "batch_merge_branch_retained")).some((e) => e.workerSessionId === b.id)], [1, a.branch, "string", "string", false]);

    c.commitIn(a.worktreePath, "late-commit-2.txt", "late 2\n", "feat(judge): late commit two");
    const d = await doneWorker(c, f.mgr, { "feature-d.txt": "d\n" });
    const e = await doneWorker(c, f.mgr, { "feature-e.txt": "e\n" });
    sg.plan([{}]);
    const r2 = await batch(f, a, d, e);
    dbg("refire", r2);
    const held = (r2.fallback ?? []).find((x) => x.workerSessionId === a.id);
    c.eq("(again) the re-fire lands D and E and not A", [!!row(r2, d), !!row(r2, e), !!row(r2, a)], [true, true, false]);
    c.check("(again) A is reported held, not started, its reason naming worker_merge and that its commits were never gated", !!held && held.started === false && /worker_merge/.test(held.reason) && /were never gated/.test(held.reason), JSON.stringify(r2.fallback));
    c.eq("(again) neither late commit reached main and A's branch carries both", [onMain(f.repo, "late-commit.txt"), onMain(f.repo, "late-commit-2.txt"), git(f.repo, "log", a.branch, "--format=%s").split("\n").filter((s) => /late[- ]commit/.test(s)).length], [false, false, 2]);
    c.eq("(again) A was never solo-confirmed and no second retain event was filed", [(await c.api.get(`/api/tasks/${a.task.id}`)).json.columnKey !== "done", (await retained()).length], [true, 1]);

    const land = await confirm(f.mgr, a);
    dbg("confirm", land);
    c.eq("(release) a real worker_merge_confirm lands A's late commits", [land.merged, onMain(f.repo, "late-commit.txt"), onMain(f.repo, "late-commit-2.txt")], [true, true, true]);
  }),
];

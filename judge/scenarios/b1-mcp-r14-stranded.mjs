// B1 MCP round 14: work committed on a branch the worker made for itself is reviewed with a warning and refused at the confirm, while a worker on its assigned branch reviews and lands unchanged (TS test merge-stranded-backstop).
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, events, fixture, git, gitOk } from "../lib/fsgit.mjs";

const SELF = "self-made-branch";
const branchExists = (repo, branch) => gitOk(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
const forWorker = async (c, f, kind, w) => (await events(c, f.mgr, kind)).filter((e) => e.workerSessionId === w.id || e.detail?.workerSessionId === w.id);
const column = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey;

export default [
  S("mcp-a-worker-that-committed-to-a-branch-of-its-own-is-warned-at-review-and-refused-at-confirm-while-a-normal-worker-lands", "worker_merge names the branch the work is stranded on, its tip and its commit count in one warning and shows an empty diff, worker_merge_confirm refuses the empty merge with a reason naming that branch and a stranded merge_rejected event, leaving main, the assigned branch and the card untouched, and a worker on its assigned branch is reviewed without a warning and lands as one commit", ["worker_merge", "worker_merge_confirm"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const w = await c.worker(f.mgr, { title: "feat(judge): stranded worker" });
    await c.idle(w.id);
    git(w.worktreePath, "checkout", "-q", "-b", SELF);
    c.commitIn(w.worktreePath, "stranded.txt", "stranded worker change\n", "feat(judge): stranded work");
    const tip = git(w.worktreePath, "rev-parse", "--short=7", "HEAD");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });

    const review = (await f.mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    const warning = `STRANDED WORK: worker committed to '${SELF}' (tip ${tip}, 1 commit(s) ahead) instead of its assigned branch '${w.branch}', which is empty. Confirming would merge nothing and LOSE that work. Re-point '${w.branch}' to ${tip} (or cherry-pick it) before confirming.`;
    c.eq("(1) the review's warning is exactly the stranded-work warning naming the branch, its tip and its one commit", review.warning, warning);
    c.eq("(1) the review shows an empty diff, since the assigned branch is zero ahead", review.filesChanged, 0);

    const mainBefore = git(f.repo, "rev-parse", "HEAD");
    const r = await confirm(f.mgr, w);
    c.eq("(2) the confirm is refused with the reason naming the branch, its tip and the empty assigned branch, whole", [r.merged, r.reason], [false, `stranded work on '${SELF}' (tip ${tip}); assigned branch '${w.branch}' is empty — re-point or cherry-pick before merging`]);
    c.eq("(2) main did not move and no empty merge was committed", [git(f.repo, "rev-parse", "HEAD"), fs.existsSync(path.join(f.repo, "stranded.txt"))], [mainBefore, false]);
    c.eq("(2) the assigned branch is kept and the card is not done", [branchExists(f.repo, w.branch), await column(c, w)], [true, "review"]);
    c.eq("(2) no merge_done was recorded and one stranded merge_rejected names the branch and the tip", [(await forWorker(c, f, "merge_done", w)).length, (await forWorker(c, f, "merge_rejected", w)).map((e) => [e.detail?.reason, e.detail?.strandedBranch, e.detail?.strandedCommit])], [0, [["stranded", SELF, tip]]]);

    const n = await doneWorker(c, f.mgr, { "normal.txt": "normal worker change\n" }, "feat(judge): normal worker");
    const normal = (await f.mgr.orch.call("worker_merge", { workerSessionId: n.id, fullDiff: true })).data;
    c.eq("(3) a worker on its assigned branch is reviewed with no warning", normal.warning, undefined);
    c.eq("(3) its review shows the one real file", [normal.filesChanged, typeof normal.patch === "string" && normal.patch.includes("normal.txt")], [1, true]);
    const headBefore = git(f.repo, "rev-parse", "HEAD");
    const rn = await confirm(f.mgr, n);
    c.eq("(3) it lands", rn.merged, true);
    c.eq("(3) its file is on main as exactly one non-merge commit", [fs.existsSync(path.join(f.repo, "normal.txt")), git(f.repo, "rev-list", "--count", `${headBefore}..HEAD`), git(f.repo, "rev-list", "--parents", "-n", "1", "HEAD").split(/\s+/).length], [true, "1", 2]);
    c.eq("(3) its branch is deleted and its card is done", [branchExists(f.repo, n.branch), await column(c, n)], [false, "done"]);
    c.eq("(3) merge_done was recorded once for it", (await forWorker(c, f, "merge_done", n)).length, 1);
  }),
];

// fs-git B1 round 41: the boot's own-row cleanup-only path (TS test pass-a-own-row-cleanup-deletes-branch).
// The TS test calls reconcileOrchestrationOnBoot in process with a hand-inserted merge_request and merge_done pair and a real, removable worktree. Here the landing is a REAL solo confirm (its merge_done is the daemon's own; a solo confirm files no merge_request event of its own that a worker-scoped read finds), and the daemon is restarted.
// A confirm removes the worktree and deletes the branch itself, so the state the boot's cleanup-only path exists for (a finalized worker whose worktree and branch are still there) is PLANTED: the branch is cut again at the worker's old tip and checked out in a worktree at the old path, with git.
// The counts the TS test reads (mergesFinished L76, mergesFailed L77) are returned to index.ts and printed in one log line only (judge/runs/fsgit-r41/no-route-greps.txt, grep 1): not asserted. The observable beside them is the merge_done count (L74), which a finalize the boot ran again would raise.
import fs from "node:fs";
import { own } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { confirm, doneWorker, fixture, forWorker, git } from "../lib/fsgit.mjs";

const columnOf = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json?.columnKey;

export default [
  own("boot-removes-the-worktree-and-deletes-the-branch-of-a-worker-whose-landing-is-already-recorded-when-nothing-retains-them", "after a restart, a clean worktree and branch left behind by a worker whose solo landing is recorded are removed and deleted, without a second merge_done or a retirement", ["worker_merge"], async (c) => {
    const { repo, mgr } = await fixture(c);
    const w = await doneWorker(c, mgr, { "feat.txt": "landed work\n" }, "feat(judge): own row cleanup only");
    const tip = git(repo, "rev-parse", w.branch);
    c.eq("setup: the solo landing merges", (await confirm(mgr, w)).merged, true);
    await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.processState ?? "exited") === "exited", { what: `worker ${w.id} exited` });
    c.eq("setup: the confirm itself removed the worktree and deleted the branch", [fs.existsSync(w.worktreePath), git(repo, "branch", "--list", w.branch)], [false, ""]);
    const counts = async () => [(await forWorker(c, mgr, "merge_done", w)).length, (await forWorker(c, mgr, "worker_retired", w)).length];
    const before = await counts();
    c.eq("setup: the landing filed one merge_done", before[0], 1);
    git(repo, "worktree", "add", "-q", "-b", w.branch, w.worktreePath, tip);
    c.eq("setup (PLANTED): the worktree is checked out again at the old path and the branch stands at the worker's old tip, nothing dirty", [fs.existsSync(w.worktreePath), git(repo, "rev-parse", w.branch), git(w.worktreePath, "status", "--porcelain")], [true, tip, ""]);
    await c.daemon.restart();
    try {
      await waitFor(async () => !fs.existsSync(w.worktreePath) && git(repo, "branch", "--list", w.branch) === "", { what: "the boot's cleanup of the planted worktree and branch", timeoutMs: 60000 });
    } catch { /* the checks that follow fail by assertion */ }
    c.eq("the worktree directory is removed", fs.existsSync(w.worktreePath), false);
    c.eq("the branch is deleted", git(repo, "branch", "--list", w.branch), "");
    c.eq("the merge_done and worker_retired counts are unchanged: no second finalize and no retirement", await counts(), before);
    c.eq("the card stays done", await columnOf(c, w), "done");
  }),
];

// fs-git B1 round 29: the boot-time orphan-landed sweep scans the mainline branch, not whatever the canonical checkout sits on (TS test boot-reconcile-orphan-sweep-watermark-branch-pin, case A and its control B).
// ANCHOR (docs/cutover-notes.md, "the boot-sweep scenarios' anchor"): there is no REST or event "reconcile complete" signal, so the absence reads below depend on pass A walking sessions ORDER BY last_activity DESC, one at a time.
// The TS test calls reconcileOrchestrationOnBoot in process. Here the daemon is restarted. Both landings are made by hand in the canonical repository (PLANTED: a squash commit carrying the worker-branch trailer), one on the mainline branch and one on a stray branch the checkout is diverted to.
import fs from "node:fs";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { doneWorker, forWorker, git, landByHand, trustedFixture } from "../lib/fsgit.mjs";

const columnOf = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey;

export default [
  S("boot-sweep-finalizes-a-worker-landed-on-the-mainline-branch-and-keeps-one-landed-only-on-the-branch-the-checkout-was-diverted-to", "after a restart, a worker whose trailer commit is on the mainline branch is finalized, while one whose trailer commit is only on a stray branch the canonical checkout sits on keeps its worktree and card and has no merge done event", ["worker_merge"], async (c) => {
    const f = await trustedFixture(c);
    const w = await doneWorker(c, f.mgr, { "stray-only.txt": "work\n" }, "feat(judge): stray landed");
    const k = await doneWorker(c, f.mgr, { "mainline.txt": "work\n" }, "feat(judge): mainline landed");
    landByHand(f.repo, k.branch, "feat(judge): mainline landed by hand");
    const mainTip = git(f.repo, "rev-parse", f.main);
    git(f.repo, "checkout", "-q", "-b", "stray-r29");
    const strayTip = landByHand(f.repo, w.branch, "feat(judge): stray landed by hand");
    c.eq("setup (PLANTED): the stray trailer commit is on the stray branch only, and the checkout is on the stray branch", [git(f.repo, "log", f.main, `--grep=Loom-Worker-Branch: ${w.branch}`, "--format=%H"), git(f.repo, "log", "stray-r29", `--grep=Loom-Worker-Branch: ${w.branch}`, "--format=%H"), f.head()], ["", strayTip, "stray-r29"]);
    // Pass A walks sessions ORDER BY last_activity DESC and one at a time (reference db.ts:7874-7878, service.ts:31712): stopping k first and w last makes w the first visited, so k's merge_done anchors the w reads below.
    for (const x of [k, w]) {
      const stopped = await f.mgr.orch.call("worker_stop", { workerSessionId: x.id });
      if (stopped.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stopped.data)}`);
      await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((s) => s.id === x.id)?.processState ?? "exited") === "exited", { what: `worker ${x.id} exited` });
    }
    await c.daemon.restart();
    await waitFor(async () => (await forWorker(c, f.mgr, "merge_done", k)).length > 0, { what: "the boot sweep's merge_done for the mainline-landed worker", timeoutMs: 60000 });
    c.eq("the mainline-landed worker was finalized: one merge done event, its card done, its worktree and branch gone", [(await forWorker(c, f.mgr, "merge_done", k)).length, await columnOf(c, k), fs.existsSync(k.worktreePath), git(f.repo, "branch", "--list", k.branch)], [1, "done", false, ""]);
    c.eq("the stray-landed worker was not: no merge done event, its card not done, its worktree and branch kept", [(await forWorker(c, f.mgr, "merge_done", w)).length, (await columnOf(c, w)) === "done", fs.existsSync(w.worktreePath), git(f.repo, "branch", "--list", w.branch) !== ""], [0, false, true, true]);
    c.eq("the mainline branch did not move", git(f.repo, "rev-parse", f.main), mainTip);
  }),
];

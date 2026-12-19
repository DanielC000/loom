// DB B1 round 21: the boot sweep sees a finalize it did itself when it reaches the next row of the same card (TS test reconcile-pass-a-task-map-live-update).
// The TS test seeds two exited worker rows of one card by hand and calls reconcileOrchestrationOnBoot in process. Here both rows are real workers of one card: the stale sibling is spawned and stopped first, the second worker is spawned on the same card afterwards, reports done and is stopped, so the sweep (newest activity first, reference db.ts:7893-7898) visits the second worker first and its sibling next.
// PLANTED while the daemon is down: the sibling's stored repo key (a repository the project never registered), a branch and a worktree path of its own that were never created (nothing is removed), and the hand landings of the second worker's and of an anchor worker's branches.
// The anchor of the absence read: the anchor worker belongs to another project and has the oldest activity, so its merge_done proves the sweep got past the stale sibling.
import fs from "node:fs";
import { own } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { rebootManager } from "../lib/legacy-db.mjs";
import { doneWorker, forWorker, landByHand, trustedFixture } from "../lib/fsgit.mjs";
import { metaOf } from "../lib/mainline.mjs";

const STALE_KEY = "stale-repo-not-registered";

export default [
  own("db-boot-sweep-skips-a-sibling-row-of-a-card-the-sweep-just-finalized-and-records-no-wedge-for-its-unregistered-repo", "after the sweep finalizes a card's second worker, that card's stale sibling worker (no merge request, no worktree, an unregistered repo key) is skipped and no merge-reconcile wedge is recorded for it", ["daemon boot (orphan sweep)"], async (c) => {
    const stopped = async (mgr, w) => {
      const r = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
      if (r.isError) throw new Error(`worker_stop failed: ${JSON.stringify(r.data)}`);
      await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((s) => s.id === w.id)?.processState ?? "exited") === "exited", { what: `worker ${w.id} exited` });
    };
    const anchor = await trustedFixture(c);
    const k = await doneWorker(c, anchor.mgr, { "anchor-1.txt": "1\n" }, "feat(judge): anchor one");
    await stopped(anchor.mgr, k);
    const subject = await trustedFixture(c);
    const sibling = await c.worker(subject.mgr, { title: "feat(judge): the card" });
    await c.idle(sibling.id);
    await stopped(subject.mgr, sibling);
    const agent = await c.agent(subject.p.id, c.uniq("w"));
    const spawn = await subject.mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: sibling.task.id, kickoffPrompt: "judge kickoff" });
    c.check("(setup) a second worker is spawned on the same card", !spawn.isError && !!spawn.data?.workerSessionId, JSON.stringify(spawn.data).slice(0, 200));
    const { workerSessionId: id, worktreePath, branch } = spawn.data;
    await waitFor(() => c.bootOf(id), { what: `worker ${id} engine boot` });
    await c.idle(id);
    c.commitIn(worktreePath, "second.txt", "second\n", "feat(judge): the card, second worker");
    const m = c.mcp({ id, boot: () => c.bootOf(id) }, "loom-orchestration");
    await m.init();
    await m.call("worker_report", { status: "done", summary: "s" });
    const second = { id, branch };
    await stopped(subject.mgr, second);
    const staleBranch = "loom/stale-sibling-r21";
    const staleWorktree = `${worktreePath}-stale-sibling`;

    await rebootManager(c, anchor.mgr, (db) => {
      landByHand(anchor.repo, k.branch, "feat(judge): anchor one landed by hand");
      landByHand(subject.repo, branch, "feat(judge): the card landed by hand");
      db.prepare("UPDATE sessions SET repo_key = ?, branch = ?, worktree_path = ? WHERE id = ?").run(STALE_KEY, staleBranch, staleWorktree, sibling.id);
      const row = db.prepare("SELECT repo_key AS repoKey, branch, worktree_path AS wt FROM sessions WHERE id = ?").get(sibling.id);
      c.eq("(setup, PLANTED) the sibling has an unregistered repo key and a branch and worktree of its own that the repository never had", [row?.repoKey, row?.branch, row?.wt, fs.existsSync(staleWorktree)], [STALE_KEY, staleBranch, staleWorktree, false]);
    });
    try { await waitFor(async () => (await forWorker(c, anchor.mgr, "merge_done", k)).length > 0, { what: "the boot's merge_done for the anchor worker", timeoutMs: 60000 }); } catch { /* read by the check below */ }
    c.eq("(S setup) the sweep finalized its anchor worker, after both workers of the card were visited", (await forWorker(c, anchor.mgr, "merge_done", k)).length, 1);

    const wedged = () => { const v = metaOf(c, "merge_reconcile_wedged"); return v === null ? [] : JSON.parse(v); };
    c.eq("the card's second worker was finalized by the sweep and the card left its working column", [(await forWorker(c, subject.mgr, "merge_done", second)).length, (await c.api.get(`/api/tasks/${sibling.task.id}`)).json.columnKey], [1, "done"]);
    c.eq("the stale sibling was skipped: no merge was finished for it and no merge-reconcile wedge names it or its project", [(await forWorker(c, subject.mgr, "merge_done", sibling)).length, wedged().filter((e) => e.sessionId === sibling.id || e.projectId === subject.p.id)], [0, []]);
  }),
];

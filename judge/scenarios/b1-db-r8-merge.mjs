// B1 DB round 8, the merge_done event of a landing is filed once however often it is confirmed again (TS test merge-done-replay-dedup).
import { confirm, doneWorker, events, fixture, git } from "../lib/fsgit.mjs";
import { own } from "../lib/runner.mjs";
import { batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const mergeDone = async (c, mgr, w) => (await events(c, mgr, "merge_done")).filter((e) => e.workerSessionId === w.id);

export default [
  own("db-a-a-landed-worker-confirmed-again-files-no-second-merge-done", "a worker landed by worker_merge_confirm has exactly one merge_done event, and confirming it again, plainly after a daemon restart and then with forceRemoveWorktree, answers already merged and files no second one", ["worker_merge_confirm", "GET /api/orchestration/events"], async (c) => {
    const { mgr } = await fixture(c);
    const w = await doneWorker(c, mgr, { "feat.txt": "work\n" }, "feat(judge): landed once");
    const first = await confirm(mgr, w);
    c.eq("(setup) the first confirm lands the worker", first.merged, true);
    const one = await mergeDone(c, mgr, w);
    c.eq("the landing files one merge_done event naming the worker's task", [one.length, one[0]?.taskId], [1, w.task.id]);

    const boots = c.bootCount(mgr.sess.id);
    await c.daemon.crashAndRestart();
    await c.bootAfter(mgr.sess.id, boots, { timeoutMs: 60000 });
    const resumed = { ...mgr, orch: c.mcp({ id: mgr.sess.id, boot: () => c.bootOf(mgr.sess.id) }, "loom-orchestration") };
    await resumed.orch.init();
    const plain = await confirm(resumed, w);
    c.eq("a plain confirm after a daemon restart, which clears the settled verdict, answers already merged", [plain.merged, plain.emptyKind], [true, "ALREADY_MERGED"]);
    c.eq("and the restarted plain confirm files no second merge_done event", (await mergeDone(c, resumed, w)).length, 1);

    const forced = (await resumed.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id, forceRemoveWorktree: true })).data;
    c.eq("a further confirm with forceRemoveWorktree, which defeats the settled verdict, answers already merged", [forced.merged, forced.emptyKind], [true, "ALREADY_MERGED"]);
    c.eq("and the forced confirm files no second merge_done event", (await mergeDone(c, resumed, w)).length, 1);
  }),

  own("db-a-a-batch-landing-files-one-merge-done-per-worker-and-confirming-a-landed-one-again-adds-none", "workers landed together by merge_batch each have exactly one merge_done event naming the landed commit, and confirming one of them again answers already merged and adds none", ["merge_batch", "worker_merge_confirm", "GET /api/orchestration/events"], async (c) => {
    const { repo, mgr } = await fixture(c);
    try { git(repo, "merge-tree", "--write-tree", "HEAD", "HEAD"); } catch {
      c.skip("the multi-branch merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)");
      return;
    }
    const a = await doneWorker(c, mgr, { "a.txt": "a\n" }, "feat(judge): batch A");
    const b = await doneWorker(c, mgr, { "b.txt": "b\n" }, "feat(judge): batch B");
    const batch = (await batchResultOfLanded(mgr.orch, [a.id, b.id])).data;
    c.eq("(setup) both workers land in the batch", (batch.landed ?? []).map((l) => l.workerSessionId).sort(), [a.id, b.id].sort());
    const landed = (id) => (batch.landed ?? []).find((l) => l.workerSessionId === id)?.sha;
    const evA = await mergeDone(c, mgr, a);
    const evB = await mergeDone(c, mgr, b);
    c.eq("each landed worker has one merge_done event", [evA.length, evB.length], [1, 1]);
    c.eq("each event names the commit the batch landed for that worker", [evA[0]?.detail?.mergedSha, evB[0]?.detail?.mergedSha], [landed(a.id), landed(b.id)]);
    const again = await confirm(mgr, a);
    c.eq("confirming one of them again answers already merged", [again.merged, again.emptyKind], [true, "ALREADY_MERGED"]);
    c.eq("and adds no merge_done event for either", [(await mergeDone(c, mgr, a)).length, (await mergeDone(c, mgr, b)).length], [1, 1]);
  }),
];

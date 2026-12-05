// B1 DB round 7, the boot's merge reconciliation (TS tests boot-reconcile-manual-move, merge-done-crash-recovery): a landed merge whose branch and worktree are
// already gone gets its missing merge_done at the next boot, a merge that landed while the daemon was down is finished once by a later boot, and no boot repeats
// a merge_done or moves a card the manager had put elsewhere. A one-off diagnostic run read the landed merge's card still in review, with its branch and no
// merge_done, 30 s after the first boot filed its own merge_done; this scenario does not pin that, it reads the finishing after the second boot.
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const eventsOf = async (c, kinds) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json;
const taskOf = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;

/** A manager's worker with one commit in its worktree and a merge request filed for it. */
async function reviewed(c, mgr, title, file) {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  c.commitIn(w.worktreePath, file, `${file}\n`, title);
  await (await w.mcp()).call("worker_report", { status: "done", summary: "done" });
  const review = (await mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
  c.check(`(setup) ${title}: the merge request is filed`, !review.error, JSON.stringify(review).slice(0, 200));
  return w;
}

export default [
  own("db-a-boot-finishes-a-landed-merge-and-resolves-a-dangling-request-once-and-never-undoes-a-manual-move", "a daemon booted after a merge request's branch and worktree are gone and its card is done files one reconciling merge_done for it while a request whose card is not done gets none, a later boot finishes a squash that landed with the worker's branch trailer once (card done, worktree and branch removed, one merge_done), and a still later boot neither repeats a merge_done nor moves a card the manager put into another lane, which can then be dispatched again", ["daemon boot reconciliation", "GET /api/orchestration/events", "POST /api/tasks/:id", "worker_spawn"], async (c) => {
    const p = await c.project(c.uniq("br"), { config: { orchestration: { maxConcurrentWorkers: 6 } } });
    const mgr = await c.manager(p);
    const repo = p.repoPath;
    const wM = await reviewed(c, mgr, "feat(judge): landed while down", "landed.txt");
    const wC = await reviewed(c, mgr, "feat(judge): landed and cleaned up", "cleaned.txt");
    const wP = await reviewed(c, mgr, "feat(judge): still pending", "pending.txt");
    const wQ = await reviewed(c, mgr, "feat(judge): pending until the last boot", "last.txt");
    for (const w of [wM, wC, wP, wQ]) c.check(`(setup) ${w.task.title}: the worker is stopped`, (await mgr.orch.call("worker_stop", { workerSessionId: w.id })).data.stopped === true);
    c.eq("(setup) each card is in the review lane", await Promise.all([wM, wC, wP, wQ].map(async (w) => (await taskOf(c, w.task.id)).columnKey)), ["review", "review", "review", "review"]);

    git(repo, "merge", "--squash", wM.branch);
    git(repo, "commit", "-q", "-m", wM.task.title, "-m", `Loom-Worker-Branch: ${wM.branch}`);
    git(repo, "merge", "--squash", wC.branch);
    git(repo, "commit", "-q", "-m", wC.task.title);
    git(repo, "worktree", "remove", "--force", wC.worktreePath);
    git(repo, "branch", "-D", wC.branch);
    c.status("(setup) the cleaned-up worker's card is moved to done", await c.api.post(`/api/tasks/${wC.task.id}`, { columnKey: "done" }), 200);
    c.eq("(setup) the cleaned-up worker's branch is gone and the other landed branch still exists", [git(repo, "branch", "--list", wC.branch), git(repo, "branch", "--list", wM.branch) !== ""], ["", true]);

    const mergeDone = async (id) => (await eventsOf(c, "merge_done")).filter((e) => e.workerSessionId === id);
    const requestOpen = async (id) => { const ev = (await eventsOf(c, "merge_request,merge_done,merge_rejected")).filter((e) => e.workerSessionId === id); return ev.some((e) => e.kind === "merge_request") && !ev.some((e) => e.kind !== "merge_request"); };
    c.eq("(L126 control) before any boot every filed merge request is still open", await Promise.all([wM, wC, wP, wQ].map((w) => requestOpen(w.id))), [true, true, true, true]);
    const boot = async (edit, anchor) => {
      const before = c.bootCount(mgr.sess.id);
      await c.daemon.killEditStart(edit);
      await c.bootAfter(mgr.sess.id, before, { timeoutMs: 60000 });
      await waitFor(async () => (await mergeDone(anchor.id)).length > 0 ? true : null, { what: "the boot's reconciliation reached the anchor", timeoutMs: 60000 }).catch(() => null);
    };

    await boot(() => {}, wC);
    const crash = await mergeDone(wC.id);
    c.eq("the request whose branch and worktree were already gone gets exactly one merge_done, flagged as reconciled", [crash.length, crash[0]?.detail?.reconciled], [1, true]);
    c.eq("the request whose card is not done gets none and its card is untouched", [(await mergeDone(wP.id)).length, (await taskOf(c, wP.task.id)).columnKey], [0, "review"]);

    await boot((db) => { db.prepare("UPDATE tasks SET column_key = 'done' WHERE id = ?").run(wP.task.id); }, wP);
    c.eq("(anchor) a request whose card is done is resolved by this boot", [(await mergeDone(wP.id)).length, (await mergeDone(wP.id))[0]?.detail?.reconciled], [1, true]);
    c.eq("(L126) after the second boot the requests whose cards are done are closed and the one whose card is still in review stays open", await Promise.all([wC, wP, wQ].map((w) => requestOpen(w.id))), [false, false, true]);
    const done = await mergeDone(wM.id);
    c.eq("the merge that landed while the daemon was down is finished once: card done, worktree and branch gone, one merge_done", [(await taskOf(c, wM.task.id)).columnKey, git(repo, "branch", "--list", wM.branch), done.length], ["done", "", 1]);

    c.status("the manager moves the finished card into the waiting lane", await c.api.post(`/api/tasks/${wM.task.id}`, { columnKey: "waiting" }), 200);
    await boot((db) => { db.prepare("UPDATE tasks SET column_key = 'done' WHERE id = ?").run(wQ.task.id); }, wQ);
    c.eq("(anchor) the last boot resolved its own request", (await mergeDone(wQ.id)).length, 1);
    c.eq("the later boot left the card where the manager put it", (await taskOf(c, wM.task.id)).columnKey, "waiting");
    c.eq("and filed no second merge_done for either finished merge", [(await mergeDone(wM.id)).length, (await mergeDone(wC.id)).length], [1, 1]);

    await waitFor(() => { const b = c.bootOf(mgr.sess.id); return b && Object.values(b.mcpServers).every((u) => u.includes(`:${c.daemon.port}/`)) ? b : null; }, { what: "manager engine boot on the new port", timeoutMs: 60000 });
    mgr.orch = c.mcp(mgr.sess, "loom-orchestration");
    await mgr.orch.init();
    const again = (await mgr.orch.call("worker_spawn", { agentId: wM.agent.id, taskId: wM.task.id, kickoffPrompt: "GO AGAIN" })).data;
    c.check("the card can be dispatched again, it is not refused as already done", typeof again.workerSessionId === "string", JSON.stringify(again).slice(0, 300));
    c.eq("and the dispatch moves it back into the active lane", (await taskOf(c, wM.task.id)).columnKey, "in_progress");
    if (again.workerSessionId) { await waitFor(() => c.bootOf(again.workerSessionId), { what: "the new worker's engine boot" }); await mgr.orch.call("worker_stop", { workerSessionId: again.workerSessionId }); }
  }),
];

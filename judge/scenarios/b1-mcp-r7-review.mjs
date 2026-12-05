// B1 MCP round 7: a taskless review spawn and its reviewBaseSha (TS test review-spawn-nochanges).
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";

const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

export default [
  S("mcp-review-spawn-is-taskless-forks-from-the-reviewed-tip-and-may-report-no-changes-only-while-it-authored-nothing", "a review spawn of a task or of a worker session is taskless, takes its own branch cut at the reviewed branch's tip with that tip as its base and leaves the reviewed card and its worker alone; a reviewer that authored nothing reports no changes and retires, one that committed is refused with the count of commits ahead of the reviewed tip and told never to merge; a tasked spawn that reviews its own task reuses the author's branch and has no base", ["worker_spawn (reviewOf*)", "worker_report"], async (c) => {
    const p = await c.project(c.uniq("rev"), { config: { orchestration: { maxConcurrentWorkers: 8 } } });
    const mgr = await c.manager(p);
    const author = await c.worker(mgr, { title: "feat(judge): reviewed work" });
    await c.idle(author.id);
    c.commitIn(author.worktreePath, "reviewed.txt", "reviewed\n", "feat(judge): reviewed work");
    const reviewedTip = git(author.worktreePath, "rev-parse", "HEAD");
    const card = async () => (await c.api.get(`/api/projects/${p.id}/tasks`)).json.find((t) => t.id === author.task.id);
    const columnBefore = (await card())?.columnKey;
    c.check("(setup) the reviewed card is on the board in a column", typeof columnBefore === "string", String(columnBefore));

    const reviewer = async (tag, args) => {
      const spawn = await mgr.orch.call("worker_spawn", { agentId: author.agent.id, kickoffPrompt: `REVIEW_${tag}`, ...args });
      if (spawn.isError || !spawn.data?.workerSessionId) throw new Error(`review spawn ${tag} failed: ${JSON.stringify(spawn.data)}`);
      const id = spawn.data.workerSessionId;
      await c.idle(id);
      return { id, spawn: spawn.data, row: await c.sessionRow(id), mcp: async () => { const m = c.mcp({ id, boot: () => c.bootOf(id) }, "loom-orchestration"); await m.init(); return m; } };
    };

    const A = await reviewer("A", { reviewOfTaskId: author.task.id });
    c.eq("(1) a review of the task is taskless and stamps the reviewed tip as its base", [A.row?.taskId ?? null, A.row?.reviewBaseSha], [null, reviewedTip]);
    c.check("(1) it cut its own branch, not the author's", typeof A.row?.branch === "string" && A.row.branch !== author.branch && A.spawn.worktreePath !== author.worktreePath, JSON.stringify([A.row?.branch, author.branch]));
    c.eq("(2) the reviewed card did not move", (await card())?.columnKey, columnBefore);
    c.check("(2) the author's worker is still live", (await c.sessionRow(author.id))?.processState === "live", "");
    c.eq("(3) the reviewer's worktree starts at the reviewed tip", git(A.spawn.worktreePath, "rev-parse", "HEAD"), reviewedTip);

    const B = await reviewer("B", { reviewOfWorkerSessionId: author.id });
    c.eq("(4) a review of the worker session is taskless with the same base", [B.row?.taskId ?? null, B.row?.reviewBaseSha], [null, reviewedTip]);

    const quiet = await (await A.mcp()).call("worker_report", { status: "done", summary: "no findings", noChanges: true });
    c.eq("(5) a reviewer that authored nothing reports no changes and is not refused", [quiet.data.reported, quiet.data.refused ?? false], [true, false]);
    c.eq("(5) and its session is retired", quiet.data.autoRetired, true);

    c.commitIn(B.spawn.worktreePath, "review-note.txt", "an actual review-authored change\n", "docs(judge): review note");
    const loud = await (await B.mcp()).call("worker_report", { status: "done", summary: "no findings", noChanges: true });
    c.eq("(6) a reviewer that committed is refused despite no changes", [loud.data.reported, loud.data.refused], [false, true]);
    c.check("(6) the refusal counts one commit ahead of the reviewed tip, names it, and says never to merge", typeof loud.data.error === "string" && loud.data.error.includes("1 commit(s)") && loud.data.error.includes(reviewedTip) && /never be merged/i.test(loud.data.error), String(loud.data.error).slice(0, 400));
    c.check("(6) it does not send the reviewer hunting for uncommitted work", !/UNCOMMITTED/i.test(loud.data.error ?? ""), "");
    c.eq("(6) the refused reviewer stays live", (await c.sessionRow(B.id))?.processState, "live");
    const rejected = (await mgr.orch.call("events_search", { kind: ["worker_report_rejected"] })).data.events;
    c.eq("(6) the refusal is recorded once with one commit ahead", rejected.map((e) => [e.detail?.reason, e.detail?.aheadCount]), [["nochanges-with-commits", 1]]);

    await mgr.orch.call("worker_stop", { workerSessionId: B.id });
    const stopAuthor = await mgr.orch.call("worker_stop", { workerSessionId: author.id });
    c.check("(7) (setup) the author's worker is stopped", !stopAuthor.isError, JSON.stringify(stopAuthor.data));
    await waitFor(async () => { const live = await c.sessionRow(author.id); return live ? live.processState === "exited" : (await c.api.get(`/api/archived-sessions/${author.id}`)).status === 200; }, { what: "the author's own session exited" });
    const D = await reviewer("D", { taskId: author.task.id, reviewOfTaskId: author.task.id });
    c.check("(7) the tasked review is a new session, not the author's own reused", D.id !== author.id && D.spawn.reused === undefined, JSON.stringify([D.id, author.id, D.spawn.reused]));
    c.eq("(7) a tasked spawn that reviews its own task reuses the author's worktree and branch", [D.spawn.worktreePath, D.row?.branch], [author.worktreePath, author.branch]);
    c.eq("(7) and stamps no base, since its branch is the author's own", D.row?.reviewBaseSha ?? null, null);
    c.eq("(7) and still names the reviewed task", [D.row?.taskId, D.row?.reviewOfTaskId], [author.task.id, author.task.id]);
  }),
];

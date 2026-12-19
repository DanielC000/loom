// B1 REST round 6, the retained-worktree backlog (TS test worktree-retained-backlog): after a restart, GET /api/worktrees/retained names each stopped worker's worktree that still holds work, with why, and leaves out a clean one and a live worker's.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";
import { finishCards } from "../lib/fsgit.mjs";

export default [
  own("rest-retained-worktrees-lists-stopped-workers-that-hold-work-with-their-reason-and-excludes-a-clean-one", "after a restart, the retained-worktree list names a stopped worker's worktree that holds an unmerged commit, one that holds only an uncommitted file and one that holds both, each with its reason, commits ahead, branch, task, project and an age of zero days, leaves out a stopped worker whose worktree is clean, narrows to a project and is empty for another", ["GET /api/worktrees/retained"], async (c) => {
    const mgr = await c.manager();
    const stopped = async (title, edit) => {
      const w = await c.worker(mgr, { title });
      edit(w);
      c.eq(`(setup) ${title} is stopped`, (await mgr.orch.call("worker_stop", { workerSessionId: w.id })).isError ?? false, false);
      await finishCards(c, [w]);
      return w;
    };
    const commit = (w) => c.commitIn(w.worktreePath, "kept.txt", "unmerged work\n", "feat(judge): unmerged commit");
    const scratch = (w) => fs.writeFileSync(path.join(w.worktreePath, "scratch.txt"), "uncommitted\n");
    const committed = await stopped("feat(judge): retained committed", commit);
    const dirty = await stopped("feat(judge): retained dirty", scratch);
    const both = await stopped("feat(judge): retained both", (w) => { commit(w); scratch(w); });
    const clean = await stopped("feat(judge): retained clean", () => {});
    const other = await c.manager();

    await c.daemon.restart();
    await waitFor(async () => !fs.existsSync(clean.worktreePath) && (await c.api.get("/api/worktrees/retained")).json?.count >= 3, { what: "the boot's worktree pass has reclaimed the clean one and recorded the others", timeoutMs: 40000 });
    const all = (await c.api.get("/api/worktrees/retained")).json;
    const byId = Object.fromEntries((all.entries ?? []).map((e) => [e.sessionId, e]));
    const entry = (w, reason, commitsAhead) => ({ worktreePath: w.worktreePath, branch: w.branch, sessionId: w.id, taskId: w.task.id, projectId: mgr.p.id, projectName: mgr.p.name, reviewBaseSha: null, ageDays: 0, reason, commitsAhead });
    const shape = (e) => (e ? { ...e, lastActivityAt: typeof e.lastActivityAt } : e);
    const want = (w, reason, n) => ({ ...entry(w, reason, n), lastActivityAt: "string" });
    c.eq("(a) the committed worker's worktree is listed as unmerged commits, one ahead", shape(byId[committed.id]), want(committed, "unmerged-commits", 1));
    c.eq("(b) the uncommitted-only worker's worktree is listed as a dirty tree with none ahead", shape(byId[dirty.id]), want(dirty, "dirty-tree", 0));
    c.eq("(b2) the worker with both is listed as both, one ahead", shape(byId[both.id]), want(both, "both", 1));
    c.eq("(c) the clean worker's worktree is not listed, nor is any other", [all.entries.map((e) => e.sessionId).sort(), all.count], [[committed.id, dirty.id, both.id].sort(), 3]);
    c.eq("(c) the clean worker's worktree is gone from disk, the three kept ones are not", [clean.worktreePath, committed.worktreePath, dirty.worktreePath, both.worktreePath].map((p) => fs.existsSync(p)), [false, true, true, true]);
    const mine = (await c.api.get(`/api/worktrees/retained?projectId=${mgr.p.id}`)).json;
    c.eq("(d) a project filter keeps that project's three entries", [mine.count, mine.entries.map((e) => e.sessionId).sort()], [3, [committed.id, dirty.id, both.id].sort()]);
    const elsewhere = (await c.api.get(`/api/worktrees/retained?projectId=${other.p.id}`)).json;
    c.eq("(d) another project's filter is empty", elsewhere, { count: 0, entries: [] });
    c.eq("(d) an unknown project id is empty too, not an error", (await c.api.get("/api/worktrees/retained?projectId=no-such-project")).json, { count: 0, entries: [] });
    c.eq("(e) a second read, with no new boot, reports the same three entries", (await c.api.get("/api/worktrees/retained")).json, all);
    fs.rmSync(committed.worktreePath, { recursive: true, force: true });
    const afterRemoval = (await c.api.get("/api/worktrees/retained")).json;
    c.eq("(f) a worktree removed by hand drops out of the next read with no new boot, and the others stay", [afterRemoval.count, afterRemoval.entries.map((e) => e.sessionId).sort()], [2, [dirty.id, both.id].sort()]);
  }),
];

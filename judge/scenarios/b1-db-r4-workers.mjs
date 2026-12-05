// B1 DB round 4, worker spawns (TS test cut-base-sha-spawn): the cut base a worker records when it is spawned.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();
const row = async (c, id) => {
  const live = (await c.api.get("/api/sessions")).json.find((x) => x.id === id);
  if (live) return live;
  const r = await c.api.get(`/api/archived-sessions/${id}`);
  return r.json?.session ?? r.json;
};

export default [
  S("db-worker-spawn-records-the-cut-base-of-a-fresh-cut-and-carries-it-over-a-kept-branch", "a worker cut fresh records the repository's tip as its cut base, a respawn on the same task after the first worker made no commit recuts onto the advanced tip and records that, a respawn after the first worker committed keeps the branch and records the first worker's own cut base rather than the tip, and so does a respawn whose worktree directory was removed while the branch was kept", ["worker_spawn", "worker_stop", "GET /api/sessions"], async (c) => {
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    const tip = () => git(repo, "rev-parse", "HEAD");
    const advance = (name) => { fs.writeFileSync(path.join(repo, name), `${name}\n`); git(repo, "add", name); git(repo, "commit", "-q", "-m", `chore(judge): ${name}`); return tip(); };
    const spawnOn = async (task, label) => {
      const agent = await c.agent(mgr.p.id, c.uniq("w"));
      const s = await mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: task.id, kickoffPrompt: label });
      if (s.isError || !s.data?.workerSessionId) throw new Error(`worker_spawn failed: ${JSON.stringify(s.data)}`);
      await waitFor(() => c.bootOf(s.data.workerSessionId), { what: `worker ${s.data.workerSessionId} engine boot` });
      return { id: s.data.workerSessionId, worktreePath: s.data.worktreePath, branch: s.data.branch };
    };
    const retire = async (w) => {
      const r = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
      if (r.isError) throw new Error(`worker_stop failed: ${JSON.stringify(r.data)}`);
      await waitFor(async () => (await row(c, w.id))?.processState === "exited", { what: `worker ${w.id} exited` });
    };
    const newTask = async (title) => (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title, body: "judge body" })).json;

    const taskA = await newTask("feat(judge): task A");
    const c0 = tip();
    const a1 = await spawnOn(taskA, "GO");
    c.eq("a fresh cut records the repository's tip as its cut base, in the stored row too", [(await row(c, a1.id)).cutBaseSha], [c0]);

    await retire(a1);
    const c1 = advance("main-advance-1.txt");
    c.check("(setup) the repository's tip moved past the first cut", c1 !== c0, c1);
    const a2 = await spawnOn(taskA, "GO AGAIN");
    const a2row = await row(c, a2.id);
    c.eq("a respawn after a worker with no commit records the advanced tip, not the first cut base", [a2row.cutBaseSha, a2row.cutBaseSha !== c0], [c1, true]);
    c.eq("and reuses the first worker's worktree directory", a2.worktreePath, a1.worktreePath);

    const taskB = await newTask("feat(judge): task B");
    const b1 = await spawnOn(taskB, "GO");
    c.eq("(setup) the next fresh cut records the advanced tip", (await row(c, b1.id)).cutBaseSha, c1);
    c.commitIn(b1.worktreePath, "b-work.txt", "unmerged work\n", "feat(judge): worker B1 commit");
    await retire(b1);
    const c2 = advance("main-advance-2.txt");
    const b2 = await spawnOn(taskB, "GO AGAIN");
    const b2row = await row(c, b2.id);
    c.eq("a respawn after a worker that committed records the first worker's cut base, not the tip at the respawn", [b2row.cutBaseSha, b2row.cutBaseSha !== c2], [c1, true]);
    c.eq("it keeps the first worker's commit and its worktree directory", [fs.existsSync(path.join(b2.worktreePath, "b-work.txt")), b2.worktreePath], [true, b1.worktreePath]);

    const taskC = await newTask("feat(judge): task C");
    const c1w = await spawnOn(taskC, "GO");
    c.eq("(setup) the third fresh cut records the twice-advanced tip", (await row(c, c1w.id)).cutBaseSha, c2);
    c.commitIn(c1w.worktreePath, "c-work.txt", "unmerged work\n", "feat(judge): worker C1 commit");
    await retire(c1w);
    git(repo, "worktree", "remove", "--force", c1w.worktreePath);
    c.check("(setup) the worktree directory is gone and the branch is kept", !fs.existsSync(c1w.worktreePath) && git(repo, "branch", "--list", c1w.branch) !== "", c1w.branch);
    const c3 = advance("main-advance-3.txt");
    const c2w = await spawnOn(taskC, "GO AGAIN");
    const c2row = await row(c, c2w.id);
    c.eq("a respawn whose directory was removed records the first worker's cut base, not the tip at the respawn", [c2row.cutBaseSha, c2row.cutBaseSha !== c3], [c2, true]);
    c.eq("it reattaches the same path with the first worker's commit", [c2w.worktreePath, fs.existsSync(path.join(c2w.worktreePath, "c-work.txt"))], [c1w.worktreePath, true]);
  }),
];

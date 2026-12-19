// fs-git B1 round 29: a respawn onto a branch that carries unmerged work must not re-cut it when a same-named tag hides its commits (TS test branch-identity-ambiguity-2, section 3).
// The TS test calls createWorktree in process. Here the respawn is worker_spawn on the same card after worker_stop, the shape scenarios/b1-db-r4-workers.mjs uses.
// The tag is a plant: made in the canonical repository after the first worker committed, at the repository's tip, named exactly like the worker's branch.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();

export default [
  S("respawn-onto-a-branch-with-unmerged-work-keeps-it-when-a-tag-named-like-the-branch-points-at-main", "a worker respawned on a card whose branch holds an unmerged commit keeps that commit and its file in the reused worktree even though a tag named like the branch points at the repository's tip", ["worker_spawn", "worker_stop"], async (c) => {
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    const spawnOn = async (task, label) => {
      const agent = await c.agent(mgr.p.id, c.uniq("w"));
      const s = await mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: task.id, kickoffPrompt: label });
      if (s.isError || !s.data?.workerSessionId) throw new Error(`worker_spawn failed: ${JSON.stringify(s.data)}`);
      await waitFor(() => c.bootOf(s.data.workerSessionId), { what: `worker ${s.data.workerSessionId} engine boot` });
      return { id: s.data.workerSessionId, worktreePath: s.data.worktreePath, branch: s.data.branch };
    };
    const task = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): recut task", body: "judge body" })).json;
    const w1 = await spawnOn(task, "GO");
    c.commitIn(w1.worktreePath, "real-unmerged-work.txt", "important work not yet landed\n", "feat(judge): unmerged worker commit");
    const realTip = git(w1.worktreePath, "rev-parse", "HEAD");
    const mainSha = git(repo, "rev-parse", "HEAD");
    c.check("setup: the worker's branch is one commit ahead of main", realTip !== mainSha, realTip);
    const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w1.id });
    if (stopped.isError) throw new Error(`worker_stop failed: ${JSON.stringify(stopped.data)}`);
    await waitFor(async () => ((await c.api.get("/api/sessions")).json.find((x) => x.id === w1.id)?.processState ?? "exited") === "exited", { what: `worker ${w1.id} exited` });
    git(repo, "tag", w1.branch, mainSha);
    const w2 = await spawnOn(task, "GO AGAIN");
    c.eq("the respawn reuses the first worker's branch and worktree directory", [w2.branch, w2.worktreePath], [w1.branch, w1.worktreePath]);
    const kept = path.join(w2.worktreePath, "real-unmerged-work.txt");
    c.eq("the unmerged file survives the respawn", fs.existsSync(kept) ? fs.readFileSync(kept, "utf8").replaceAll("\r\n", "\n") : null, "important work not yet landed\n");
    c.eq("the worktree's HEAD is still the first worker's own commit", git(w2.worktreePath, "rev-parse", "HEAD"), realTip);
  }),
];

// B1 pty round 7, the completion notice of a worker spawn that outlasts the synchronous wait (TS test spawn-completion-nudge, its cases 1 and 2). The spawn is slowed by a
// post-checkout hook in the project's repository that sleeps past the daemon's fixed 12 s synchronous wait. The failing case is made to fail by moving the fake engine's binary aside
// (`daemon.whileEngineCannotStart`, see b1-db-r6-spawnfail.mjs for the seam and why it is Windows only); the succeeding case needs no seam and runs on both platforms.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const POSIX_REASON = "on POSIX a missing engine binary fails in the forked child (node-pty unix/pty.cc execvp), so the spawn does not throw synchronously and no failed spawn is reported";
const TAG = "[loom:spawn-failed]";
const SLOW_MS = 14000;

const slowCheckout = (repo) => {
  const hook = path.join(repo, ".git", "hooks", "post-checkout");
  fs.writeFileSync(hook, `#!/bin/sh\nsleep ${SLOW_MS / 1000}\n`);
  fs.chmodSync(hook, 0o755);
};

/** A manager on a project whose worktree checkout is slow, with an agent to spawn and the helpers the two cases share. */
const slowProject = async (c) => {
  const repo = c.makeRepo();
  const mgr = await c.manager(await c.project(c.uniq("slowspawn"), { repoPath: repo }));
  const m = mgr.sess.id;
  const agent = await c.agent(mgr.p.id, c.uniq("w"));
  slowCheckout(repo);
  return {
    mgr,
    m,
    agent,
    taskOf: async (title) => (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title, body: "judge body" })).json,
    noticesOf: () => c.promptsOf(m).filter((p) => p.includes(TAG)),
    spawn: async (task) => (await mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: task.id, kickoffPrompt: "judge kickoff" })).data,
  };
};

export default [
  own("pty-worker-spawn-that-outlasts-the-synchronous-wait-and-fails-draws-one-spawn-failed-notice-naming-its-op", "a worker spawn held past 12 s answers pending with an op id, and when it then fails to start the manager gets one [loom:spawn-failed] notice naming the task, that op id and the start error", ["worker_spawn", "POST /api/projects/:id/tasks"], async (c) => {
    if (process.platform !== "win32") { c.skip("a synchronous engine-start failure", POSIX_REASON); return; }
    const { m, taskOf, noticesOf, spawn } = await slowProject(c);

    const failing = await taskOf("feat(judge): slow spawn that fails");
    let pending;
    const notice = await c.daemon.whileEngineCannotStart(async () => {
      pending = await spawn(failing);
      return waitFor(() => noticesOf()[0], { what: "the spawn-failed notice reaching the manager", timeoutMs: 60000 }).catch(() => null);
    });
    c.check("(pending) the slow spawn answers pending with an op id and its task", pending?.status === "pending" && typeof pending.opId === "string" && pending.taskId === failing.id, JSON.stringify(pending));
    c.check("(fail) the manager got the notice", typeof notice === "string", JSON.stringify(c.promptsOf(m).map((p) => p.slice(0, 80))));
    const head = `${TAG} task ${failing.id} [op ${pending?.opId}]: `;
    c.check("(fail) it names the task, then the op id the pending answer carried, then the start error", (notice ?? "").startsWith(head) && (notice ?? "").length > head.length + "; re-call worker_spawn".length, notice);
    c.check("(fail) it ends by telling the manager to call worker_spawn again, with no predecessor attribution", (notice ?? "").trimEnd().endsWith("; re-call worker_spawn"), notice);
    c.eq("(fail) exactly one such notice, and it is for this op", noticesOf().length, 1);
    const row = (await c.api.get("/api/sessions")).json.find((s) => s.taskId === failing.id);
    c.check("(fail) no live worker exists for the task", !row || row.processState !== "live", JSON.stringify(row));
  }),

  own("pty-worker-spawn-that-outlasts-the-synchronous-wait-and-succeeds-draws-no-spawn-failed-notice", "a worker spawn held past 12 s answers pending with an op id, and when it then starts the manager gets no [loom:spawn-failed] notice", ["worker_spawn", "worker_list", "POST /api/projects/:id/tasks"], async (c) => {
    const { mgr, m, taskOf, noticesOf, spawn } = await slowProject(c);

    const fine = await taskOf("feat(judge): slow spawn that succeeds");
    const ok = await spawn(fine);
    c.check("(ok pending) the slow spawn answers pending with an op id", ok?.status === "pending" && typeof ok.opId === "string", JSON.stringify(ok));
    const placeholder = async () => ((await mgr.orch.call("worker_list", {})).data ?? []).some((r) => r.pendingSpawn?.opId === ok.opId);
    c.check("(ok pending) the op's pending placeholder is in worker_list right after the pending answer, so its later absence is a settle", await placeholder());
    const worker = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.taskId === fine.id && s.processState === "live" && c.bootOf(s.id)), { what: "the slow spawn's worker booting", timeoutMs: 60000 });
    c.check("(ok) the worker started", !!worker);
    await waitFor(async () => !(await placeholder()),{ what: "the slow spawn's op settling (its pending placeholder gone from worker_list)", timeoutMs: 60000 });
    const marker = c.uniq("AFTER");
    c.status("(ok setup) a marker is sent to the manager once the op has settled, so any notice the settle queued has been delivered ahead of or with it", await c.api.post(`/api/sessions/${m}/input`, { text: marker }), 200);
    await waitFor(() => c.promptsOf(m).some((p) => p.includes(marker)), { what: "the marker reaching the manager", timeoutMs: 60000 });
    c.eq("(ok) the success drew no notice", noticesOf().length, 0);
  }),
];

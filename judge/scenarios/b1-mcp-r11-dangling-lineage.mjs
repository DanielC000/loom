// B1 MCP round 11: whose dangling placeholders a manager lists after its own recycle (TS test worker-list-dangling, the lineage and cross-lineage sites).
import { waitFor } from "../lib/client.mjs";
import { orchOf, successorOf } from "../lib/recycle.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("mcp-worker-list-dangling-placeholder-of-a-stopped-worker-follows-its-managers-recycle-to-the-successor-and-never-reaches-another-manager", "a stopped worker's dangling placeholder is listed by its own manager, still listed by that manager's recycle successor, never by a second manager of the project, while the second manager lists the placeholder of its own stopped worker and the successor does not", ["worker_list", "worker_stop", "recycle_me"], async (c) => {
    const p = await c.project(c.uniq("dlin"), { config: { orchestration: { maxConcurrentWorkers: 8 } } });
    const mgr = await c.manager(p);
    const other = { p, orch: c.mcp(await c.session((await c.agent(p.id, c.uniq("mgr-two"))).id, "manager"), "loom-orchestration") };
    await other.orch.init();
    const dangling = async (m, id) => ((await m.orch.call("worker_list")).data.find((x) => x.workerSessionId === id && x.processState === "dangling") ?? null);
    const stopped = async (m, title, file) => {
      const w = await c.worker(m, { title });
      await c.idle(w.id);
      c.commitIn(w.worktreePath, file, "x\n", `feat(judge): ${file}`);
      c.check(`(setup) the manager stops ${w.id}`, !(await m.orch.call("worker_stop", { workerSessionId: w.id })).data.error, w.id);
      await waitFor(async () => ((await c.sessionRow(w.id)) === undefined ? true : null), { what: `worker ${w.id} archived`, timeoutMs: 30000 });
      return w;
    };
    const G = await stopped(mgr, "feat(judge): dangling under the first manager", "g.txt");
    const H = await stopped(other, "feat(judge): dangling under the second manager", "h.txt");

    c.eq("(control) before any recycle the first manager lists its own placeholder and not the second manager's", [(await dangling(mgr, G.id))?.branch, await dangling(mgr, H.id)], [G.branch, null]);
    c.eq("(control) and the second manager lists its own and not the first manager's", [(await dangling(other, H.id))?.branch, await dangling(other, G.id)], [H.branch, null]);

    c.check("(setup) the first manager recycles", !(await mgr.orch.call("recycle_me", { continuationPrompt: "successor: one stopped worker holds a commit" })).data.error, "recycle_me");
    const next = await successorOf(c, mgr.sess.id);
    await c.idle(next.id);
    const successor = { p, orch: await orchOf(c, next.id) };
    const seen = await waitFor(async () => (await dangling(successor, G.id)), { what: "the predecessor's placeholder listed by the successor", timeoutMs: 20000 }).catch(() => null);
    c.eq("(G) the successor lists the placeholder of a worker its predecessor stopped, with its own branch and task", [seen?.branch, seen?.taskId], [G.branch, G.task.id]);
    c.eq("(G) and not the second manager's placeholder", await dangling(successor, H.id), null);
    c.eq("(H) the second manager still lists its own placeholder and not the first manager's, recycle or no recycle", [(await dangling(other, H.id))?.branch, await dangling(other, G.id)], [H.branch, null]);
  }),
];

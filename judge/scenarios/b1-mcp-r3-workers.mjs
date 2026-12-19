// B1 MCP round 3: the capacity block of worker_spawn and worker_list (TS test worker-capacity).
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";

export default [
  S("mcp-worker-capacity-reports-the-resolved-cap-on-spawn-and-on-every-list-row", "with a project cap of two worker_spawn answers the resolved cap, live, inFlight and free, a third spawn is refused with the cap error and no capacity field but a queued marker, every worker_list row (the queue placeholder too) carries the same capacity, and a stopped worker frees a slot in the next list with no new spawn", ["worker_spawn", "worker_list"], async (c) => {
    const p = await c.project(c.uniq("cap"), { config: { orchestration: { maxConcurrentWorkers: 2 } } });
    const mgr = await c.manager(p);
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const newTask = async (title) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title, body: "b" })).json;
    const agent = await c.agent(p.id, c.uniq("dev"));
    const [tA, tB, tC] = [await newTask("task A"), await newTask("task B"), await newTask("task C")];
    const spawn = (t, label) => call("worker_spawn", { taskId: t.id, agentId: agent.id, kickoffPrompt: `GO ${label}` });

    const a = await spawn(tA, "A");
    c.check("(setup) the first spawn succeeds", typeof a.workerSessionId === "string", JSON.stringify(a).slice(0, 300));
    c.check("(1) its result carries capacity with the resolved cap of 2, not the platform default", a.capacity?.cap === 2, JSON.stringify(a.capacity));
    c.check("(1) live counts the new worker, inFlight is 0 and free is 1", a.capacity?.live === 1 && a.capacity?.inFlight === 0 && a.capacity?.free === 1, JSON.stringify(a.capacity));
    const b = await spawn(tB, "B");
    c.check("(1b) the second spawn succeeds", typeof b.workerSessionId === "string", JSON.stringify(b).slice(0, 300));
    c.check("(1b) live is 2, free is 0 and the cap is still 2", b.capacity?.live === 2 && b.capacity?.free === 0 && b.capacity?.cap === 2, JSON.stringify(b.capacity));
    const rej = await spawn(tC, "C");
    c.eq("(2) a third spawn is refused with the exact cap error", rej.error, "concurrency cap reached (2)");
    c.check("(2) the refusal carries no capacity field", !("capacity" in rej), JSON.stringify(rej).slice(0, 300));
    c.check("(2) it records the queued marker for that task", !!rej.capQueued && rej.capQueued.taskId === tC.id, JSON.stringify(rej.capQueued));

    const list = await call("worker_list");
    c.check("(3) worker_list stays a bare array", Array.isArray(list), JSON.stringify(list).slice(0, 200));
    const rowA = list.find((w) => w.workerSessionId === a.workerSessionId);
    const rowB = list.find((w) => w.workerSessionId === b.workerSessionId);
    const placeholder = list.find((w) => w.processState === "cap-queued");
    c.check("(3) the row of the first worker carries capacity", !!rowA?.capacity, JSON.stringify(rowA));
    c.check("(3) the second worker's row carries the same capacity", JSON.stringify(rowB?.capacity) === JSON.stringify(rowA?.capacity), JSON.stringify([rowA?.capacity, rowB?.capacity]));
    c.check("(3) so does the queue placeholder row", !!placeholder && JSON.stringify(placeholder.capacity) === JSON.stringify(rowA?.capacity), JSON.stringify(placeholder));
    c.check("(3) the list's capacity is cap 2, live 2, free 0", rowA?.capacity?.cap === 2 && rowA?.capacity?.live === 2 && rowA?.capacity?.free === 0, JSON.stringify(rowA?.capacity));

    await call("worker_stop", { workerSessionId: a.workerSessionId });
    await waitFor(async () => (await c.sessionRow(a.workerSessionId))?.processState !== "live", { what: "the first worker stopped", timeoutMs: 30000 });
    const promoted = await waitFor(async () => {
      const rows = await call("worker_list");
      const taskCRow = rows.find((w) => w.taskId === tC.id && typeof w.workerSessionId === "string");
      return taskCRow && !rows.some((w) => w.processState === "cap-queued") ? rows : null;
    }, { what: "the queued third spawn was promoted into the freed slot", timeoutMs: 40000 });
    c.check("(4) the stop promoted the queued third spawn: its placeholder is gone and task C has a worker row", Array.isArray(promoted), JSON.stringify(promoted)?.slice(0, 300));
    c.check("(4) the stopped worker is no longer listed live", !(promoted ?? []).some((w) => w.workerSessionId === a.workerSessionId && w.processState === "live"), JSON.stringify(promoted)?.slice(0, 300));
    const capAfter = (promoted ?? []).find((w) => w.workerSessionId === b.workerSessionId)?.capacity;
    c.check("(4) the next list accounts the freed slot as claimed by the promoted spawn: free 0 and live plus inFlight 2", capAfter?.free === 0 && capAfter?.live + capAfter?.inFlight === 2 && capAfter?.cap === 2, JSON.stringify(capAfter));
    for (const w of (await call("worker_list")).filter((x) => x.processState === "live")) await call("worker_stop", { workerSessionId: w.workerSessionId });
  }),
  S("mcp-worker-capacity-follows-a-stop-and-an-in-flight-spawn-exactly", "on a project with cap two and no queued spawn a stop frees exactly one slot in the very next worker_list (live 1, inFlight 0, free 1, no stale read), and while a spawn is still being set up the list reports it as inFlight 1 with free 0 until it lands live", ["worker_spawn", "worker_list"], async (c) => {
    const p = await c.project(c.uniq("capx"), { config: { orchestration: { maxConcurrentWorkers: 2 } } });
    const mgr = await c.manager(p);
    const call = async (tool, args = {}) => (await mgr.orch.call(tool, args)).data;
    const agent = await c.agent(p.id, c.uniq("dev"));
    const task = async (title) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title, body: "b" })).json;
    const spawn = async (t) => call("worker_spawn", { taskId: t.id, agentId: agent.id, kickoffPrompt: "GO" });
    const a = await spawn(await task("task A"));
    const b = await spawn(await task("task B"));
    c.check("(setup) two workers are live", typeof a.workerSessionId === "string" && typeof b.workerSessionId === "string" && b.capacity?.live === 2, JSON.stringify(b).slice(0, 300));
    const before = (await call("worker_list")).find((w) => w.workerSessionId === b.workerSessionId)?.capacity;
    c.check("(setup) the list before the stop reads live 2 and free 0", before?.live === 2 && before?.free === 0 && before?.inFlight === 0, JSON.stringify(before));
    c.status("(setup) the human stops the first worker", await c.api.post(`/api/sessions/${a.workerSessionId}/stop`, {}), 200);
    await waitFor(async () => (await c.sessionRow(a.workerSessionId))?.processState !== "live", { what: "the first worker stopped", timeoutMs: 30000 });
    const after = (await call("worker_list")).find((w) => w.workerSessionId === b.workerSessionId)?.capacity;
    c.check("(4) the very next list shows the freed slot: cap 2, live 1, inFlight 0, free 1", after?.cap === 2 && after?.live === 1 && after?.inFlight === 0 && after?.free === 1, JSON.stringify(after));

    const cTask = await task("task C");
    const pending = call("worker_spawn", { taskId: cTask.id, agentId: agent.id, kickoffPrompt: "GO C" });
    const seen = await waitFor(async () => {
      const rows = await call("worker_list");
      return rows.map((w) => w.capacity).find((k) => k?.inFlight === 1) ?? null;
    }, { what: "a list read while the third spawn is in flight", timeoutMs: 40000, intervalMs: 20 }).catch(() => null);
    c.check("(5) while a spawn is still being set up the list reports inFlight 1, live 1 and free 0", seen?.inFlight === 1 && seen?.live === 1 && seen?.free === 0 && seen?.cap === 2, JSON.stringify(seen));
    const landed = await pending;
    c.check("(5) the spawn lands and its own result reports live 2, inFlight 0, free 0", typeof landed.workerSessionId === "string" && landed.capacity?.live === 2 && landed.capacity?.inFlight === 0 && landed.capacity?.free === 0, JSON.stringify(landed).slice(0, 300));
    for (const w of (await call("worker_list")).filter((x) => x.processState === "live")) await call("worker_stop", { workerSessionId: w.workerSessionId });
  }),
];

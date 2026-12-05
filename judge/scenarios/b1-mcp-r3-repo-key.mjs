// B1 MCP round 3: a card's repoKey on every write surface (TS test task-repo-key).
import { lead } from "../lib/surfaces.mjs";
import { S } from "../lib/runner.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

export default [
  S("mcp-card-repo-key-is-checked-against-the-project-registry-on-every-write-and-set-only-by-a-manager", "tasks_create, tasks_update, the Lead's project_task_create and project_task_update and the human routes round-trip a registered repoKey, store null for primary or null, refuse an unknown key whole (nothing created or changed), and a worker may name a repoKey when creating a card but not set or clear one", ["tasks_create", "tasks_update", "project_task_create", "project_task_update"], async (c) => {
    const p = await c.project(c.uniq("rk"), { repos: [{ key: "svc-a", path: c.makeRepo() }, { key: "svc-b", path: c.makeRepo() }] });
    const other = await c.project(c.uniq("rk-other"));
    const mgr = await c.manager(p);
    const T = c.mcp(mgr.sess, "loom-tasks");
    await T.init();
    const tcall = async (tool, args) => (await T.call(tool, args)).data;
    const cards = async (pid) => (await c.api.get(`/api/projects/${pid}/tasks`)).json;
    const card = async (id) => (await c.api.get(`/api/tasks/${id}`)).json;

    const a1 = await tcall("tasks_create", { title: "Card 1", repoKey: "svc-a" });
    c.check("(A1) tasks_create with a registered repoKey answers no error and echoes the key", !errOf(a1) && a1.repoKey === "svc-a", JSON.stringify(a1).slice(0, 300));
    c.eq("(A1) the stored card carries it", (await card(a1.id)).repoKey, "svc-a");
    const a2 = await tcall("tasks_create", { title: "Card 2" });
    c.check("(A2) a card created without a repoKey reads null", !errOf(a2) && a2.repoKey === null, JSON.stringify(a2).slice(0, 300));
    const a3 = await tcall("tasks_create", { title: "Card 3", repoKey: "primary" });
    c.check("(A3) repoKey primary is stored as null", !errOf(a3) && a3.repoKey === null, JSON.stringify(a3).slice(0, 300));
    const before = (await cards(p.id)).length;
    const a4 = await tcall("tasks_create", { title: "Card 4", repoKey: "ghost" });
    c.check("(A4) an unknown repoKey is refused naming the key", /ghost/.test(errOf(a4)), JSON.stringify(a4));
    c.eq("(A4) and no card was created", (await cards(p.id)).length, before);

    const a5 = await tcall("tasks_update", { id: a2.id, repoKey: "svc-b" });
    c.check("(A5) tasks_update sets a registered repoKey and the acknowledgement carries it", !errOf(a5) && a5.repoKey === "svc-b", JSON.stringify(a5).slice(0, 300));
    c.check("(A5) the changed list names repoKey", Array.isArray(a5.changed) && a5.changed.includes("repoKey"), JSON.stringify(a5.changed));
    c.eq("(A5) the stored card agrees", (await card(a2.id)).repoKey, "svc-b");
    const titleBefore = (await card(a2.id)).title;
    const a6 = await tcall("tasks_update", { id: a2.id, repoKey: "ghost", title: "Should Not Apply", baseVersion: (await card(a2.id)).version });
    c.check("(A6) an unknown repoKey in an update is refused naming the key", /ghost/.test(errOf(a6)), JSON.stringify(a6));
    const after6 = await card(a2.id);
    c.check("(A6) the whole patch is refused: key and title unchanged", after6.repoKey === "svc-b" && after6.title === titleBefore, JSON.stringify(after6).slice(0, 300));
    const a7 = await tcall("tasks_update", { id: a2.id, repoKey: null });
    c.check("(A7) repoKey null resets to primary", !errOf(a7) && a7.repoKey === null, JSON.stringify(a7).slice(0, 300));
    c.eq("(A7) the stored card agrees", (await card(a2.id)).repoKey, null);

    const w = await c.worker(mgr, { title: "feat(judge): repo key worker" });
    await c.idle(w.id);
    const W = await w.mcp("loom-tasks");
    const wcall = async (tool, args) => (await W.call(tool, args)).data;
    const a8 = await wcall("tasks_create", { title: "Worker's Own Card", repoKey: "svc-a" });
    c.check("(A8) a worker may create a card naming a repoKey", !errOf(a8) && a8.repoKey === "svc-a", JSON.stringify(a8).slice(0, 300));
    const wTitle = (await card(a8.id)).title;
    const a9 = await wcall("tasks_update", { id: a8.id, repoKey: "svc-b", title: "Worker Retitle", baseVersion: (await card(a8.id)).version });
    c.check("(A9) a worker setting a repoKey is refused as a manager decision", /manager|dispatch/i.test(errOf(a9)), JSON.stringify(a9));
    const after9 = await card(a8.id);
    c.check("(A9) the key and the title in the same patch are unchanged", after9.repoKey === "svc-a" && after9.title === wTitle, JSON.stringify(after9).slice(0, 300));
    const a10 = await wcall("tasks_update", { id: a8.id, repoKey: null });
    c.check("(A10) a worker clearing the repoKey is refused", errOf(a10) !== "", JSON.stringify(a10));
    c.eq("(A10) the key is still svc-a", (await card(a8.id)).repoKey, "svc-a");
    const a11 = await wcall("tasks_update", { id: a8.id, title: "Worker Can Still Rename", baseVersion: (await card(a8.id)).version });
    c.check("(A11) a worker's update without a repoKey still works", !errOf(a11), JSON.stringify(a11).slice(0, 300));
    c.eq("(A11) the rename is stored", (await card(a8.id)).title, "Worker Can Still Rename");
    await mgr.orch.call("worker_stop", { workerSessionId: w.id });

    const L = await lead(c);
    const b1 = await L.call("project_task_create", { projectId: p.id, title: "Cross Card", repoKey: "svc-a" });
    c.check("(B1) the Lead's project_task_create with a registered repoKey answers no error and echoes it", !errOf(b1) && b1.repoKey === "svc-a", JSON.stringify(b1).slice(0, 300));
    c.eq("(B1) the stored card agrees", (await card(b1.id)).repoKey, "svc-a");
    const beforeOther = (await cards(other.id)).length;
    const b2 = await L.call("project_task_create", { projectId: other.id, title: "Wrong Registry", repoKey: "svc-a" });
    c.check("(B2) a repoKey the target project does not register is refused naming it", /svc-a/.test(errOf(b2)), JSON.stringify(b2));
    c.eq("(B2) and no card was created on that board", (await cards(other.id)).length, beforeOther);
    const b3 = await L.call("project_task_update", { projectId: p.id, taskId: b1.id, repoKey: "svc-b" });
    c.check("(B3) project_task_update sets a registered repoKey", !errOf(b3) && b3.repoKey === "svc-b", JSON.stringify(b3).slice(0, 300));
    const b3t = (await card(b1.id)).title;
    const b3bad = await L.call("project_task_update", { projectId: p.id, taskId: b1.id, repoKey: "ghost", title: "Should Not Apply", baseVersion: (await card(b1.id)).version });
    const afterB3 = await card(b1.id);
    c.check("(B3) an unknown repoKey is refused and the whole patch with it", errOf(b3bad) !== "" && afterB3.repoKey === "svc-b" && afterB3.title === b3t, JSON.stringify([b3bad, afterB3]).slice(0, 400));

    const c1 = await c.api.post(`/api/projects/${p.id}/tasks`, { title: "REST card", repoKey: "svc-a" });
    c.status("(C1) the human create with a registered repoKey", c1, 201);
    c.eq("(C1) it round-trips", c1.json?.repoKey, "svc-a");
    const beforeRest = (await cards(p.id)).length;
    const c2 = await c.api.post(`/api/projects/${p.id}/tasks`, { title: "REST ghost", repoKey: "ghost" });
    c.status("(C2) the human create with an unknown repoKey", c2, 400);
    c.check("(C2) the error names the key", /ghost/.test(errOf(c2.json)), JSON.stringify(c2.json));
    c.eq("(C2) and no card was created", (await cards(p.id)).length, beforeRest);
    const c3 = await c.api.post(`/api/tasks/${c1.json.id}`, { repoKey: "svc-b" });
    c.status("(C3) the human update with a registered repoKey", c3, 200);
    c.eq("(C3) it is stored", (await card(c1.json.id)).repoKey, "svc-b");
    const c4 = await c.api.post(`/api/tasks/${c1.json.id}`, { repoKey: "ghost" });
    c.status("(C4) the human update with an unknown repoKey", c4, 400);
    c.eq("(C4) the key is unchanged", (await card(c1.json.id)).repoKey, "svc-b");
  }),
];

// One full response per loom-tasks tool family (board, project memory, wake timers, requests, decision lookup), pinned as goldens.
import { S } from "../lib/runner.mjs";
import { pinCall } from "../lib/contract.mjs";

export default [
  S("contract-responses-tasks-board", "tasks_create, tasks_get, tasks_list and tasks_update answer with their full pinned response shapes", ["tasks_create", "tasks_get", "tasks_list", "tasks_update"], async (c) => {
    const p = await c.project();
    const sess = await c.session((await c.agent(p.id)).id);
    const m = c.mcp(sess); await m.init();
    const t = await pinCall(c, m, "create", "tasks_create", { title: "feat(judge): contract card", body: "Card body.\nSecond line.", priority: "p2" });
    await pinCall(c, m, "create-refused-nonconventional", "tasks_create", { title: "contract card without a type" });
    await pinCall(c, m, "get", "tasks_get", { id: t.id });
    await pinCall(c, m, "get-unknown", "tasks_get", { id: "00000000-0000-4000-8000-000000000000" });
    await pinCall(c, m, "list", "tasks_list", {});
    await pinCall(c, m, "update", "tasks_update", { id: t.id, columnKey: "in_progress", appendBody: "More.", baseVersion: t.version });
    await pinCall(c, m, "update-stale-version", "tasks_update", { id: t.id, title: "feat(judge): stale", baseVersion: 0 });
    await pinCall(c, m, "list-after", "tasks_list", { countsOnly: true });
  }),

  S("contract-responses-tasks-memory-wake", "the project memory tools, the wake timers, the card's requests and the decision lookup answer with their full pinned response shapes", ["memory_write", "memory_read", "memory_list", "memory_history", "memory_forget", "wake_me", "wake_list", "wake_cancel", "task_requests_list", "decisions_for"], async (c) => {
    const p = await c.project();
    const sess = await c.session((await c.agent(p.id, "contract-writer")).id);
    const m = c.mcp(sess); await m.init();
    await pinCall(c, m, "memory-write", "memory_write", { key: "contract-note", title: "Contract note", text: "Body of the note.", tags: ["judge"] });
    await pinCall(c, m, "memory-read", "memory_read", { key: "contract-note" });
    await pinCall(c, m, "memory-write-update-without-version", "memory_write", { key: "contract-note", text: "Second body." });
    await pinCall(c, m, "memory-write-update", "memory_write", { key: "contract-note", text: "Second body.", baseVersion: 1 });
    await pinCall(c, m, "memory-list", "memory_list", {});
    await pinCall(c, m, "memory-history", "memory_history", { key: "contract-note" });
    await pinCall(c, m, "memory-read-unknown", "memory_read", { key: "no-such-note" });
    await pinCall(c, m, "memory-forget", "memory_forget", { key: "contract-note" });
    const wake = await pinCall(c, m, "wake-me", "wake_me", { delaySeconds: 3600, note: "contract wake" });
    await pinCall(c, m, "wake-list", "wake_list", {});
    await pinCall(c, m, "wake-cancel", "wake_cancel", { wakeId: wake.wakeId });
    const t = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): requests card" })).json;
    await pinCall(c, m, "task-requests", "task_requests_list", { taskId: t.id });
    await pinCall(c, m, "decisions-for", "decisions_for", { query: "no-such-decision-id" });
  }),
];

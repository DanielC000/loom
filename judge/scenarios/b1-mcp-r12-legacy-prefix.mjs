// B1 MCP round 12: a Request stored by an older release with its card as an 8-character id prefix (TS test task-requests-legacy-prefix), read through the board tools.
import { editLive } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("mcp-a-request-stored-with-an-id-prefix-for-its-card-is-still-listed-for-that-card-and-never-for-another-projects-same-prefix-card", "tasks_get, task_requests_list and task_request_get on a card list a Request whose stored card link was cut to the card id's first eight characters beside a full-id Request, a legacy Request the human has answered reads as answered, and a second project's Request carrying the same eight characters is not listed for the first card", ["question_ask", "tasks_get", "task_requests_list", "task_request_get", "tasks_create"], async (c) => {
    const mgr = await c.manager();
    const other = await c.manager(await c.project(c.uniq("lp-other")));
    const tools = async (m) => { const t = c.mcp(m.sess, "loom-tasks"); await t.init(); return { call: async (tool, args) => (await t.call(tool, args)).data, text: async (tool, args) => (await t.call(tool, args)).raw?.result?.content?.[0]?.text ?? "" }; };
    const T = await tools(mgr);
    const card = await T.call("tasks_create", { title: "feat(judge): card with a legacy-linked request" });
    const O = await tools(other);
    const otherCard = await O.call("tasks_create", { title: "feat(judge): other project card" });
    const ask = async (m, title, taskId) => (await m.orch.call("question_ask", { title, body: "b", type: "decision", options: ["A", "B"], recommendation: "A", taskId })).data.questionId;
    const legacy = await ask(mgr, "Legacy prefix-linked decision", card.id);
    const full = await ask(mgr, "Full-id-linked decision", card.id);
    const foreign = await ask(other, "Foreign project, same prefix", otherCard.id);
    const prefix = card.id.slice(0, 8);
    editLive(c, (db) => {
      const set = db.prepare("UPDATE questions SET task_id = ? WHERE id = ?");
      set.run(prefix, legacy);
      set.run(prefix, foreign);
    });
    c.status("(setup) the human answers the legacy Request, as the TS test's legacy row is stored answered", await c.api.post(`/api/questions/${legacy}/answer`, { chosenOption: "A", note: "legacy answer" }), 200);
    c.eq("(setup) the stored links are the cut prefix, the full id and the prefix", [(await c.api.get(`/api/questions/${legacy}`)).json.taskId, (await c.api.get(`/api/questions/${full}`)).json.taskId, (await c.api.get(`/api/questions/${foreign}`)).json.taskId], [prefix, card.id, prefix]);

    const read = await T.call("tasks_get", { id: card.id });
    c.eq("(1) tasks_get answers the card and counts the legacy and the full-id Request only", [read?.error ?? null, read?.id, read?.requests?.total, (read?.requests?.items ?? []).map((i) => i.id).sort()], [null, card.id, 2, [legacy, full].sort()]);
    const listed = (await T.text("task_requests_list", { taskId: card.id })).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    c.eq("(1) task_requests_list answers exactly those two rows, the legacy one under its own title", [listed.map((r) => r.id).sort(), listed.find((r) => r.id === legacy)?.title], [[legacy, full].sort(), "Legacy prefix-linked decision"]);
    const gotten = await T.call("task_request_get", { id: legacy, taskId: card.id });
    c.eq("(2) task_request_get scoped to the full card id reads the legacy Request without an error and as answered", [gotten?.error ?? null, gotten?.id, gotten?.state], [null, legacy, "answered"]);
    c.eq("(3) control: the other project's Request carrying the first card's prefix is stored under the other project, so the exact-list checks above are what show it is not listed for the first card", (await c.api.get(`/api/questions/${foreign}`)).json.projectId, (await c.sessionRow(other.sess.id)).projectId);
  }),
];

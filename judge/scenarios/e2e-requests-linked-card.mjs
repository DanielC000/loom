// The Requests inbox row's card link and filer: taskId resolves to a live title/column, an unknown card is refused at the ask, a deleted card leaves a dangling link without breaking the row.
import { S } from "../lib/runner.mjs";

export default [
  S("e2e-requests-linked-card-and-filer", "a request carries its filer and a linked taskId enriched with the card's current title and column; a deleted card leaves a dangling id and null enrichment; an unknown card is refused at the ask", ["question_ask", "GET /api/questions/:id", "GET /api/questions"], async (c) => {
    const mgr = await c.manager();
    const task = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "linked card" })).json;
    const ask = async (args) => (await mgr.orch.call("question_ask", { title: "linked", body: "b", type: "decision", options: ["Ship", "Hold"], ...args })).data;
    const made = await ask({ taskId: task.id });
    const row = async (id) => (await c.api.get(`/api/questions/${id}`)).json;
    let r = await row(made.questionId);
    c.eq("the row names the filer (the asking session) and links the card", [r.filedBySessionId, r.sessionId, r.taskId], [mgr.sess.id, mgr.sess.id, task.id]);
    c.eq("enriched with the card's title and column", [r.linkedTaskTitle, r.linkedTaskColumnKey], ["linked card", "backlog"]);
    c.status("move the card", await c.api.post(`/api/tasks/${task.id}`, { columnKey: "review" }), 200);
    c.eq("the enrichment follows the card live", (await row(made.questionId)).linkedTaskColumnKey, "review");
    c.status("rename the card", await c.api.post(`/api/tasks/${task.id}`, { title: "renamed card" }), 200);
    c.eq("and its title", (await row(made.questionId)).linkedTaskTitle, "renamed card");
    c.check("the list row carries the same link", JSON.stringify((await c.api.get("/api/questions")).json.find((q) => q.id === made.questionId)?.taskId) === JSON.stringify(task.id), "list row missing the link");

    const short = await ask({ taskId: task.id.slice(0, 8), title: "short id" });
    c.eq("an unambiguous 8-char prefix resolves to the full id", (await row(short.questionId)).taskId, task.id);
    const bogus = await ask({ taskId: "00000000-0000-4000-8000-000000000000", title: "dangling" });
    c.check("an unknown card is refused at the ask and nothing is filed", /does not match any task on this project's board/.test(bogus.error ?? "") && !bogus.questionId, JSON.stringify(bogus));

    c.status("delete the linked card", await c.api.del(`/api/tasks/${task.id}`), 200);
    r = await row(made.questionId);
    c.eq("the request keeps the dangling id with no enrichment and the row still reads", [r.taskId, r.linkedTaskTitle ?? null, r.linkedTaskColumnKey ?? null, r.state], [task.id, null, null, "pending"]);
    const noLink = await ask({ title: "no card" });
    c.eq("an unlinked ask has a null taskId and no enrichment", [(await row(noLink.questionId)).taskId, (await row(noLink.questionId)).linkedTaskTitle ?? null], [null, null]);
  }),
];

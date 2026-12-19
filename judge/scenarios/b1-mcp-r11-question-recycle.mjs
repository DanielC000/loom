// B1 MCP round 11: a manager's decision-inbox question across its recycles (TS tests question-recycle-survival and question-filed-by-session-id-survives-recycle).
import { waitFor } from "../lib/client.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { orchOf, successorOf } from "../lib/recycle.mjs";
import { S } from "../lib/runner.mjs";

const ask = async (m, title) => (await m.orch.call("question_ask", { title, body: "gate is green", type: "decision", options: ["yes", "no"], recommendation: "yes" })).data.questionId;
const row = async (c, id) => (await c.api.get(`/api/questions/${id}`)).json;

export default [
  S("mcp-a-pending-question-follows-its-managers-recycle-so-the-answer-nudge-reaches-the-successor-and-its-question-pull-consumes-it", "a question a manager filed and left pending moves onto the successor when the manager recycles, is gone from the predecessor, is answered after the recycle with the nudge reaching the successor and not the retired manager, and the successor's question_pull returns it with the human's answer and consumes it", ["question_ask", "recycle_me", "POST /api/questions/:id/answer", "GET /api/questions/:id", "question_pull"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const title = c.uniq("Ship the migration?");
    const qid = await ask(mgr, title);
    c.eq("(setup) the question is asked on the predecessor's session and is pending", [(await row(c, qid)).sessionId, (await row(c, qid)).state], [mgr.sess.id, "pending"]);
    const retiredBoot = c.bootOf(mgr.sess.id);
    const recycled = (await mgr.orch.call("recycle_me", { continuationPrompt: "successor: 1 pending decision-inbox question outstanding" })).data;
    const next = await successorOf(c, mgr.sess.id);
    c.eq("(1) the recycle answers a new session id, not the predecessor's", [recycled.error ?? null, recycled.newManagerSessionId === next.id, next.id !== mgr.sess.id], [null, true, true]);
    const moved = await row(c, qid);
    c.eq("(1) the question now belongs to the successor and is still pending", [moved.sessionId, moved.state], [next.id, "pending"]);
    await c.idle(next.id);
    const nextOrch = await orchOf(c, next.id);

    c.status("(2) the human answers it after the recycle", await c.api.post(`/api/questions/${qid}/answer`, { chosenOption: "yes", note: "ship it" }), 200);
    await waitFor(() => c.promptsOf(next.id).some((t) => t.includes(title)), { what: "the answer's nudge reaching the successor", timeoutMs: 40000 });
    const nextRaw = rawInputOf(c.eventsOfBoot(c.bootOf(next.id)));
    const retiredRaw = rawInputOf(c.eventsOfBoot(retiredBoot));
    c.eq("(2) the nudge naming the question reached the successor's terminal once (the control) and no byte of it reached the retired manager's terminal, whose own input log is not empty", [nextRaw.split(title).length - 1, retiredRaw.includes(title), retiredRaw.length > 0], [1, false, true]);

    const pulled = (await nextOrch.call("question_pull", {})).data;
    c.eq("(3) the successor's pull returns the one question with the human's answer", pulled.questions?.map((x) => [x.questionId, x.chosenOption, x.note]), [[qid, "yes", "ship it"]]);
    c.eq("(3) and the question is consumed", (await row(c, qid)).state, "consumed");
  }),

  S("mcp-a-question-keeps-its-filer-through-two-manager-recycles-while-its-routing-session-moves-and-both-requests-lists-show-both-fields", "a question's filing session never changes across two manager recycles while its routing session moves to each successor in turn, and the successor's requests_list and the auditor's requests_list both show the routing session as loomSessionId and the original filer as filedBySessionId", ["question_ask", "recycle_me", "requests_list (manager)", "requests_list (loom-audit)", "GET /api/questions/:id"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const qid = await ask(mgr, c.uniq("Ship it?"));
    c.eq("(setup) the filer and the routing session both start as the asking manager", [(await row(c, qid)).filedBySessionId, (await row(c, qid)).sessionId], [mgr.sess.id, mgr.sess.id]);

    c.check("(1) the first recycle is accepted", !(await mgr.orch.call("recycle_me", { continuationPrompt: "successor: exercising the filer" })).data.error, "recycle one");
    const first = await successorOf(c, mgr.sess.id);
    const afterOne = await row(c, qid);
    c.eq("(1) the routing session moved to the successor and the filer is still the asking manager, not the successor", [afterOne.sessionId, afterOne.filedBySessionId, afterOne.filedBySessionId === first.id, first.id !== mgr.sess.id], [first.id, mgr.sess.id, false, true]);

    await c.idle(first.id);
    const firstOrch = await orchOf(c, first.id);
    c.check("(2) the second recycle is accepted", !(await firstOrch.call("recycle_me", { continuationPrompt: "second recycle: the filer must survive more than one hop" })).data.error, "recycle two");
    const second = await successorOf(c, first.id);
    const afterTwo = await row(c, qid);
    c.eq("(2) the routing session moved again and the filer is still the first asking manager", [afterTwo.sessionId, afterTwo.filedBySessionId], [second.id, mgr.sess.id]);

    await c.idle(second.id);
    const secondOrch = await orchOf(c, second.id);
    const mine = (await secondOrch.call("requests_list", {})).data.items?.find((r) => r.id === qid);
    c.eq("(3) the manager's requests_list shows the routing session and the original filer", [mine?.loomSessionId, mine?.filedBySessionId], [second.id, mgr.sess.id]);

    const auditor = c.mcp(await c.session((await c.agent(mgr.p.id)).id, "auditor"), "loom-audit");
    await auditor.init();
    const audited = (await auditor.call("requests_list", { projectId: mgr.p.id })).data.items?.find((r) => r.id === qid);
    c.eq("(4) the auditor's requests_list shows the same two fields", [audited?.loomSessionId, audited?.filedBySessionId], [second.id, mgr.sess.id]);
  }),
];

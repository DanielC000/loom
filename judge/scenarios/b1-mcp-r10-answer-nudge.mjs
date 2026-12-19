// B1 MCP round 10: the nudges a human's answers queue and what question_pull does to them (TS test question-answer-nudge-purge).
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("mcp-question-pull-drops-the-queued-answer-nudges-of-the-questions-it-consumes-and-keeps-every-other-queued-entry-while-a-lone-answer-nudge-is-delivered", "with a manager mid-turn, three answered questions each queue one nudge naming its title among a human entry, question_pull returns all three as consumed and leaves only the human entry queued, a repeat pull is empty, and a lone answer to an idle manager's question is delivered as a turn naming its title with nothing queued and pulled whole", ["question_ask", "question_pull", "POST /api/questions/:id/answer", "GET /api/sessions/:id/queue", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const ask = async (m, title) => (await m.orch.call("question_ask", { title, body: "b", type: "decision", options: ["a", "b"] })).data.questionId;
    const queue = async (id) => (await c.api.get(`/api/sessions/${id}/queue`)).json.pending.map((q) => q.text);
    const titles = ["Ship v2 now?", "Roll back first?", "Notify on-call?"];
    const ids = [];
    for (const t of titles) ids.push(await ask(mgr, t));
    c.check("(setup) the three questions are filed", ids.every((x) => typeof x === "string"), JSON.stringify(ids));

    c.status("(setup) the manager is given a long turn", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: "FAKE:SLEEP 20000" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id))?.busy === true, { what: "the manager busy", timeoutMs: 10000 });
    c.status("(setup) the first question is answered", await c.api.post(`/api/questions/${ids[0]}/answer`, { chosenOption: "a", note: "go" }), 200);
    c.status("(setup) a human entry is queued between the answers", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: "UNRELATED HUMAN ENTRY MUST SURVIVE" }), 200);
    c.status("(setup) the second question is answered", await c.api.post(`/api/questions/${ids[1]}/answer`, { chosenOption: "b", note: "go" }), 200);
    c.status("(setup) the third question is answered", await c.api.post(`/api/questions/${ids[2]}/answer`, { chosenOption: "a", note: "go" }), 200);
    const held = await queue(mgr.sess.id);
    c.eq("(setup) four entries are held: one nudge naming each title and the human entry", [held.length, titles.map((t) => held.filter((x) => x.includes(t)).length), held.filter((x) => x.includes("UNRELATED HUMAN ENTRY")).length], [4, [1, 1, 1], 1]);

    const pulled = (await mgr.orch.call("question_pull", {})).data;
    c.eq("(1) question_pull returns all three answered questions", pulled.questions.map((x) => x.questionId).sort(), ids.slice().sort());
    const states = await Promise.all(ids.map(async (id) => (await c.api.get(`/api/questions/${id}`)).json.state));
    c.eq("(1) and all three are consumed", states, ["consumed", "consumed", "consumed"]);
    const left = await queue(mgr.sess.id);
    c.eq("(2) only the human entry is still queued, byte for byte as it was: the three nudges of the consumed questions are gone", left, held.filter((x) => x.includes("UNRELATED HUMAN ENTRY MUST SURVIVE")));
    c.eq("(3) a repeat pull is empty", (await mgr.orch.call("question_pull", {})).data.questions, []);

    const idle = await c.manager();
    await c.idle(idle.sess.id);
    const lone = await ask(idle, "Deploy now?");
    c.status("(setup) the lone question is answered", await c.api.post(`/api/questions/${lone}/answer`, { chosenOption: "a", note: "go" }), 200);
    await waitFor(() => c.promptsOf(idle.sess.id).some((t) => t.includes("Deploy now?")), { what: "the nudge reaching the idle manager", timeoutMs: 30000 });
    c.eq("(4) the lone answer's nudge was delivered as a turn and nothing is queued", await queue(idle.sess.id), []);
    c.eq("(4) and the pull still returns that answer whole", (await idle.orch.call("question_pull", {})).data.questions.map((x) => [x.questionId, x.chosenOption]), [[lone, "a"]]);
  }),
];

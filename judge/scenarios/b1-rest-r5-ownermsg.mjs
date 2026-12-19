// B1 REST round 5, owner messages left without a disposition (TS test owner-message-park-disposition): the composer route opens an episode on a manager, idle_report surfaces it once, and a disposition tool call closes it first.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const warningFor = (u, more = "") => `An owner message arrived at ${u.at} (${u.ageMinutes}m ago) and no card/escalation/question followed: "${u.excerpt}"${more}. If you answered it in chat, fine; otherwise file it now.`;

export default [
  S("rest-owner-message-episode-opens-on-the-composer-surfaces-once-at-park-and-is-closed-by-a-disposition", "a manager's composer turns open one episode that keeps the first message and counts the rest and is surfaced once by idle_report waiting or done, never by working, with a bounded excerpt and an audit row that carries lengths only, and a card or a request filed first closes it while a refused disposition does not", ["POST /api/sessions/:id/input", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const T = c.mcp(mgr.sess, "loom-tasks");
    await T.init();
    const id = mgr.sess.id;
    const said = [];
    let reports = 0;
    const owner = async (text) => {
      said.push(text);
      c.status(`(setup) the composer accepts "${text.slice(0, 20)}"`, await c.api.post(`/api/sessions/${id}/input`, { text }), 200);
      await waitFor(async () => c.promptsOf(id).some((t) => t.includes(text)) && (await c.sessionRow(id)).busy === false, { what: `"${text.slice(0, 20)}" reached the manager and its turn ended`, timeoutMs: 30000 });
    };
    const idle = async (state) => {
      reports += 1;
      return (await mgr.orch.call("idle_report", { state })).data;
    };
    const quiet = (r) => r.recorded === true && !("unhandledOwnerMessage" in r) && !("warning" in r);

    const none = await idle("waiting");
    c.eq("(S1) idle_report waiting with no owner message carries neither the episode nor the warning", [none.recorded, quiet(none)], [true, true]);

    await owner("the real ask");
    const one = await idle("waiting");
    const u1 = one.unhandledOwnerMessage;
    c.eq("(S2) the surfaced episode carries the first message, a count of one and an age of zero minutes", [u1?.excerpt, u1?.count, u1?.ageMinutes, typeof u1?.at], ["the real ask", 1, 0, "string"]);
    c.eq("(S2) the warning is exactly the addressed sentence naming the excerpt, with no more-count for a single message", one.warning, warningFor(u1));
    const again = await idle("waiting");
    c.eq("(S3) a second park with no new owner message surfaces nothing", quiet(again), true);

    await owner("the REAL request");
    await owner("ok");
    await owner("thanks");
    const three = await idle("waiting");
    c.eq("(S5) three owner messages surface the first one with a count of three", [three.unhandledOwnerMessage?.excerpt, three.unhandledOwnerMessage?.count], ["the REAL request", 3]);
    c.eq("(S5) and the warning ends with the two-more count", three.warning, warningFor(three.unhandledOwnerMessage, " (+2 more)"));

    await owner("still open");
    const working = await idle("working");
    c.eq("(S6) working neither surfaces the episode", quiet(working), true);
    const later = await idle("waiting");
    c.eq("(S6) nor closes it: a later waiting still surfaces the untouched episode", [later.unhandledOwnerMessage?.excerpt, later.unhandledOwnerMessage?.count], ["still open", 1]);

    await owner("closing thought");
    const done = await idle("done");
    c.eq("(S7) done surfaces an open episode too", done.unhandledOwnerMessage?.excerpt, "closing thought");
    const events = (await c.api.get(`/api/orchestration/events?managerId=${id}`)).json.filter((e) => e.kind === "idle_report" && e.detail?.state === "done");
    c.eq("(S8) the audit row for that report carries the excerpt's length and age and never its text", [events.length, events[0]?.detail?.unhandledOwnerMessageLength, events[0]?.detail?.unhandledOwnerMessageAgeMinutes, JSON.stringify(events[0] ?? {}).includes("closing thought")], [1, "closing thought".length, 0, false]);

    const long = "L".repeat(400);
    await owner(long);
    const bounded = await idle("waiting");
    c.eq("(R6) a 400 character owner message is stored as its first 300 characters plus an ellipsis", bounded.unhandledOwnerMessage?.excerpt, `${"L".repeat(300)}…`);

    await owner("file this as a card");
    const card = await T.call("tasks_create", { title: "feat(judge): owner disposition card", body: "b", priority: "p2" });
    c.eq("(M1) tasks_create succeeds", [card.isError, typeof card.data?.id], [false, "string"]);
    c.eq("(M1) and closes the episode before any park", quiet(await idle("waiting")), true);

    await owner("ask me about it");
    const asked = (await mgr.orch.call("question_ask", { title: "judge disposition question", body: "b" })).data;
    c.eq("(M3) question_ask files a request", typeof asked.questionId, "string");
    c.eq("(M3) and closes the episode", quiet(await idle("waiting")), true);

    await owner("resolve me");
    const bogus = await mgr.orch.call("question_resolve", { questionId: "no-such-question" });
    c.eq("(M6) a question_resolve for an unknown request answers an error", typeof bogus.data?.error, "string");
    const kept = await idle("waiting");
    c.eq("(M6) and the refused disposition did NOT close the episode", [kept.unhandledOwnerMessage?.excerpt, kept.unhandledOwnerMessage?.count], ["resolve me", 1]);

    const rows = (await c.api.get(`/api/orchestration/events?managerId=${id}`)).json.filter((e) => e.kind === "idle_report");
    const text = JSON.stringify(rows);
    c.eq("(S8) across every idle_report audit row of this manager, whatever its state, none carries any owner text, the 400 character one included", [rows.length, said.filter((t) => t.length >= 8 && text.includes(t.slice(0, 40)))], [reports, []]);
  }),
];

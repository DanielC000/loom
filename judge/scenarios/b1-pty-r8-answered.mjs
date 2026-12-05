// B1 pty round 8, the answered-stuck watchdog (TS tests answered-stuck-watcher and answered-stuck-nudge-purge): a question a human answered and its manager has not pulled for 15 minutes is re-nudged once.
// The age is planted: the judge's own second writer rewrites `answered_at` of the questions it created in one transaction (lib/legacy-db.mjs `editLive`), so every question is old or young for the same tick.
// The watcher ticks every 5 s (own daemon, LOOM_IDLE_WATCH_INTERVAL_MS at its floor). A negative is anchored to an event: the snoozed manager's own nudge, a later tick after it is released, judged every other question again.
import { waitFor } from "../lib/client.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { calm, queueOf } from "../lib/idle.mjs";
import { afterQueued, notesOf, occurrencesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const TAG = "[loom:answered-stuck]";
const TRIGGER = "[loom:deferred-trigger]";
const WATCH_ENV = { LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const nudgeText = (title) => `${TAG} Your decision "${title}" was answered a while ago but you haven't pulled it — call question_pull to fetch it.`;
const nudgesOf = (c, id) => notesOf(c.promptsOf(id), TAG).map((n) => n.split("[loom:mint-time]")[0].trim());
const headsOf = (c, id) => nudgesOf(c, id).map((n) => n.split(TRIGGER)[0].trim());
const ask = async (m, title, extra = { type: "decision", options: ["a", "b"] }) => (await m.orch.call("question_ask", { title, body: "judge body", ...extra })).data.questionId;
const answer = async (c, id) => c.status(`(setup) question ${id} is answered`, await c.api.post(`/api/questions/${id}/answer`, { chosenOption: "a", note: "go" }), 200);
const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
const backdate = (c, ages) => editLive(c, (db) => {
  db.exec("BEGIN");
  const set = db.prepare("UPDATE questions SET answered_at = ? WHERE id = ?");
  for (const [id, minutes] of Object.entries(ages)) set.run(minutesAgo(minutes), id);
  db.exec("COMMIT");
});
const soon = (fn, what, timeoutMs = 60000) => waitFor(fn, { what, timeoutMs }).catch(() => undefined);

export default [
  S("pty-answered-question-its-manager-has-not-pulled-for-fifteen-minutes-draws-one-re-nudge-each-and-none-for-a-young-pending-consumed-or-notice-question-a-snoozed-paused-or-done-manager", "a manager with two answered questions older than fifteen minutes is told each once by title, the questions answered five minutes ago, still pending, already pulled or filed as a notice are not, and a manager that snoozed itself, one that was paused and one that reported done are told nothing until each is released and then are told", ["question_ask", "question_pull", "idle_report", "POST /api/questions/:id/answer", "POST /api/orchestration/pause", "POST /api/orchestration/resume"], async (c) => {
    const m1 = await c.manager();
    const held = { snoozed: await c.manager(await c.project(c.uniq("snooze"))), paused: await c.manager(await c.project(c.uniq("pause"))), done: await c.manager(await c.project(c.uniq("done"))) };
    for (const m of [m1, ...Object.values(held)]) await c.idle(m.sess.id);
    const q = {};
    q.consumed = await ask(m1, "Already pulled?");
    await answer(c, q.consumed);
    c.eq("(setup) the first question is pulled, so it is consumed", (await m1.orch.call("question_pull", {})).data.questions.map((x) => x.questionId), [q.consumed]);
    q.stuckA = await ask(m1, "Ship it?");
    q.stuckB = await ask(m1, "Roll back first?");
    q.young = await ask(m1, "Rename the flag?");
    q.pending = await ask(m1, "Still waiting?");
    q.notice = await ask(m1, "Status update", { type: "notice" });
    const titles = { snoozed: "Snoozed decision?", paused: "Paused decision?", done: "Done decision?" };
    for (const [k, m] of Object.entries(held)) q[k] = await ask(m, titles[k]);
    c.check("(setup) every question is filed", Object.values(q).every((id) => typeof id === "string"), JSON.stringify(q));
    const tasks = c.mcp(m1.sess, "loom-tasks");
    await tasks.init();
    const bind = async (title, key) => {
      const t = (await c.api.post(`/api/projects/${m1.p.id}/tasks`, { title, body: "judge body" })).json;
      const r = await tasks.call("tasks_update", { id: t.id, deferredUntilEvent: { kind: "request-answered", key } });
      c.check(`(setup) ${title}: the trigger is stored`, !r.isError && r.data?.deferredUntilEvent?.key === key, JSON.stringify(r.data).slice(0, 300));
      return t.id;
    };
    const cardA = await bind("feat(judge): waits on the first stuck request", q.stuckA);
    const cardB = await bind("feat(judge): waits on the second stuck request", q.stuckB);
    for (const id of [q.stuckA, q.stuckB, q.young, q.snoozed, q.paused, q.done]) await answer(c, id);
    const idleState = async (m, state) => { const r = (await m.orch.call("idle_report", state === "waiting" ? { state, minutes: 600 } : { state })).data; c.check(`(setup) idle_report ${state} is accepted`, !r.error, JSON.stringify(r)); };
    await idleState(held.snoozed, "waiting");
    await idleState(held.done, "done");
    c.status("(setup) the third manager is paused", await c.api.post("/api/orchestration/pause", { scope: held.paused.sess.id }), 200);
    c.onDone(() => c.api.post("/api/orchestration/resume", { scope: held.paused.sess.id }));
    const states = await Promise.all(Object.values(q).map(async (id) => (await c.api.get(`/api/questions/${id}`)).json.state));
    c.eq("(setup) six questions are answered, one is consumed, one pending and one a notice", states.slice().sort(), ["answered", "answered", "answered", "answered", "answered", "answered", "consumed", "notice", "pending"]);
    for (const m of [m1, ...Object.values(held)]) await calm(c, m.sess.id);

    backdate(c, Object.fromEntries([...Object.entries(q).map(([k, id]) => [id, k === "young" ? 5 : 40])]));
    await soon(() => nudgesOf(c, m1.sess.id).length >= 2, "the two re-nudges of the first manager");
    await afterQueued(c, m1.sess.id);
    const twoStuck = [nudgeText("Ship it?"), nudgeText("Roll back first?")].sort();
    c.eq("the first manager is told its two stuck questions, each once and by title, whole", headsOf(c, m1.sess.id).sort(), twoStuck);
    const lineOf = (title) => notesOf([nudgesOf(c, m1.sess.id).find((n) => n.startsWith(nudgeText(title))) ?? ""], TRIGGER);
    c.eq("each of the two nudges carries one deferred-trigger line, naming the card bound to its own question and not the other's", [[lineOf("Ship it?").length, lineOf("Ship it?")[0]?.includes(`card ${cardA} `), lineOf("Ship it?")[0]?.includes(cardB)], [lineOf("Roll back first?").length, lineOf("Roll back first?")[0]?.includes(`card ${cardB} `), lineOf("Roll back first?")[0]?.includes(cardA)]], [[1, true, false], [1, true, false]]);
    for (const m of Object.values(held)) await afterQueued(c, m.sess.id);
    c.eq("the snoozed, paused and done managers are told nothing though a tick judged their stuck questions", [held.snoozed, held.paused, held.done].map((m) => nudgesOf(c, m.sess.id).length), [0, 0, 0]);

    const stillSilent = async (m, what) => { await afterQueued(c, m.sess.id); c.eq(`(own release) the ${what} manager has been told nothing at the moment before its own release`, nudgesOf(c, m.sess.id).length, 0); };
    await stillSilent(held.paused, "paused");
    c.status("(setup) the paused manager is resumed", await c.api.post("/api/orchestration/resume", { scope: held.paused.sess.id }), 200);
    await soon(() => nudgesOf(c, held.paused.sess.id).length >= 1, "the re-nudge of the paused manager once it is resumed");
    c.eq("(control) the paused manager is told its question once it is resumed", nudgesOf(c, held.paused.sess.id), [nudgeText(titles.paused)]);
    c.eq("(control) the snoozed and the done managers, judged by every tick since, are still told nothing", [held.snoozed, held.done].map((m) => nudgesOf(c, m.sess.id).length), [0, 0]);
    await stillSilent(held.done, "done");
    await idleState(held.done, "working");
    await soon(() => nudgesOf(c, held.done.sess.id).length >= 1, "the re-nudge of the done manager once it reports working");
    c.eq("(control) the done manager is told its question once it reports working", nudgesOf(c, held.done.sess.id), [nudgeText(titles.done)]);
    c.eq("(control) the snoozed manager, judged by every tick since, is still told nothing", nudgesOf(c, held.snoozed.sess.id).length, 0);
    await stillSilent(held.snoozed, "snoozed");
    await idleState(held.snoozed, "working");
    await soon(() => nudgesOf(c, held.snoozed.sess.id).length >= 1, "the re-nudge of the snoozed manager once it reports working");
    c.eq("(control) the snoozed manager is told its question once it reports working", nudgesOf(c, held.snoozed.sess.id), [nudgeText(titles.snoozed)]);
    c.eq("(later ticks) the first manager is still told each stuck question once, the young, pending, consumed and notice ones never", headsOf(c, m1.sess.id).sort(), twoStuck);
  }, { own: true, env: WATCH_ENV }),

  S("pty-question-pull-drops-the-answered-stuck-re-nudge-still-queued-for-a-busy-manager-and-keeps-an-unrelated-queued-entry", "a busy manager holding the watchdog's re-nudge of a stuck answered question and an unrelated human line loses the re-nudge when it pulls that question, keeps the human line byte for byte, and is never told to pull the question afterwards", ["question_ask", "question_pull", "POST /api/questions/:id/answer", "POST /api/sessions/:id/input"], async (c) => {
    const m = await c.manager();
    await c.idle(m.sess.id);
    const id = await ask(m, "Stuck decision?");
    await answer(c, id);
    await calm(c, m.sess.id);
    c.status("(setup) the manager is told to sleep", await c.api.post(`/api/sessions/${m.sess.id}/input`, { text: "FAKE:SLEEP 45000" }), 200);
    await waitFor(async () => (await c.sessionRow(m.sess.id)).busy === true, { what: "the manager busy" });
    const human = c.uniq("UNRELATED").toUpperCase();
    c.status("(setup) an unrelated line is queued behind the turn", await c.api.post(`/api/sessions/${m.sess.id}/input`, { text: human }), 200);
    backdate(c, { [id]: 40 });
    const held = async () => (await queueOf(c, m.sess.id)).map((e) => e.text);
    await soon(async () => (await held()).some((t) => t.includes(TAG)), "the watchdog's re-nudge queued behind the manager's turn");
    const before = await held();
    c.eq("(setup) the re-nudge for the stuck question is held beside the human line", [before.filter((t) => t.includes(nudgeText("Stuck decision?"))).length, before.filter((t) => t.includes(human)).length], [1, 1]);
    c.eq("question_pull returns the stuck question and it is consumed", [(await m.orch.call("question_pull", {})).data.questions.map((x) => x.questionId), (await c.api.get(`/api/questions/${id}`)).json.state], [[id], "consumed"]);
    const after = await held();
    c.eq("only the human line is still queued, byte for byte: the re-nudge of the consumed question is gone", after, before.filter((t) => t.includes(human)));
    await waitFor(async () => (await c.sessionRow(m.sess.id)).busy === false, { what: "the manager's sleep ending", timeoutMs: 90000, intervalMs: 500 });
    await waitFor(() => occurrencesOf(c.promptsOf(m.sess.id), human) > 0, { what: "the human line reaching the manager", timeoutMs: 60000 });
    await afterQueued(c, m.sess.id);
    c.eq("the manager was never told to pull the question after it had", occurrencesOf(c.promptsOf(m.sess.id), TAG), 0);
  }, { own: true, env: WATCH_ENV }),
];

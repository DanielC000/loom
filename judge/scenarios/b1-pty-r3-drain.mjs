// B1 pty round 3: how queued messages drain into a busy engine (TS tests composer-input-sender-coalesce, pty-agent-coalesce-byte-accounting).
// The engine is held busy with FAKE:SLEEP, so everything sent meanwhile is queued, and the turns the fake engine receives afterwards are read.
import { waitFor } from "../lib/client.mjs";
import { holdBusy, queueOf, turnsAfter } from "../lib/drain.mjs";
import { S } from "../lib/runner.mjs";

const BAR = "────────";

export default [
  S("pty-composer-entries-queued-behind-a-busy-session-drain-as-one-turn-in-send-order", "two messages typed into a busy session through the web composer's input route wait in its queue as two entries and reach the engine as ONE turn, in send order, joined by the visible separator bar", ["POST /api/sessions/:id/input", "GET /api/sessions/:id/queue"], async (c) => {
    const p = await c.project(c.uniq("composer"));
    const agent = await c.agent(p.id);
    c.status("(setup) the agent's startup prompt is set, so the session takes a first turn", await c.api.post(`/api/agents/${agent.id}`, { startupPrompt: "Please start." }), 200);
    const sess = await c.session(agent.id);
    await c.idle(sess.id);
    await holdBusy(c, sess.id, "composer-phase");
    const send = async (text) => c.status(`(setup) ${text} is typed into the composer route`, await c.api.post(`/api/sessions/${sess.id}/input`, { text }), 200);
    await send("COMPOSER-ONE please double-check the schema");
    await send("COMPOSER-TWO and run the migration after that");
    c.eq("(setup) both entries wait in the queue, in send order", (await queueOf(c, sess.id)).map((q) => q.text), ["COMPOSER-ONE please double-check the schema", "COMPOSER-TWO and run the migration after that"]);
    const turns = await turnsAfter(c, sess.id, "composer-phase", "COMPOSER-TWO");
    const holding = (n) => turns.findIndex((t) => t.includes(n));
    c.eq("both composer entries arrived in one turn", [turns.length, holding("COMPOSER-ONE"), holding("COMPOSER-TWO")], [1, 0, 0]);
    const turn = turns[0] ?? "";
    c.check("the first entry comes first and the separator bar sits between them", turn.indexOf("COMPOSER-ONE") < turn.indexOf(BAR) && turn.indexOf(BAR) < turn.indexOf("COMPOSER-TWO"), turn);

    await c.idle(sess.id);
    await holdBusy(c, sess.id, "composer-phase-2");
    await send("COMPOSER-THREE and then wrap up");
    c.status("(setup) the end-of-session request, a human line queued with no sender, is made right behind it", await c.api.post(`/api/sessions/${sess.id}/end`, {}), 200);
    c.eq("(setup) both wait in the queue, the composer line first", (await queueOf(c, sess.id)).map((q) => (q.text.startsWith("COMPOSER-THREE") ? "line" : q.text.startsWith("Run the /loom-session-end skill") ? "end request" : "other")), ["line", "end request"]);
    const later = await turnsAfter(c, sess.id, "composer-phase-2", "loom-session-end skill");
    const at = (n) => later.findIndex((t) => t.includes(n));
    c.eq("the senderless end request does not join the composer line's turn: the line comes alone, the request in the next turn", [later.length, at("COMPOSER-THREE"), at("loom-session-end skill")], [2, 0, 1]);
  }),

  S("pty-stopping-a-busy-session-clears-its-queue-and-nothing-queued-is-ever-delivered", "stopping a busy session that has a message waiting in its queue empties that queue at once, the waiting message never reaches the engine, and a message typed while the stop is under way is not delivered either", ["POST /api/sessions/:id/stop", "GET /api/sessions/:id/queue"], async (c) => {
    const p = await c.project(c.uniq("stopq"));
    const agent = await c.agent(p.id);
    c.status("(setup) the agent's startup prompt is set", await c.api.post(`/api/agents/${agent.id}`, { startupPrompt: "Please start." }), 200);
    const sess = await c.session(agent.id);
    await c.idle(sess.id);
    c.status("(setup) the engine is told to ignore Ctrl-C, so the stop's interrupt ends the turn instead of the process", await c.api.post(`/api/sessions/${sess.id}/input`, { text: "FAKE:IGNORE_INT" }), 200);
    const boot = c.bootOf(sess.id);
    const mine = () => c.eventsOfBoot(boot);
    await waitFor(() => mine().some((e) => e.ev === "prompt" && e.prompt === "FAKE:IGNORE_INT"), { what: "engine armed to ignore Ctrl-C" });
    await waitFor(async () => (await c.sessionRow(sess.id))?.busy === false, { what: "idle again" });
    await holdBusy(c, sess.id, "stop-queue-phase", 2500);
    c.status("(setup) a message is typed behind the busy turn", await c.api.post(`/api/sessions/${sess.id}/input`, { text: "BETA-QUEUED-BEHIND" }), 200);
    c.eq("(setup) it waits in the queue", (await queueOf(c, sess.id)).map((q) => q.text), ["BETA-QUEUED-BEHIND"]);
    c.status("the session is stopped", await c.api.post(`/api/sessions/${sess.id}/stop`, {}), 200);
    c.eq("the queue is empty as soon as the stop is accepted", await queueOf(c, sess.id), []);
    await waitFor(() => mine().some((e) => e.ev === "sleep-end"), { what: "the interrupted turn ended" });
    await waitFor(async () => (await c.sessionRow(sess.id))?.busy === false, { what: "the engine idle again, its Stop hook seen" });
    const idleLate = await c.api.post(`/api/sessions/${sess.id}/input`, { text: "DELTA-IDLE-DURING-STOP" });
    c.check("(setup) the engine really survived the stop's Ctrl-C and the session was still live and idle when it was typed", mine().some((e) => e.ev === "sigint-ignored") && (await c.sessionRow(sess.id))?.processState === "live", JSON.stringify(idleLate.json));
    c.eq("a message typed while the stop is under way and the engine is idle is not delivered either", idleLate.json.delivered, false);
    await waitFor(async () => (await c.sessionRow(sess.id))?.processState !== "live", { what: "the session stopped", timeoutMs: 40000 });
    c.check("neither message ever reached the engine", !c.promptsOf(sess.id).some((t) => t.includes("BETA-QUEUED-BEHIND") || t.includes("DELTA-IDLE-DURING-STOP")), JSON.stringify(c.promptsOf(sess.id).map((t) => t.slice(0, 60))));
  }),

  S("pty-same-sender-run-stops-before-the-member-whose-joined-length-would-pass-the-byte-bound", "with the same-sender coalescing bounds set to 10 messages and 200 characters, five queued messages of 40 characters each from one manager (200 characters before joining, 248 once the separators are counted) reach the worker as one turn of the first four and a second turn of the fifth", ["worker_message", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    await holdBusy(c, w.id, "bytes-phase");
    const bodies = [1, 2, 3, 4, 5].map((n) => `BYTE${n}`.padEnd(20, "-"));
    for (const text of bodies) await mgr.orch.call("worker_message", { workerSessionId: w.id, text });
    const queue = await queueOf(c, w.id);
    c.eq("(setup) five entries wait, each exactly 40 characters long with the manager's tag, so they add up to the bound before joining", [queue.length, queue.map((q) => q.text.length)], [5, [40, 40, 40, 40, 40]]);
    const turns = await turnsAfter(c, w.id, "bytes-phase", "BYTE5");
    const at = (n) => turns.findIndex((t) => t.includes(`BYTE${n}-`));
    c.eq("the first four share one turn and the fifth has the next one", [at(1), at(2), at(3), at(4), at(5), turns.length], [0, 0, 0, 0, 1, 2]);
  }, { own: true, env: { LOOM_AGENT_COALESCE_MAX_COUNT: "10", LOOM_AGENT_COALESCE_MAX_BYTES: "200" } }),
];

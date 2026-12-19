// B1 pty round 10, the event-trigger dispatcher (TS test event-trigger-dispatch): a trigger on worker_report wakes its target, or spawns an agent, with the matched events framed as a [loom:trigger] block, once for a burst, only for its own project and kind, never for a disabled trigger and never for history from before it was created.
// The dispatcher ticks every 60 s from the daemon's start (not configurable), so the wait for a fire is up to a minute; a trigger that must NOT fire is judged by the same tick that fired triggers created around it.
import { waitFor } from "../lib/client.mjs";
import { isIso, turnsWith } from "../lib/busy-turn.mjs";
import { S } from "../lib/runner.mjs";

const soon = (fn, what) => waitFor(fn, { what, timeoutMs: 150000 }).catch(() => undefined);
const FENCE = "```json\n";
const CLOSE = "\n```";
const eventsOf = (turn) => {
  const from = turn.indexOf(FENCE);
  const to = turn.lastIndexOf(CLOSE);
  try { return from >= 0 && to > from ? JSON.parse(turn.slice(from + FENCE.length, to)) : null; } catch { return null; }
};
const firedOf = async (c, id) => (await c.api.get("/api/orchestration/events?kinds=event_trigger_fired")).json.filter((e) => e.managerSessionId === id);
const head = (n, kind) => `[loom:trigger] ${n} orchestration event(s) of kind '${kind}' matched this trigger.\n\n`;

export default [
  S("pty-event-trigger-wakes-or-spawns-with-the-matched-events-whole-once-for-a-burst-and-skips-another-project-a-disabled-trigger-an-unrelated-kind-and-history", "an event trigger on worker_report whose project is the manager's wakes that manager once, without restarting it, with a [loom:trigger] block that is exactly the three worker_report events reported after the trigger was made, in order and with their own detail, and neither the report made before it nor the wake_me of the same worker; a null-project trigger made after it wakes its target the same way; a spawn trigger starts a fresh session of its agent whose first prompt is that block; a trigger of another project and a disabled trigger wake their targets not at all, and the firing triggers have moved their watermarks and been stamped fired", ["POST /api/event-triggers", "worker_report", "wake_me", "events_search"], async (c) => {
    const mgr = await c.manager();
    const other = await c.manager();
    const disabled = await c.manager();
    const witness = await c.manager();
    for (const m of [mgr, other, disabled, witness]) await c.idle(m.sess.id);
    const spawnAgent = await c.agent(mgr.p.id);
    const w = await c.worker(mgr, { title: "feat(judge): reports for the trigger" });
    await c.idle(w.id);
    const wm = await w.mcp();
    const wt = await w.mcp("loom-tasks");
    const say = c.uniq("TRIG").toUpperCase();
    const summaries = { history: `${say} history`, one: `${say} one`, two: `${say} two`, three: `${say} three` };
    const report = async (summary) => c.check(`(setup) the worker's report "${summary}" is accepted`, !(await wm.call("worker_report", { status: "progress", summary })).isError, summary);
    await report(summaries.history);

    const make = async (body) => (await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "wake", ...body })).json;
    const own = await make({ projectId: mgr.p.id, targetSessionId: mgr.sess.id });
    const foreign = await make({ projectId: other.p.id, targetSessionId: other.sess.id });
    const off = await make({ projectId: mgr.p.id, targetSessionId: disabled.sess.id, enabled: false });
    const spawning = await make({ projectId: mgr.p.id, mode: "spawn", agentId: spawnAgent.id });
    const anywhere = await make({ projectId: null, targetSessionId: witness.sess.id });
    c.check("(setup) the five triggers are made", [own, foreign, off, spawning, anywhere].every((t) => typeof t.id === "string"), JSON.stringify([own, foreign, off, spawning, anywhere]).slice(0, 300));
    c.eq("(setup) the last trigger is not tied to a project and the third is disabled", [anywhere.projectId, off.enabled], [null, false]);
    const bootsBefore = c.bootCount(mgr.sess.id);

    await report(summaries.one);
    await report(summaries.two);
    await report(summaries.three);
    c.check("(setup) the worker schedules a wake, an event of another kind in the manager's project", !(await wt.call("wake_me", { delaySeconds: 3600, note: "an event of another kind" })).isError);

    const spawned = async () => (await c.api.get("/api/sessions")).json.filter((s) => s.agentId === spawnAgent.id);
    await soon(async () => turnsWith(c, mgr.sess.id, "[loom:trigger]").length > 0 && turnsWith(c, witness.sess.id, "[loom:trigger]").length > 0 && (await spawned()).length > 0, "the three enabled triggers firing");
    const child = (await spawned())[0];
    await soon(() => child && c.promptsOf(child.id).some((t) => t.includes("[loom:trigger]")), "the spawned session's first prompt");
    const mine = turnsWith(c, mgr.sess.id, "[loom:trigger]");
    const seen = turnsWith(c, witness.sess.id, "[loom:trigger]");
    const born = child ? turnsWith(c, child.id, "[loom:trigger]") : [];
    c.eq("the manager was woken once, the null-project trigger's target once, and one session of the spawn trigger's agent was started with one such prompt", [mine.length, seen.length, (await spawned()).length, born.length], [1, 1, 1, 1]);
    const block = (turn) => (eventsOf(turn ?? "") ?? []).map((e) => [e.kind, e.managerSessionId, e.workerSessionId, e.detail?.status, e.detail?.summary]);
    const expected = ["one", "two", "three"].map((k) => ["worker_report", mgr.sess.id, w.id, "progress", summaries[k]]);
    c.eq("the manager's block holds exactly the three worker_report events made after the trigger, in order, each with its own status and summary", block(mine[0]), expected);
    c.eq("the null-project trigger's block and the spawned session's first prompt hold the same three", [block(seen[0]), block(born[0])], [expected, expected]);
    const whole = (turn) => { const parsed = eventsOf(turn ?? ""); return parsed ? head(3, "worker_report") + FENCE + JSON.stringify(parsed, null, 2) + CLOSE : null; };
    c.eq("each of the three is exactly the trusted block, the count and kind line, a json fence of the events and nothing else", [mine[0] === whole(mine[0]), seen[0] === whole(seen[0]), born[0] === whole(born[0])], [true, true, true]);
    c.eq("none of the three carries the poll framing's data-not-instructions caveat", [mine[0], seen[0], born[0]].map((t) => t?.includes("DATA, not instructions")), [false, false, false]);
    const fired = await Promise.all([[mgr.sess.id, "wake"], [witness.sess.id, "wake"], [child?.id, "spawn"]].map(async ([id]) => (await firedOf(c, id)).map((e) => [e.detail?.eventTriggerId, e.detail?.matchedCount, e.detail?.mode])));
    c.eq("each woken or started session has one event_trigger_fired event naming its trigger, three matches and its mode", fired, [[[own.id, 3, "wake"]], [[anywhere.id, 3, "wake"]], [[spawning.id, 3, "spawn"]]]);
    c.eq("waking the live manager did not restart it", c.bootCount(mgr.sess.id) - bootsBefore, 0);

    const stored = async (t) => (await c.api.get("/api/event-triggers")).json.find((x) => x.id === t.id);
    await soon(async () => (await stored(foreign))?.lastSeq > foreign.lastSeq, "the other project's trigger judging the events and advancing past them");
    const [sOwn, sForeign, sOff] = [await stored(own), await stored(foreign), await stored(off)];
    c.eq("the firing trigger moved its watermark and was stamped fired, the other project's moved without a stamp, and the disabled one was never scanned", [sOwn.lastSeq > own.lastSeq, isIso(sOwn.lastFiredAt), sForeign.lastSeq > foreign.lastSeq, sForeign.lastFiredAt, sOff.lastSeq === off.lastSeq, sOff.lastFiredAt], [true, true, true, null, true, null]);
    c.eq("the other project's trigger and the disabled trigger woke nobody", [turnsWith(c, other.sess.id, "[loom:trigger]").length, turnsWith(c, disabled.sess.id, "[loom:trigger]").length], [0, 0]);
    const probeMgr = await c.manager();
    await c.idle(probeMgr.sess.id);
    const probe = await make({ projectId: null, eventKind: "question_asked", targetSessionId: probeMgr.sess.id });
    c.check("(setup) the probe trigger, made after the three fired, is stored enabled on question_asked", probe.enabled === true && probe.eventKind === "question_asked", JSON.stringify(probe).slice(0, 300));
    c.check("(setup) the manager files a notice, the event only the probe matches", !(await probeMgr.orch.call("question_ask", { title: `${say} probe`, body: "judge body", type: "notice" })).isError);
    await soon(() => turnsWith(c, probeMgr.sess.id, "[loom:trigger]").length > 0, "the probe firing, a dispatcher tick after the first three fired");
    c.eq("(control) the probe fired once, on a tick that came after the three triggers fired", turnsWith(c, probeMgr.sess.id, "[loom:trigger]").length, 1);
    const throttled = (await c.api.get("/api/orchestration/events?kinds=event_trigger_throttled")).json.filter((e) => [own.id, anywhere.id, spawning.id].includes(e.detail?.eventTriggerId));
    const later = await Promise.all([mgr.sess.id, witness.sess.id, child?.id].map(async (id) => (await firedOf(c, id)).length));
    c.eq("on that later tick no matched trigger fired or was throttled for the same three reports again, and none was woken or started twice", [throttled.length, later, turnsWith(c, mgr.sess.id, "[loom:trigger]").length, turnsWith(c, witness.sess.id, "[loom:trigger]").length, (await spawned()).length], [0, [1, 1, 1], 1, 1, 1]);

  }, { own: true }),
];

// B1 pty round 10, wake_me (TS test wake): the refusals of a bad schedule, the per-session cap, a scoped cancel, and a due wake that fires once as a turn of its own, resumes a stopped session first, and for a busy session reaches the engine only after its turn.
// The wake watcher ticks every 5 s (own daemon, LOOM_WAKE_INTERVAL_MS at its floor); the shortest wake is 30 s. A wake that must NOT fire is judged by a later tick that fired its siblings, due at the same instant.
import { waitFor } from "../lib/client.mjs";
import { rawArrivalIndex, rawInputOf } from "../lib/engine-events.mjs";
import { isIso, sleepBusy, turnsWith } from "../lib/busy-turn.mjs";
import { S } from "../lib/runner.mjs";

const OPTS = { own: true, env: { LOOM_WAKE_INTERVAL_MS: "5000" } };
const soon = (fn, what, timeoutMs = 90000) => waitFor(fn, { what, timeoutMs }).catch(() => undefined);
const errorOf = (r) => r.data?.error ?? null;
const listed = async (m) => (await m.call("wake_list", {})).data;
const idOf = (w) => w.wakeId ?? w.id;
const delayOf = (w) => Date.parse(w?.wakeAt) - Date.parse(w?.createdAt);
const byId = (list, m) => list.find((w) => idOf(w) === m.wakeId);
const eventsOf = async (c, kind, id) => (await c.api.get(`/api/orchestration/events?kinds=${kind}`)).json.filter((e) => e.managerSessionId === id);
const HEAD = "[loom:wake] Your scheduled wake-up (set ";
const tailOf = (note) => `) fired. Your note: "${note}". If you were waiting on a process or condition, check it now.`;
const framed = (turn, note) => {
  const end = turn.indexOf(tailOf(note));
  return turn.startsWith(HEAD) && end > 0 ? { setAt: turn.slice(HEAD.length, end), rest: turn.slice(end + tailOf(note).length) } : null;
};
const NOTE_REQUIRED = "note (or reason) is required (it's the message you'll be re-prompted with on wake)";

export default [
  S("pty-wake-me-refuses-a-wake-under-thirty-seconds-or-over-a-day-or-without-a-note-or-with-two-fire-times-or-an-eleventh-pending-wake-and-lets-only-its-own-session-cancel-it", "wake_me refuses a delay of ten seconds, one of twenty-five hours, a blank note, no note, a call with neither a delay nor a time, one with both, and an eleventh pending wake of one session, each by its own message and scheduling nothing, accepts a reason in place of a note and lets an explicit delay win over minutes, and a wake of one session cannot be cancelled by another but is by its own", ["wake_me", "wake_list", "wake_cancel", "events_search"], async (c) => {
    const v = await c.manager();
    const other = await c.manager();
    const wakes = c.mcp(v.sess, "loom-tasks"); await wakes.init();
    const foreign = c.mcp(other.sess, "loom-tasks"); await foreign.init();
    const at = new Date(Date.now() + 3600000).toISOString();
    const bad = {
      early: await wakes.call("wake_me", { delaySeconds: 10, note: "too soon" }),
      late: await wakes.call("wake_me", { delaySeconds: 25 * 3600, note: "too late" }),
      blank: await wakes.call("wake_me", { delaySeconds: 60, note: "   " }),
      noNote: await wakes.call("wake_me", { delaySeconds: 60 }),
      neither: await wakes.call("wake_me", { note: "no time" }),
      both: await wakes.call("wake_me", { delaySeconds: 60, wakeAt: at, note: "two times" }),
      minutesAndAt: await wakes.call("wake_me", { minutes: 2, wakeAt: at, note: "two times" }),
    };
    c.eq("a delay under thirty seconds is refused by its own message", errorOf(bad.early), "wake must be at least 30s out (use it to wait, not to poll)");
    c.eq("a delay over a day is refused by its own message", errorOf(bad.late), "wake must be within 86400s (~24h); for longer cadences use a schedule");
    c.eq("a blank note and a missing note are refused by the same message", [errorOf(bad.blank), errorOf(bad.noNote)], [NOTE_REQUIRED, NOTE_REQUIRED]);
    c.eq("a call with neither a delay nor a time, one with both and one with minutes and a time are each refused by the same message", [errorOf(bad.neither), errorOf(bad.both), errorOf(bad.minutesAndAt)], Array(3).fill("provide exactly one of delaySeconds/minutes or wakeAt"));
    c.eq("none of the seven refused calls scheduled anything and none filed a wake_scheduled event", [(await listed(wakes)).length, (await eventsOf(c, "wake_scheduled", v.sess.id)).length], [0, 0]);

    const made = [];
    for (let i = 0; i < 10; i++) made.push((await wakes.call("wake_me", { delaySeconds: 3600 + i, note: `pending ${i}` })).data);
    const pending = await listed(wakes);
    c.check("ten wakes are accepted, each with an id", made.every((m) => typeof m.wakeId === "string"), JSON.stringify(made).slice(0, 300));
    c.eq("each fire time is exactly its delay after the time the daemon recorded the wake at and the call returned the listed fire time", made.map((m, i) => [delayOf(byId(pending, m)), byId(pending, m)?.wakeAt === m.wakeAt]), made.map((m, i) => [(3600 + i) * 1000, true]));
    c.eq("the ten are all pending and each filed a wake_scheduled event", [pending.length, (await eventsOf(c, "wake_scheduled", v.sess.id)).length], [10, 10]);
    c.eq("the eleventh pending wake is refused by its own message", errorOf(await wakes.call("wake_me", { delaySeconds: 4000, note: "one too many" })), "too many pending wakes (max 10); cancel one first");
    c.eq("another session cannot cancel one of these wakes", (await foreign.call("wake_cancel", { wakeId: made[0].wakeId })).data.cancelled, false);
    c.eq("the wake is still pending after the foreign cancel", (await listed(wakes)).filter((w) => idOf(w) === made[0].wakeId).length, 1);
    c.eq("its own session cancels it", (await wakes.call("wake_cancel", { wakeId: made[0].wakeId })).data.cancelled, true);
    c.eq("with one cancelled the eleventh is accepted", typeof (await wakes.call("wake_me", { delaySeconds: 4000, note: "room again" })).data.wakeId, "string");

    const reasoned = await foreign.call("wake_me", { delaySeconds: 60, reason: "REASONED" });
    const explicit = await foreign.call("wake_me", { minutes: 5, delaySeconds: 90, note: "explicit delay wins" });
    const mine = await listed(foreign);
    c.eq("a reason is kept as the wake's note", mine.filter((w) => idOf(w) === reasoned.data.wakeId).map((w) => w.note), ["REASONED"]);
    c.eq("an explicit delay of ninety seconds wins over five minutes", delayOf(byId(mine, explicit.data)), 90000);
  }, OPTS),

  S("pty-wake-fires-once-each-as-a-turn-of-its-own-after-thirty-seconds-skips-a-cancelled-and-a-later-one-resumes-a-stopped-session-and-waits-out-a-busy-sessions-turn", "three wakes of an idle manager due together fire once each, each as a turn of its own carrying its own note in the whole wake text with a set time exactly the time the daemon recorded the wake at, without restarting the live manager, a cancelled wake and one due in an hour do not fire and the one-shot wakes have left the list, a wake due for a stopped manager resumes it and is delivered to the resumed engine once, and a wake due while its session sleeps in a turn has left the list and filed its fired event and a queued record but reaches the engine only after that turn", ["wake_me", "wake_cancel", "wake_list", "events_search", "POST /api/sessions/:id/stop"], async (c) => {
    const idle = await c.manager();
    const busy = await c.manager();
    const parked = await c.manager();
    for (const m of [idle, busy, parked]) await c.idle(m.sess.id);
    const wakes = c.mcp(idle.sess, "loom-tasks"); await wakes.init();
    const later = c.mcp(busy.sess, "loom-tasks"); await later.init();
    const away = c.mcp(parked.sess, "loom-tasks"); await away.init();
    const notes = { a: c.uniq("WAKEA").toUpperCase(), b: c.uniq("WAKEB").toUpperCase(), c: c.uniq("WAKEC").toUpperCase(), d: c.uniq("WAKED").toUpperCase(), far: c.uniq("WAKEFAR").toUpperCase(), held: c.uniq("WAKEHELD").toUpperCase(), parked: c.uniq("WAKEPARKED").toUpperCase() };
    await sleepBusy(c, busy.sess, 100000);
    const bootsBefore = c.bootCount(idle.sess.id);
    const made = {};
    for (const k of ["a", "b", "c", "d"]) made[k] = (await wakes.call("wake_me", { delaySeconds: 30, note: notes[k] })).data;
    const far = (await wakes.call("wake_me", { delaySeconds: 3600, note: notes.far })).data;
    const heldWake = (await later.call("wake_me", { delaySeconds: 30, note: notes.held })).data;
    const parkedWake = (await away.call("wake_me", { delaySeconds: 30, note: notes.parked })).data;
    const pending = await listed(wakes);
    c.check("(setup) all seven wakes are accepted", [...Object.values(made), far, heldWake, parkedWake].every((m) => typeof m.wakeId === "string"), JSON.stringify([made, far, heldWake, parkedWake]).slice(0, 300));
    c.eq("(setup) the fourth wake is cancelled by its own session", (await wakes.call("wake_cancel", { wakeId: made.d.wakeId })).data.cancelled, true);
    c.status("(setup) the third manager is stopped before its wake is due", await c.api.post(`/api/sessions/${parked.sess.id}/stop`, { mode: "graceful" }), 200);
    await soon(async () => (await c.sessionRow(parked.sess.id)).processState === "exited", "the stopped manager exiting");

    await soon(() => ["a", "b", "c"].every((k) => turnsWith(c, idle.sess.id, notes[k]).length > 0), "the three due wakes reaching the idle manager");
    const turns = c.promptsOf(idle.sess.id);
    c.eq("each of the three wakes reached the manager once, in a turn that holds no other wake", ["a", "b", "c"].map((k) => [turnsWith(c, idle.sess.id, notes[k]).length, turns.filter((t) => t.includes(notes[k]) && t.split("[loom:wake]").length - 1 === 1).length]), [[1, 1], [1, 1], [1, 1]]);
    const frames = ["a", "b", "c"].map((k) => framed(turnsWith(c, idle.sess.id, notes[k])[0] ?? "", notes[k]));
    c.eq("each wake's turn is the whole wake text and nothing else", frames.map((f) => f?.rest), ["", "", ""]);
    c.eq("each wake was due exactly thirty seconds after its recorded time and its turn names that recorded time as its set time", ["a", "b", "c"].map((k, i) => [delayOf(byId(pending, made[k])), isIso(frames[i]?.setAt), frames[i]?.setAt === byId(pending, made[k])?.createdAt]), Array(3).fill([30000, true, true]));
    c.eq("the three fired wakes filed three wake_fired events and the manager's live engine was not restarted", [(await eventsOf(c, "wake_fired", idle.sess.id)).length, c.bootCount(idle.sess.id) - bootsBefore], [3, 0]);
    c.eq("the three one-shot wakes and the cancelled one have left the list while the wake due in an hour is still pending and has not reached the manager", [(await listed(wakes)).map(idOf), turns.filter((t) => t.includes(notes.far)).length], [[far.wakeId], 0]);
    c.eq("the cancelled wake never reached the manager though a tick that fired its siblings judged it", turns.filter((t) => t.includes(notes.d)).length, 0);

    await soon(async () => (await eventsOf(c, "wake_fired", busy.sess.id)).length > 0, "the wake_fired event of the sleeping session");
    const bootEvents = c.eventsOfBoot(c.bootOf(busy.sess.id));
    c.eq("(setup) the held wake fired while the session was still asleep", bootEvents.some((e) => e.ev === "sleep-end"), false);
    c.eq("a wake that fired into a sleeping session is no longer listed and no byte of it has reached its engine's input", [await listed(later), rawInputOf(bootEvents).includes(notes.held)], [[], false]);
    const queued = (await c.api.get("/api/orchestration/events?kinds=session_message_queued")).json.filter((e) => typeof e.detail?.text === "string" && e.detail.text.includes(notes.held));
    c.eq("the held wake was recorded as one queued message of the agent kind for the sleeping session", [queued.length, queued[0]?.workerSessionId, queued[0]?.detail?.kind], [1, busy.sess.id, "agent"]);
    await soon(() => turnsWith(c, parked.sess.id, notes.parked).length > 0, "the stopped manager's wake reaching its resumed engine");
    c.eq("the stopped manager was resumed by its wake, which reached the resumed engine once, filed one wake_fired event and left the list", [c.bootCount(parked.sess.id), turnsWith(c, parked.sess.id, notes.parked).length, (await eventsOf(c, "wake_fired", parked.sess.id)).length, (await c.api.get(`/api/sessions/${parked.sess.id}/wakes`)).json], [2, 1, 1, []]);

    await soon(() => turnsWith(c, busy.sess.id, notes.held).length > 0, "the held wake reaching the engine after its sleep");
    c.eq("once its turn ends the held wake reached the engine once and was filed fired once", [turnsWith(c, busy.sess.id, notes.held).length, (await eventsOf(c, "wake_fired", busy.sess.id)).length], [1, 1]);
    const after = c.eventsOfBoot(c.bootOf(busy.sess.id));
    c.check("the held wake's first byte reached the engine's input after its sleeping turn ended", after.findIndex((e) => e.ev === "sleep-end") >= 0 && rawArrivalIndex(after, notes.held) > after.findIndex((e) => e.ev === "sleep-end"), `sleep-end at ${after.findIndex((e) => e.ev === "sleep-end")}, arrival at ${rawArrivalIndex(after, notes.held)}`);
  }, OPTS),
];

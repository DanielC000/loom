// B1 pty round 13, the human-submit hold's scope (TS test pty-human-submit-hold-scope, its race case): a line a human types into the raw terminal while an unrelated turn is in flight holds
// back the daemon's own queued messages past that turn's Stop, until the human's own turn has run. The hold bound is raised far above the scenario's length (LOOM_HUMAN_SUBMIT_CONFIRM_HOLD_MS)
// so that only a hook can clear it. The human's own turn is a sleep too, so the order of its end against the arrival of the queued message is a whole turn apart, not a race.
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { Feed } from "../lib/feed.mjs";
import { rawArrivalIndex, sleeping } from "../lib/engine-events.mjs";
import { sleepBusy } from "../lib/busy-turn.mjs";
import { queueOf } from "../lib/idle.mjs";
import { occurrencesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const ENV = { LOOM_HUMAN_SUBMIT_CONFIRM_HOLD_MS: "300000" };
const HUMAN_SLEEP_MS = 3000;
const sleepEnds = (events) => events.flatMap((e, i) => (e.ev === "sleep-end" ? [i] : []));

export default [
  S("pty-message-queued-behind-a-turn-and-a-human-line-typed-during-it-is-delivered-only-after-the-humans-own-turn-has-ended", "a manager's message queued behind a worker's sleeping turn, after a human typed a sleeping line into its terminal, reaches the engine only once the human's own turn has ended", ["worker_message", "WS /ws/term/:id stdin", "GET /api/sessions/:id/queue"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const w = await c.worker(mgr, { title: "feat(judge): human line during a turn" });
    await c.idle(w.id);
    const tag = { human: c.uniq("HUMANTYPED").toUpperCase(), loom: c.uniq("LOOMQUEUED").toUpperCase() };
    const events = () => c.eventsOfBoot(c.bootOf(w.id));

    await sleepBusy(c, w, 12000);
    const viewer = await new Feed(`${c.daemon.wsBase}/ws/term/${w.id}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => viewer.close());
    await viewer.next((x) => x?.type === "geometry", { what: "the viewer's geometry frame" });
    viewer.send({ type: "stdin", data: `FAKE:SLEEP ${HUMAN_SLEEP_MS} ${tag.human}\r` });
    await waitFor(() => rawArrivalIndex(events(), tag.human) >= 0, { what: "the human's line reaching the engine's stdin", timeoutMs: 20000 });
    c.eq("(setup) the human's line arrived while the first turn was still asleep, so it waits behind that turn in the engine", sleeping(events()), true);
    const sent = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: tag.loom })).data;
    c.eq("(setup) the manager's message is held, not delivered", sent.delivered, false);
    c.eq("(setup) it is in the worker's queue exactly once", (await queueOf(c, w.id)).filter((q) => q.text.includes(tag.loom)).length, 1);

    await waitFor(() => occurrencesOf(c.promptsOf(w.id), tag.loom) > 0, { what: "the queued message reaching the worker as a turn", timeoutMs: 90000 });
    const ev = events();
    const ends = sleepEnds(ev);
    c.eq("the engine slept twice and ended both: the first turn's sleep and the human's", ends.length, 2);
    c.eq("the turns ran in order: the first sleep, the human's line, then the manager's message", c.promptsOf(w.id).filter((p) => p.includes("FAKE:SLEEP 12000") || p.includes(tag.human) || p.includes(tag.loom)).map((p) => (p.includes(tag.human) ? "human" : p.includes(tag.loom) ? "loom" : "first")), ["first", "human", "loom"]);
    c.check("the manager's message reached the engine's stdin only after the human's own sleep had ended, not after the first turn's Stop", rawArrivalIndex(ev, tag.loom) > ends[1], `arrival ${rawArrivalIndex(ev, tag.loom)}, sleep ends ${ends}`);
    c.eq("and it was delivered once", occurrencesOf(c.promptsOf(w.id), tag.loom), 1);
  }, { own: true, env: ENV }),
];

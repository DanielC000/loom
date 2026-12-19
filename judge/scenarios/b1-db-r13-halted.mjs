// B1 DB round 13, a halted manager recycle whose predecessor is killed while the wakes fault stays planted (TS test recycle-halted-successor-self-recycles, sections 7 and 8).
// The hard stop archives the predecessor on exit, as the TS test's explicit archive does; the banner then un-archives it.
import { waitFor } from "../lib/client.mjs";
import { forwardRefusal, halted, liveRefusal, orphanBanner, triggerCount, unplant, wakesOf } from "../lib/halted-recycle.mjs";
import { eventsOf, nextOf, rowOf } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";

const blockedOf = async (c, a) => (await eventsOf(c, "recycle_self_recycle_blocked")).filter((e) => e.managerSessionId === a.sess.id);
const forwardFailedOf = async (c, b) => (await eventsOf(c, "recycle_reattempt_failed")).filter((e) => e.managerSessionId === b.id && e.detail?.source === "forward-settle");

async function successorAndPredecessor(c, note) {
  const { a, b, wake } = await halted(c, note);
  const haltFailed = (await eventsOf(c, "recycle_ownership_transfer_failed")).filter((e) => e.managerSessionId === b.id);
  c.eq("(setup) the recycle halted: one transfer-failed event under the successor, naming the predecessor", [haltFailed.length, haltFailed[0]?.workerSessionId], [1, a.sess.id]);
  await waitFor(async () => (await rowOf(c, b.id))?.reachedReadyAt, { what: "the successor reaching ready", timeoutMs: 40000 });
  const bOrch = c.mcp({ id: b.id, boot: () => c.bootOf(b.id) }, "loom-orchestration");
  await bOrch.init();
  return { a, b, wake, bOrch };
}
const stopPredecessor = async (c, a) => {
  c.status("(setup) the halted predecessor is hard-stopped", await c.api.post(`/api/sessions/${a.sess.id}/stop`, { mode: "hard" }), 200);
  await waitFor(async () => (await rowOf(c, a.sess.id))?.processState !== "live", { what: "the predecessor leaving live", timeoutMs: 20000 });
  const archived = await c.api.get(`/api/archived-sessions/${a.sess.id}`);
  c.eq("(setup) the predecessor is no longer live and its exit archived it", [(await rowOf(c, a.sess.id))?.processState, archived.status, archived.json?.id], ["exited", 200, a.sess.id]);
};

export default [
  own("db-halted-recycle-a-killed-and-archived-predecessor-that-stays-split-gets-an-orphaned-fleet-banner-and-one-blocked-event", "a halted manager's successor whose predecessor was killed and archived while the wakes fault stays planted is refused with the whole forward-settle text, the predecessor is un-archived with the orphaned-fleet banner and gets exactly one dead-channel blocked event, every further attempt is refused the same way, files another forward-settle failure but no further blocked event, and once the fault is removed the recycle settles it", ["recycle_me", "POST /api/sessions/:id/stop", "GET /api/sessions", "GET /api/archived-sessions/:id", "GET /api/sessions/:id/wakes", "GET /api/orchestration/events"], async (c) => {
    const { a, b, wake, bOrch } = await successorAndPredecessor(c, "wake of the archived predecessor");
    await stopPredecessor(c, a);

    const first = (await bOrch.call("recycle_me", { continuationPrompt: "successor: killed predecessor, attempt 1" })).data;
    c.eq("the first self-recycle is refused with the whole forward-settle text, banner claimed", first.error, forwardRefusal(a.sess.id));
    c.eq("no session is recycled from the refused successor", (await c.api.get("/api/sessions")).json.filter((x) => x.recycledFrom === b.id).length, 0);
    const blocked = await blockedOf(c, a);
    c.eq("exactly one blocked event is filed under the predecessor, on the dead channel, naming the successor", [blocked.length, blocked[0]?.workerSessionId, blocked[0]?.detail?.blockedSuccessorId, blocked[0]?.detail?.predecessorLive], [1, b.id, b.id, false]);
    const row = await rowOf(c, a.sess.id);
    c.eq("the predecessor carries the whole orphaned-fleet banner and was un-archived so it shows on the rail", [row?.lastError, row?.archivedAt ?? null, (await c.api.get("/api/sessions")).json.some((s) => s.id === a.sess.id)], [orphanBanner(a.sess.id, b.id), null, true]);
    const failed1 = await forwardFailedOf(c, b);
    c.eq("one forward-settle failure naming the wakes step is filed under the successor", [failed1.length, failed1[0]?.workerSessionId, failed1[0]?.detail?.failedSteps], [1, a.sess.id, ["wakes"]]);
    c.eq("the halt is unchanged: the wake is still the predecessor's and no resolved marker exists", [(await wakesOf(c, a.sess.id)).map((w) => w.id), (await wakesOf(c, b.id)).length, (await eventsOf(c, "recycle_ownership_transfer_resolved")).filter((e) => e.workerSessionId === a.sess.id).length], [[wake.id], 0, 0]);

    const second = (await bOrch.call("recycle_me", { continuationPrompt: "successor: killed predecessor, attempt 2" })).data;
    c.eq("the second attempt is refused with the same whole text", second.error, forwardRefusal(a.sess.id));
    c.eq("the repeat filed no further blocked event but a second forward-settle failure", [(await blockedOf(c, a)).length, (await forwardFailedOf(c, b)).length], [1, 2]);

    unplant(c);
    c.eq("(setup) the planted trigger is removed", triggerCount(c), 0);
    const ok = (await bOrch.call("recycle_me", { continuationPrompt: "successor: killed predecessor, fault gone" })).data;
    const cNext = await nextOf(c, b.id);
    c.eq("(control) with the fault gone the same recycle settles the dead predecessor and carries the wake on", [ok.error ?? null, ok.newManagerSessionId === cNext.id, (await eventsOf(c, "recycle_ownership_transfer_resolved")).filter((e) => e.workerSessionId === a.sess.id).length, (await wakesOf(c, cNext.id)).map((w) => w.id)], [null, true, 1, [wake.id]]);
  }),

  own("db-halted-recycle-a-live-channel-block-does-not-suppress-the-dead-channel-banner-after-the-predecessor-dies", "a halted successor refused while its predecessor is live files one live-channel blocked event and no banner, and after the predecessor is killed the next refusal files its own dead-channel event and stamps the banner, a further dead attempt files no third event, and the two channels together are two events", ["recycle_me", "POST /api/sessions/:id/stop", "GET /api/sessions", "GET /api/archived-sessions/:id", "GET /api/orchestration/events"], async (c) => {
    const { a, b, bOrch } = await successorAndPredecessor(c, "wake of the two-channel pair");
    c.eq("(setup) the predecessor is live while the successor's first attempt is made", (await rowOf(c, a.sess.id))?.processState, "live");
    const live = (await bOrch.call("recycle_me", { continuationPrompt: "successor: two channels, attempt 1 (live)" })).data;
    c.eq("the attempt while the predecessor is live is refused with the whole live-channel text", live.error, liveRefusal(a.sess.id));
    const liveBlocked = await blockedOf(c, a);
    const rowLive = await rowOf(c, a.sess.id);
    c.eq("one live-channel blocked event is filed and the predecessor carries no banner", [liveBlocked.length, liveBlocked[0]?.detail?.predecessorLive, rowLive?.lastError ?? null], [1, true, null]);

    await stopPredecessor(c, a);
    const dead = (await bOrch.call("recycle_me", { continuationPrompt: "successor: two channels, attempt 2 (dead)" })).data;
    c.eq("the attempt after the predecessor died is refused with the whole forward-settle text", dead.error, forwardRefusal(a.sess.id));
    const afterDead = await blockedOf(c, a);
    const rowDead = await rowOf(c, a.sess.id);
    c.eq("the live-channel event did not suppress the dead channel: a second event on the dead channel, the banner stamped, the predecessor un-archived", [afterDead.map((e) => e.detail?.predecessorLive).sort(), rowDead?.lastError, rowDead?.archivedAt ?? null], [[false, true], orphanBanner(a.sess.id, b.id), null]);

    const failedDead = await forwardFailedOf(c, b);
    c.eq("one forward-settle failure naming the wakes step is filed for the still-split dead attempt", [failedDead.length, failedDead[0]?.workerSessionId, failedDead[0]?.detail?.failedSteps], [1, a.sess.id, ["wakes"]]);
    const again = (await bOrch.call("recycle_me", { continuationPrompt: "successor: two channels, attempt 3 (dead again)" })).data;
    c.eq("a repeat on the dead channel is refused the same way and files no third event", [again.error, (await blockedOf(c, a)).length], [forwardRefusal(a.sess.id), 2]);
  }),
];

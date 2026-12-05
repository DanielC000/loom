// B1 DB round 18, the boot reconcile of a recycle settle the restart lost (TS test recycle-settle-lost-to-restart, sections B and F).
// The restart is the judge's real SIGKILL of the daemon. The successor never started (the engine withholds SessionStart); the predecessor is either resumable (B) or has lost its engine transcript (F).
// Knobs: the successor's ready fallback and the settle watch are an hour long, so nothing but the boot reconcile can decide the lineage.
import fs from "node:fs";
import path from "node:path";
import { settleMarker, softWait, wakesOf } from "../lib/halted-recycle.mjs";
import { bootedWithheld, eventsOf, nextOf, rowOf, withholdSessionStart } from "../lib/never-started.mjs";
import { S } from "../lib/runner.mjs";

const KNOBS = { LOOM_READY_FALLBACK_MS: "3600000", LOOM_READY_FALLBACK_ABSOLUTE_CEILING_MS: "3600000", LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS: "3600000" };
const COVERS = ["recycle_me", "wake_me", "GET /api/sessions", "GET /api/archived-sessions/:id", "GET /api/orchestration/events", "GET /api/sessions/:id/wakes"];

const under = async (c, kinds, id) => (await eventsOf(c, kinds)).filter((e) => e.managerSessionId === id);
const transcriptsOf = (c, engineSessionId) => {
  const root = path.join(c.daemon.sandboxHome, ".claude", "projects");
  return fs.readdirSync(root).map((dir) => path.join(root, dir, `${engineSessionId}.jsonl`)).filter((f) => fs.existsSync(f));
};

/** A live manager with one wake, recycled into a successor whose engine never sends SessionStart. */
async function recycledIntoSilence(c, note) {
  const a = await c.manager();
  const tasks = c.mcp(a.sess, "loom-tasks");
  await tasks.init();
  c.check("(setup) the manager's wake is scheduled", !(await tasks.call("wake_me", { minutes: 600, note })).isError);
  const lift = withholdSessionStart(c);
  const result = (await a.orch.call("recycle_me", { continuationPrompt: "successor: lost settle" })).data;
  const b = await nextOf(c, a.sess.id);
  await bootedWithheld(c, b.id);
  c.eq("(setup) the recycle answered and the wake moved to the successor", [result.error ?? null, (await wakesOf(c, b.id)).map((w) => w.note), (await wakesOf(c, a.sess.id)).length], [null, [note], 0]);
  c.eq("(setup) the predecessor's settle marker names the successor, which never reached ready", [settleMarker(c, a.sess.id), (await rowOf(c, b.id))?.reachedReadyAt ?? null], [b.id, null]);
  return { a, b, note, lift };
}

export default [
  S("db-recycle-boot-a-silent-successor-with-a-resumable-predecessor-hands-the-fleet-back-and-nudges-it", "a crash while a recycle's successor never started, the predecessor having an engine transcript, makes the next boot unlink and archive the successor, move the wake back, resume the predecessor, file one fleet-recovered event, clear the settle marker and deliver one recycle-failed nudge", COVERS, async (c) => {
    const { a, b, note, lift } = await recycledIntoSilence(c, "wake of the recovered lineage");
    lift();
    const boots = c.bootCount(a.sess.id);
    await c.daemon.crashAndRestart();
    await softWait(async () => (await under(c, "recycle_fleet_recovered", a.sess.id)).length > 0, { what: "the fleet-recovered event after the restart", timeoutMs: 60000 });
    const recovered = await under(c, "recycle_fleet_recovered", a.sess.id);
    c.eq("exactly one fleet-recovered event names the dead successor, the predecessor live again and no reparented worker", [recovered.length, recovered[0]?.detail], [1, { deadSuccessorId: b.id, oldStillLive: true, reparentedWorkers: 0 }]);
    c.check("the predecessor's engine is booted again by the restarted daemon", await c.bootAfter(a.sess.id, boots, { timeoutMs: 60000 }).then(() => true, () => false));
    const nudge = `[loom:recycle-failed] a recycle settle for this session was lost to a daemon restart (card 08c81809) — your successor ${b.id.slice(0, 8)} never reached SessionStart; your workers/wakes/questions are back on you — re-read worker_list to continue.`;
    c.check("the resumed predecessor is given the recycle-failed nudge naming the successor", await softWait(() => c.promptsOf(a.sess.id).filter((p) => p.includes(nudge)).length === 1, { what: "the nudge reaching the resumed predecessor", timeoutMs: 60000 }), `${c.engineTimeline(a.sess.id)} ready=${(await c.sessionRow(a.sess.id))?.reachedReadyAt} busy=${(await c.sessionRow(a.sess.id))?.busy}`);
    const prow = await rowOf(c, a.sess.id);
    c.eq("the predecessor is live again and the settle marker is cleared", [prow?.processState, settleMarker(c, a.sess.id)], ["live", null]);
    c.eq("the wake is back on the predecessor and the successor holds none", [(await wakesOf(c, a.sess.id)).map((w) => w.note), (await wakesOf(c, b.id)).length], [[note], 0]);
    const brow = await rowOf(c, b.id);
    c.eq("the successor is unlinked and archived, no longer on the live list", [brow?.recycledFrom ?? null, (await c.api.get("/api/sessions")).json.some((s) => s.id === b.id), (await c.api.get(`/api/archived-sessions/${b.id}`)).status], [null, false, 200]);
    c.eq("the successor carries the recycle-failed reason and one retirement event names it and the predecessor", [brow?.lastError, (await under(c, "recycle_successor_retired", a.sess.id)).map((e) => [e.workerSessionId, e.detail])], [`[loom:recycle-failed] this session never reached ready — its recycle predecessor ${a.sess.id.slice(0, 8)} has recovered (or remains) the fleet owner; this session is not resumable.`, [[b.id, { predecessorId: a.sess.id }]]]);
    c.eq("no stranded event was filed for the predecessor", (await under(c, "recycle_fleet_stranded_across_restart", a.sess.id)).length, 0);
  }, { own: true, env: KNOBS }),

  S("db-recycle-boot-a-silent-successor-and-a-predecessor-without-a-transcript-leaves-the-fleet-stranded-with-a-visible-banner", "a crash while a recycle's successor never started, the predecessor's engine transcript having been removed, makes the next boot file one stranded event naming the successor, show the predecessor exited on the live list with the orphaned-fleet banner, clear the settle marker, leave the wake on the successor and the successor linked", COVERS, async (c) => {
    const { a, b, note } = await recycledIntoSilence(c, "wake of the stranded lineage");
    const engineId = (await c.sessionRow(a.sess.id))?.engineSessionId;
    c.eq("(setup) the predecessor has exactly one engine transcript", transcriptsOf(c, engineId).length, 1);
    await c.daemon.killEditStart(() => { for (const f of transcriptsOf(c, engineId)) fs.rmSync(f); });
    c.eq("(setup) the transcript is gone", transcriptsOf(c, engineId).length, 0);
    await softWait(async () => (await under(c, "recycle_fleet_stranded_across_restart", a.sess.id)).length > 0, { what: "the stranded event after the restart", timeoutMs: 60000 });
    const stranded = await under(c, "recycle_fleet_stranded_across_restart", a.sess.id);
    c.eq("exactly one stranded event names the successor", [stranded.length, stranded[0]?.detail], [1, { deadSuccessorId: b.id }]);
    const banner = `[loom:orphaned-fleet] A recycle settle for this session was lost to a daemon restart (card 08c81809) — its successor ${b.id.slice(0, 8)} never reached SessionStart, and this predecessor is also not resumable. No automatic owner exists for its fleet; a human must intervene.`;
    const listed = (await c.api.get("/api/sessions")).json.find((s) => s.id === a.sess.id);
    c.eq("the predecessor is on the live list, exited, with the whole banner", [listed?.processState, listed?.lastError], ["exited", banner]);
    c.eq("the settle marker is cleared and no fleet-recovered event exists", [settleMarker(c, a.sess.id), (await under(c, "recycle_fleet_recovered", a.sess.id)).length], [null, 0]);
    c.eq("the wake stays on the successor, which stays linked to the predecessor", [(await wakesOf(c, b.id)).map((w) => w.note), (await wakesOf(c, a.sess.id)).length, (await rowOf(c, b.id))?.recycledFrom], [[note], 0, a.sess.id]);
  }, { own: true, env: KNOBS }),
];

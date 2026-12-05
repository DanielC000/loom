// B1 idle-worker round 7 (TS test idle-worker-watcher case c, the manager's own idle message about a usage-capped worker). The TS case reads that message with `?? ""` and tests `!/unreported/`, so it
// passes with no message at all; here the message must exist and must be the live-but-not-stranded copy. The cap is PLANTED in the worker's row with no daemon-wide latch armed: the engine's own cap report
// arms the latch, and while it is armed the idle watcher skips the manager entirely (idle-watcher.ts:471), so the hook route cannot reach the message.
import { waitFor } from "../lib/client.mjs";
import { holdManager, idleWorker } from "../lib/idle.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const MANAGER_ENV = { LOOM_IDLE_NUDGE_MINUTES: "0.04", LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const LIVE_NOT_STRANDED = /^\[loom:idle\] You've been idle ~\d+ min with \d+ actionable task\(s\) pending.*Why are you idle\?/s;

export default [
  S("manager-idle-message-names-a-usage-capped-worker-as-neither-unreported-nor-absent", "an idle manager whose one live worker never reported and is parked by its own usage cap (planted in its row, no daemon-wide latch armed) is sent the idle message for a live worker that is not stranded: it neither calls the worker unreported nor says nobody else watches it nor says there are no live workers, while an idle manager whose one live worker never reported and is not capped is told it is ALSO idle and unreported", ["GET /api/sessions/:id", "worker_spawn"], async (c) => {
    const managers = { stranded: await c.manager(), capped: await c.manager() };
    for (const m of Object.values(managers)) await c.api.post(`/api/projects/${m.p.id}/tasks`, { title: "feat(judge): open card", body: "judge body" });
    const froms = new Map();
    for (const m of Object.values(managers)) {
      await holdManager(c, m, 120000);
      froms.set(m.sess.id, c.promptsOf(m.sess.id).length);
    }
    const workers = { stranded: await idleWorker(c, managers.stranded, "feat(judge): stranded worker"), capped: await idleWorker(c, managers.capped, "feat(judge): capped worker") };
    const until = new Date(Date.now() + 6 * 24 * 3600000).toISOString();
    editLive(c, (db) => db.prepare("UPDATE sessions SET rate_limited_until = ? WHERE id = ?").run(until, workers.capped.id));
    const rows = await Promise.all(Object.values(workers).map((w) => c.sessionRow(w.id)));
    c.eq("(setup) only the capped worker's row carries a usage park, and both workers are live and not busy", rows.map((r) => [!!r.rateLimitedUntil, r.processState, r.busy]), [[false, "live", false], [true, "live", false]]);
    c.eq("(setup) both managers are still asleep once their worker exists, so the idle message can only follow the worker", await Promise.all(Object.values(managers).map(async (m) => (await c.sessionRow(m.sess.id)).busy)), [true, true]);
    const nudgesOf = (m) => notesOf(c.promptsOf(m.sess.id).slice(froms.get(m.sess.id)), "[loom:idle]");
    await waitFor(() => Object.values(managers).every((m) => nudgesOf(m).length >= 1), { what: "an idle message for each manager once its sleep ended", timeoutMs: 150000 }).catch(() => null);
    const n = Object.fromEntries(Object.entries(managers).map(([k, m]) => [k, nudgesOf(m)]));
    c.eq("(setup) each manager was sent an idle message once its sleep ended", [n.stranded.length >= 1, n.capped.length >= 1], [true, true]);
    c.check("(control) the manager of the uncapped worker is told its 1 live worker is ALSO idle and unreported, so this daemon can carry that claim", /your 1 live worker\(s\) are ALSO idle and unreported — nobody else watches this/.test(n.stranded[0] ?? ""), n.stranded[0]);
    const msg = n.capped[0] ?? "";
    c.check("(a) the capped worker's manager is sent the idle message for a live worker that is not stranded", LIVE_NOT_STRANDED.test(msg), msg);
    c.check("(a) it neither calls the worker unreported nor says nobody else watches it nor says there are no live workers", !/unreported|nobody else watches|no live workers/.test(msg), msg);
  }, { own: true, env: MANAGER_ENV }),
];

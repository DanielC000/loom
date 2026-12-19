// B1 DB round 24, a fresh live pty clears the durable "usage-limit auto-resume abandoned" marker (TS test rate-limit-bailed-at-fresh-live-clear, card dfef375f round 4).
// The TS test drives PtyHost.spawn twice in process with onFreshLive wired as in production. Here the marker is PLANTED on an exited session's row (the daemon clears it on every exit, and a daemon restart never delivers an exit, so a stale marker can only meet a resume that way) while the daemon is stopped, and the product's own resume route makes the fresh live pty (the boot does not resume an exited session).
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { exited } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";

const BAILED_AT = "2026-01-02T03:04:05.000Z";
const markerOf = (c, id) => { const db = openRead(c.daemon.loomHome); try { const row = db.prepare("SELECT rate_limit_bailed_at AS markedAt, process_state AS state FROM sessions WHERE id = ?").get(id); return row && { ...row }; } finally { db.close(); } };

export default [
  own("db-a-resumed-session-clears-the-stale-usage-limit-bail-marker-its-predecessor-left", "a session that exited carrying a stale bailed marker keeps it through a daemon boot and loses it when it is resumed and its new pty is live, in the route and in the database file", ["POST /api/sessions/:id/stop", "POST /api/sessions/:id/resume", "GET /api/sessions"], async (c) => {
    const p = await c.project();
    const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name: "bailed-fresh", startupPrompt: "judge bailed fresh" })).json;
    const s = await c.session(agent.id);
    await c.idle(s.id);
    c.status("(setup) the session is stopped", await c.api.post(`/api/sessions/${s.id}/stop`, { mode: "hard" }), 200);
    c.check("(setup) the session exits", await exited(c, s.id, "the session"));
    await downgradeAndBoot(c, (db) => {
      db.prepare("UPDATE sessions SET rate_limit_bailed_at = ? WHERE id = ?").run(BAILED_AT, s.id);
      c.eq("setup (PLANTED): the exited row carries the stale bailed marker", db.prepare("SELECT rate_limit_bailed_at AS m FROM sessions WHERE id = ?").get(s.id)?.m, BAILED_AT);
    });
    c.eq("(premise) the stale marker survives the boot and the session is still exited, read from the DB file (an exited session is archived)", markerOf(c, s.id), { markedAt: BAILED_AT, state: "exited" });

    c.status("the resume is accepted", await c.api.post(`/api/sessions/${s.id}/resume`, {}), 200);
    await waitFor(() => markerOf(c, s.id)?.state === "live", { what: "the resumed session's pty is live", timeoutMs: 40000 });
    const row = await c.sessionRow(s.id);
    c.eq("the live resumed session no longer carries the bailed marker, in the route and in the database file", [row?.processState, row?.rateLimitBailedAt ?? null, markerOf(c, s.id).markedAt], ["live", null, null]);
  }, { own: true }),
];

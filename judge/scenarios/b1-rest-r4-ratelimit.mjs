// B1 REST round 4, usage-limit bail: a session whose repeated quick re-caps made the loop breaker abandon auto-resume is reachable from both human clear routes (TS test rate-limit-bail-rest-reachability), driven with repeated StopFailure hooks and the watcher's own resume.
import { postHook, waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const SETTLE_MS = 3000;
const events = async (c, kind) => (await c.api.get(`/api/orchestration/events?kinds=${kind}`)).json;

export default [
  S("rest-a-bailed-live-session-is-reachable-from-both-human-clear-routes", "a live session whose loop breaker abandoned auto-resume reads parked-by-bail (no park, a bailed marker, one rate_limit_bailed event), and the per-session clear route and the global clear-hold cascade each clear the marker, resume it and replay its held turn, and a never-parked session's clear answers 200", ["POST /api/internal/hook", "POST /api/sessions/:id/rate-limit/clear", "POST /api/usage/clear-hold", "PATCH /api/platform/config"], async (c) => {
    c.status("(setup) a zero reset buffer and a one-recap loop breaker", await c.api.patch("/api/platform/config", { config: { rateLimit: { resetBufferMs: 0, loopBreakerMaxRecaps: 1 } } }), 200);
    const p = await c.project();
    const mk = async (name) => {
      const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name, startupPrompt: "judge held turn" })).json;
      const s = await c.session(agent.id);
      await c.idle(s.id);
      return { ...s, token: c.hookToken(s) };
    };
    const a = await mk("bail-a");
    const b = await mk("bail-b");
    const free = await mk("never-parked");
    const cap = (s) => postHook(c.daemon, s.id, { hook_event_name: "StopFailure", error: "rate_limit", resetsAt: Math.floor(Date.now() / 1000) }, s.token);
    const row = async (s) => c.sessionRow(s.id);
    const replays = (id, since) => c.promptsOf(id).slice(since).reduce((n, t) => n + String(t).split("judge held turn").length - 1, 0);
    const held = { [a.id]: replays(a.id, 0), [b.id]: replays(b.id, 0) };
    for (const s of [a, b]) c.eq("(setup) the first cap is accepted", (await cap(s)).status, 200);
    for (const s of [a, b]) c.check("(setup) the first cap parks the session", !!(await row(s)).rateLimitedUntil, JSON.stringify(await row(s)));
    for (const s of [a, b]) await waitFor(async () => (await row(s)).rateLimitedUntil == null, { what: `the watcher resumes ${s.id}`, timeoutMs: 40000 });
    for (const s of [a, b]) await waitFor(async () => replays(s.id, 0) > held[s.id] && (await row(s)).busy === false, { what: `the watcher's replay reaches ${s.id}'s engine and its turn ends before the re-cap`, timeoutMs: 30000 });
    for (const s of [a, b]) c.eq("(setup) the quick re-cap is accepted", (await cap(s)).status, 200);
    for (const s of [a, b]) await waitFor(async () => (await row(s)).rateLimitBailedAt, { what: `${s.id} bails`, timeoutMs: 20000 });
    const bailedRows = [await row(a), await row(b)];
    c.eq("(setup) both rows are bailed: no park, no deadline, a bailed marker", bailedRows.map((r) => [r.rateLimitedUntil ?? null, r.rateLimitDeadline ?? null, typeof r.rateLimitBailedAt]), [[null, null, "string"], [null, null, "string"]]);
    const bailEvents = (await events(c, "rate_limit_bailed")).filter((e) => [a.id, b.id].includes(e.managerSessionId));
    c.eq("(setup) one rate_limit_bailed event per bailed session names the loop breaker", bailEvents.map((e) => [e.detail?.reason]).sort(), [["loop_breaker"], ["loop_breaker"]]);

    const promptsB = c.promptsOf(b.id).length;
    const clearB = await c.api.post(`/api/sessions/${b.id}/rate-limit/clear`, {});
    c.eq("(A) the per-session clear answers 200 with the bailed marker cleared on the response and the row", [clearB.status, clearB.json?.rateLimitBailedAt, (await row(b)).rateLimitBailedAt ?? null], [200, null, null]);
    const replayedB = await waitFor(() => c.promptsOf(b.id).length > promptsB, { what: "the held turn is re-submitted to the bailed session", timeoutMs: 30000 }).then(() => true, () => false);
    c.check("(A) the held turn reaches the engine again", replayedB, `${c.daemon.stdoutAll.split("\n").filter((l) => l.includes(`[rate-limit-resume] ${b.id}`)).slice(-2).join(" / ")}; busy ${(await row(b)).busy}`);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    c.eq("(A) the held turn was re-submitted exactly once on the cleared session", replays(b.id, promptsB), 1);

    const promptsA = c.promptsOf(a.id).length;
    const hold = await c.api.post("/api/usage/clear-hold", {});
    c.eq("(B) the global clear-hold answers 200 and counts the bailed live session as resumed", [hold.status, hold.json?.resumed >= 1], [200, true]);
    const aFinal = await row(a);
    c.eq("(B) the cascade cleared the bailed-only session's marker and its park columns", [aFinal.rateLimitBailedAt ?? null, aFinal.rateLimitedUntil ?? null, aFinal.rateLimitDeadline ?? null], [null, null, null]);
    await waitFor(() => c.promptsOf(a.id).length > promptsA, { what: "the held turn is re-submitted by the cascade", timeoutMs: 30000 });
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    c.eq("(B) the cascade re-submitted the held turn once", replays(a.id, promptsA), 1);

    const rFree = await c.api.post(`/api/sessions/${free.id}/rate-limit/clear`, {});
    c.eq("(control) clearing a never-parked session answers 200 (whether the idle live session's last turn is replayed is not asserted)", rFree.status, 200);
  }, { own: true, env: { LOOM_RATE_LIMIT_WATCH_INTERVAL_MS: "5000" } }),
];

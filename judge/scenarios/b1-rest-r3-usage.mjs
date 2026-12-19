// B1 REST round 3, the usage-limit refusal of a worker spawn and the manual hold clear that wakes the parked manager (TS test usage-limit-spawn-wake).
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";

export default [
  S("rest-usage-limited-worker-spawn-carries-the-reset-parks-the-manager-and-the-hold-clear-wakes-it", "with the global usage latch holding a known reset, worker_spawn is refused with the reset deadline in its message and no worker, worktree or card move, one worker_spawn_usage_blocked event carries the deadline, the agent, parked true and the task, the manager is parked until that deadline with a later give-up deadline, and POST /api/usage/clear-hold clears the park and the latch and records rate_limit_recovered (manual_global_clear) and usage_latch_cleared (manual_clear_hold)", ["worker_spawn", "POST /api/usage/clear-hold", "GET /api/orchestration/events", "GET /api/sessions"], async (c) => {
    const mgr = await c.manager();
    const dev = await c.agent(mgr.p.id, c.uniq("dev"));
    const task = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): usage limited", columnKey: "backlog" })).json;
    const latch = path.join(c.daemon.loomHome, "tmp", "claude-usage.json");
    const row = async () => c.sessionRow(mgr.sess.id);
    const events = async (kind) => (await c.api.get(`/api/orchestration/events?kinds=${kind}`)).json;
    c.eq("control: with no latch the manager is not parked", (await row()).rateLimitedUntil ?? null, null);

    const resetSeconds = Math.floor((Date.now() + 7 * 60 * 60_000) / 1000);
    const retryAfter = new Date(resetSeconds * 1000).toISOString();
    fs.mkdirSync(path.dirname(latch), { recursive: true });
    fs.writeFileSync(latch, JSON.stringify({ lastRateLimitAt: new Date().toISOString(), lastResetsAt: retryAfter }));
    const spawn = await mgr.orch.call("worker_spawn", { agentId: dev.id, taskId: task.id, kickoffPrompt: "GO" });
    c.eq("(1) the usage-limited spawn is refused and its message carries the reset deadline, not the bare refusal", [spawn.isError || typeof spawn.data?.error === "string", JSON.stringify(spawn.data).includes(retryAfter), JSON.stringify(spawn.data).includes("usage limit active\"")], [true, true, false]);
    c.eq("(1) the refusal moved nothing: the card is still in backlog and the manager has no worker", [(await c.api.get(`/api/projects/${mgr.p.id}/board`)).json.tasks.find((t) => t.id === task.id)?.columnKey, (await c.api.get("/api/sessions")).json.filter((s) => s.parentSessionId === mgr.sess.id).length], ["backlog", 0]);
    const blocked = (await events("worker_spawn_usage_blocked")).filter((e) => e.managerSessionId === mgr.sess.id || JSON.stringify(e).includes(mgr.sess.id));
    c.eq("(1) one worker_spawn_usage_blocked event carries the deadline, the agent, parked true and the task", [blocked.length, blocked[0]?.detail?.retryAfter, blocked[0]?.detail?.agentId, blocked[0]?.detail?.parked, blocked[0]?.taskId], [1, retryAfter, dev.id, true, task.id]);
    const parked = await row();
    c.eq("(2) the manager is parked until the deadline", parked.rateLimitedUntil, retryAfter);
    c.check("(2) and carries an armed give-up deadline later than it", !!parked.rateLimitDeadline && Date.parse(parked.rateLimitDeadline) > Date.parse(retryAfter), JSON.stringify(parked.rateLimitDeadline));

    const clear = await c.api.post("/api/usage/clear-hold", {});
    c.eq("(2) the manual hold clear answers 200, cleared, and resumed at least the parked manager", [clear.status, clear.json?.cleared, clear.json?.resumed >= 1], [200, true, true]);
    const woken = await row();
    c.eq("(2) the park and the give-up deadline are cleared and the latch file is gone", [woken.rateLimitedUntil ?? null, woken.rateLimitDeadline ?? null, fs.existsSync(latch)], [null, null, false]);
    const recovered = (await events("rate_limit_recovered")).filter((e) => JSON.stringify(e).includes(mgr.sess.id));
    c.eq("(2) rate_limit_recovered names the manager and the manual global clear, readable after the teardown", [recovered.length, recovered[0]?.detail?.actor], [1, "manual_global_clear"]);
    const cleared = await events("usage_latch_cleared");
    c.eq("(2) one usage_latch_cleared event is attributed to the manual clear", [cleared.length, cleared[0]?.detail?.actor], [1, "manual_clear_hold"]);
  }, { own: true }),

  S("rest-hold-clear-cascades-to-every-live-parked-session", "POST /api/usage/clear-hold answers cleared with resumed equal to the number of live parked sessions, clears each one's park and give-up deadline, drops the latch and leaves an unparked live session alone", ["POST /api/usage/clear-hold", "worker_spawn"], async (c) => {
    const latch = path.join(c.daemon.loomHome, "tmp", "claude-usage.json");
    const lay = () => { fs.mkdirSync(path.dirname(latch), { recursive: true }); fs.writeFileSync(latch, JSON.stringify({ lastRateLimitAt: new Date().toISOString(), lastResetsAt: new Date(Math.floor((Date.now() + 90 * 60_000) / 1000) * 1000).toISOString() })); };
    const park = async (mgr) => {
      const dev = await c.agent(mgr.p.id, c.uniq("dev"));
      const task = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): parked", columnKey: "backlog" })).json;
      lay();
      await mgr.orch.call("worker_spawn", { agentId: dev.id, taskId: task.id, kickoffPrompt: "GO" });
    };
    const one = await c.manager();
    const two = await c.manager();
    const free = await c.session((await c.agent(one.p.id, c.uniq("free"))).id);
    const three = await c.manager();
    await park(one);
    await park(two);
    await park(three);
    const threeParked = await c.sessionRow(three.sess.id);
    c.eq("(E setup) the third live manager is parked before its stop", !!threeParked.rateLimitedUntil, true);
    c.status("(E) a hard stop of the parked third manager", await c.api.post(`/api/sessions/${three.sess.id}/stop`, { mode: "hard" }), 200);
    const archivedThree = await waitFor(async () => { const r = await c.api.get(`/api/archived-sessions/${three.sess.id}`); return r.status === 200 && r.json?.processState === "exited" ? r.json : null; }, { what: "archived exited manager", timeoutMs: 30000 }).catch(() => null);
    c.eq("(E) the stopped parked manager reads exited with its park and deadline cleared on exit and its last error kept", [archivedThree?.processState, archivedThree?.rateLimitedUntil ?? null, archivedThree?.rateLimitDeadline ?? null, /usage limit active/.test(archivedThree?.lastError ?? "")], ["exited", null, null, true]);
    const freePrompts = (await c.promptsOf(free.id)).length;
    const parkedRows = [await c.sessionRow(one.sess.id), await c.sessionRow(two.sess.id)];
    c.eq("(A setup) both live managers are parked with an armed deadline", parkedRows.map((s) => [!!s.rateLimitedUntil, !!s.rateLimitDeadline]), [[true, true], [true, true]]);
    lay();
    const r = await c.api.post("/api/usage/clear-hold", {});
    c.eq("(A) the cascade answers 200 cleared and resumed exactly the two live parked sessions", [r.status, r.json?.cleared, r.json?.resumed], [200, true, 2]);
    const after = [await c.sessionRow(one.sess.id), await c.sessionRow(two.sess.id)];
    c.eq("(A) each session's park and deadline are cleared and the latch is gone", [after.map((s) => [s.rateLimitedUntil ?? null, s.rateLimitDeadline ?? null]), fs.existsSync(latch)], [[[null, null], [null, null]], false]);
    c.eq("(A) the unparked live session is untouched: still live and nothing was submitted to it", [(await c.sessionRow(free.id)).processState, (await c.promptsOf(free.id)).length], ["live", freePrompts]);
  }, { own: true }),

  S("rest-session-rate-limit-clear-drops-the-park-and-the-latch-and-is-safe-on-any-session", "POST /api/sessions/:id/rate-limit/clear on a parked live manager answers 200 with its park and give-up deadline and last error cleared and drops the global latch, on an unparked session is a harmless 200 and on an unknown id a 404, and POST /api/usage/clear-hold with nothing left parked answers cleared with zero resumed and removes the latch", ["POST /api/sessions/:id/rate-limit/clear", "POST /api/usage/clear-hold"], async (c) => {
    const latch = path.join(c.daemon.loomHome, "tmp", "claude-usage.json");
    const lay = () => { fs.mkdirSync(path.dirname(latch), { recursive: true }); fs.writeFileSync(latch, JSON.stringify({ lastRateLimitAt: new Date().toISOString(), lastResetsAt: new Date(Math.floor((Date.now() + 90 * 60_000) / 1000) * 1000).toISOString() })); };
    const park = async (mgr) => {
      const dev = await c.agent(mgr.p.id, c.uniq("dev"));
      const task = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): parked", columnKey: "backlog" })).json;
      lay();
      await mgr.orch.call("worker_spawn", { agentId: dev.id, taskId: task.id, kickoffPrompt: "GO" });
      const row = await c.sessionRow(mgr.sess.id);
      if (!row.rateLimitedUntil) throw new Error("the manager was not parked");
      return row;
    };
    const live = await c.manager();
    const parked = await park(live);
    c.check("(setup) the live manager is parked with a deadline and the latch is laid", !!parked.rateLimitDeadline && fs.existsSync(latch), JSON.stringify(parked.rateLimitedUntil));
    const r = await c.api.post(`/api/sessions/${live.sess.id}/rate-limit/clear`, {});
    const after = await c.sessionRow(live.sess.id);
    c.eq("(A) the clear answers 200 with the park and the deadline cleared on the response and in the list", [r.status, r.json?.rateLimitedUntil, r.json?.rateLimitDeadline, after.rateLimitedUntil ?? null, after.rateLimitDeadline ?? null], [200, null, null, null, null]);
    c.eq("(A) its last error is cleared and the global latch is gone", [after.lastError ?? null, fs.existsSync(latch)], [null, false]);
    c.status("(A) a hard stop of the cleared manager", await c.api.post(`/api/sessions/${live.sess.id}/stop`, { mode: "hard" }), 200);
    const stoppedLive = await waitFor(async () => { const a = await c.api.get(`/api/archived-sessions/${live.sess.id}`); return a.status === 200 && a.json?.processState === "exited" ? a.json : null; }, { what: "archived exited manager", timeoutMs: 30000 }).catch(() => null);
    const rs = await c.api.post(`/api/sessions/${live.sess.id}/rate-limit/clear`, {});
    c.eq("(A) clearing the now-stopped session is a harmless 200 that leaves it exited with nothing parked", [rs.status, stoppedLive?.processState, rs.json?.rateLimitedUntil ?? null, (await c.api.get(`/api/archived-sessions/${live.sess.id}`)).json?.processState], [200, "exited", null, "exited"]);
    c.eq("(A) an unknown session is a 404", (await c.api.post("/api/sessions/does-not-exist/rate-limit/clear", {})).status, 404);

    const free = await c.session((await c.agent(live.p.id, c.uniq("free"))).id);
    const rf = await c.api.post(`/api/sessions/${free.id}/rate-limit/clear`, {});
    const freeAfter = await c.sessionRow(free.id);
    c.eq("(A) an unparked session answers 200 and its columns stay null", [rf.status, freeAfter.rateLimitedUntil ?? null, freeAfter.rateLimitDeadline ?? null], [200, null, null]);

    lay();
    const rh = await c.api.post("/api/usage/clear-hold", {});
    c.eq("(B) the global clear with nothing parked answers 200 cleared with zero resumed", [rh.status, rh.json?.cleared, rh.json?.resumed], [200, true, 0]);
    c.eq("(B) the latch file is removed and the unparked session is untouched", [fs.existsSync(latch), (await c.sessionRow(free.id)).processState], [false, "live"]);
  }, { own: true }),
];

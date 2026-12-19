// Session-adjacent REST routes and the MCP call audit trail.
import { waitFor } from "../lib/client.mjs";
import { pick } from "../lib/normalize.mjs";
import { S } from "../lib/runner.mjs";

async function plain(c) {
  const p = await c.project();
  const a = await c.agent(p.id);
  return { p, a, s: await c.session(a.id) };
}

export default [
  S("session-wake-roundtrip", "wake_me schedules a one-shot wake that REST lists and can cancel, and bad input is refused", ["wake_me", "wake_list", "GET /api/sessions/:id/wakes", "DELETE /api/sessions/:id/wakes/:wakeId"], async (c) => {
    const { s } = await plain(c);
    const m = c.mcp(s);
    await m.init();
    const made = await m.call("wake_me", { delaySeconds: 3600, note: "judge wake" });
    c.check("wake_me returns a wake id and a future wakeAt", !!made.data?.wakeId && Date.parse(made.data.wakeAt) > Date.now(), JSON.stringify(made.data)?.slice(0, 200));
    const listed = (await c.api.get(`/api/sessions/${s.id}/wakes`)).json;
    c.eq("REST lists exactly that wake with its note", listed.map((w) => [w.id, w.sessionId, w.note]), [[made.data.wakeId, s.id, "judge wake"]]);
    c.golden("wake-keys", Object.keys(listed[0]).sort());
    const viaMcp = (await m.call("wake_list", {})).data;
    c.check("MCP wake_list agrees", JSON.stringify(viaMcp).includes(made.data.wakeId), JSON.stringify(viaMcp)?.slice(0, 200));
    const none = await m.call("wake_me", { note: "no delay" });
    c.check("wake_me with no delay is refused", none.isError || !!none.data?.error, JSON.stringify(none.data)?.slice(0, 200));
    c.status("cancel over REST", await c.api.del(`/api/sessions/${s.id}/wakes/${made.data.wakeId}`), 200);
    c.eq("the wake is gone", (await c.api.get(`/api/sessions/${s.id}/wakes`)).json, []);
  }),

  S("session-fork-resumes-a-copy", "fork starts a second session for the same agent that resumes the source's engine conversation", ["POST /api/sessions/:id/fork"], async (c) => {
    const { a, s } = await plain(c);
    const before = c.fakeEvents().filter((e) => e.ev === "boot").length;
    const r = await c.api.post(`/api/sessions/${s.id}/fork`, {});
    c.status("fork", r, 200);
    const fork = r.json;
    c.check("a new session id, same agent and project", fork.id !== s.id && fork.agentId === a.id && fork.projectId === s.row.projectId, JSON.stringify(pick(fork, ["id", "agentId", "projectId"])));
    await waitFor(() => c.fakeEvents().filter((e) => e.ev === "boot").length > before, { what: "the fork's engine booted" });
    const boot = c.bootOf(fork.id);
    c.check("it resumes the source engine id (a fork, not a fresh conversation)", boot.argv.includes(s.row.engineSessionId), boot.argv.join(" "));
    c.check("and both are live sessions", (await c.sessionRow(s.id)).processState === "live" && (await c.sessionRow(fork.id))?.processState === "live");
    c.golden("fork-flag-names", boot.argv.filter((x) => x.startsWith("-")));
  }),

  S("session-mcp-call-audit", "every MCP tool call a session makes is recorded and readable over REST with its router, tool and outcome", ["GET /api/sessions/:id/mcp-calls", "MCP call record"], async (c) => {
    const { s } = await plain(c);
    const m = c.mcp(s);
    await m.init();
    await m.call("wake_list", {});
    await m.call("tasks_get", { id: "no-such-task" });
    const rec = await waitFor(async () => { const r = (await c.api.get(`/api/sessions/${s.id}/mcp-calls`)).json; return r.calls.length >= 2 ? r : null; }, { what: "two recorded calls" });
    c.eq("the router and tool of each call, newest first", rec.calls.map((x) => [x.router, x.tool]), [["task", "tasks_get"], ["task", "wake_list"]]);
    c.eq("a successful call and a refused one have different outcomes", rec.calls.map((x) => x.outcome), ["refused", "ok"]);
    c.golden("record-keys", { top: Object.keys(rec), call: Object.keys(rec.calls[0]) });
  }),
];

// B1 MCP round 10: an assistant session's one lever to its project's manager (TS test notify-lead).
import { waitFor } from "../lib/client.mjs";
import { eventsOf } from "../lib/never-started.mjs";
import { S } from "../lib/runner.mjs";

const NAME = "Thought Partner";

async function assistant(c, project) {
  const profile = await c.api.post("/api/profiles", { name: c.uniq("asst"), role: "assistant", restrictedTools: true });
  if (profile.status !== 201) throw new Error(`profile ${profile.status} ${profile.text}`);
  const agent = await c.agent(project.id, NAME);
  c.status("(setup) the assistant profile is bound to the project's agent", await c.api.post(`/api/agents/${agent.id}`, { profileId: profile.json.id }), 200);
  const sess = await c.session(agent.id, "assistant");
  const m = c.mcp(sess, "loom-orchestration");
  await m.init();
  return { sess, m, call: async (text) => (await m.call("notify_lead", { text })).data };
}

const cards = async (c, p) => (await c.api.get(`/api/projects/${p.id}/tasks`)).json;
const relays = async (c, id) => (await eventsOf(c, "assistant_relay_message")).filter((e) => e.managerSessionId === id);

export default [
  S("mcp-notify-lead-relays-an-assistants-message-to-its-live-manager-framed-or-boards-a-card-when-none-is-live-and-caps-a-flood", "notify_lead is on an assistant session's tools and not on a manager's, delivers an assistant's text live to its own project's live manager framed with the sender's name and session id and files an assistant_relay_message event naming that manager without boarding a card, boards a card on the assistant's own project with the event naming no target once the manager has been stopped or when the project has none, and refuses calls past a twenty a minute window with a rate limit error", ["notify_lead", "tools/list", "GET /api/orchestration/events", "GET /api/projects/:id/tasks"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const a = await assistant(c, mgr.p);
    const names = (await a.m.listTools()).map((t) => t.name);
    c.check("(1) notify_lead is on the assistant's tool list", names.includes("notify_lead"), JSON.stringify(names));
    const managerTools = (await mgr.orch.listTools()).map((t) => t.name);
    c.check("(1) and not on the manager's, whose list is real", !managerTools.includes("notify_lead") && managerTools.includes("worker_spawn"), JSON.stringify(managerTools));

    const before = (await cards(c, mgr.p)).length;
    const live = await a.call("can you check on the merge queue?");
    c.eq("(2) a relay to a live manager is delivered live with no error", [live.deliveryStatus, live.error], ["delivered-live", undefined]);
    const frame = `[loom:from-assistant · ${NAME} · sessionId:${a.sess.id}]\n`;
    await waitFor(() => c.promptsOf(mgr.sess.id).some((t) => t.includes("can you check on the merge queue?")), { what: "the relay reaching the manager", timeoutMs: 30000 });
    const reached = c.promptsOf(mgr.sess.id).find((t) => t.includes("can you check on the merge queue?"));
    c.check("(2) the manager's turn carries the text framed with the assistant's name and session id", reached.includes(`${frame}can you check on the merge queue?`), JSON.stringify(reached.slice(0, 200)));
    c.eq("(2) no card was boarded for a delivered relay", (await cards(c, mgr.p)).length, before);
    const first = (await relays(c, a.sess.id))[0];
    c.eq("(3) one assistant_relay_message event names the assistant, the project, the manager and the status", [first?.detail?.assistantSessionId, first?.detail?.projectId, first?.detail?.targetSessionId, first?.detail?.deliveryStatus, first?.detail?.text], [a.sess.id, mgr.p.id, mgr.sess.id, "delivered-live", "can you check on the merge queue?"]);

    c.status("(setup) the manager is stopped", await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id))?.processState !== "live", { what: "the manager no longer live" });
    const boarded = await a.call("is anyone home");
    c.check("(4) with the manager stopped the relay is boarded with a card id and no error", boarded.deliveryStatus === "boarded" && typeof boarded.taskId === "string" && boarded.error === undefined, JSON.stringify(boarded));
    const card = (await cards(c, mgr.p)).find((t) => t.id === boarded.taskId);
    c.check("(4) the card is on the assistant's own project, titled for the sender and carrying the text and the sender's session id", !!card && card.title === `[Assistant relay] from ${NAME}` && card.body.includes("is anyone home") && card.body.includes(a.sess.id), JSON.stringify(card));
    const second = (await relays(c, a.sess.id)).find((e) => e.detail?.deliveryStatus === "boarded");
    c.eq("(4) its event names the card, the project and no target session", [second?.taskId, second?.detail?.projectId, second?.detail?.targetSessionId], [boarded.taskId, mgr.p.id, null]);

    const p2 = await c.project(c.uniq("nolead"));
    const lone = await assistant(c, p2);
    const alone = await lone.call("no manager in this project");
    c.check("(5) a project that never had a manager boards the relay on its own board", alone.deliveryStatus === "boarded" && (await cards(c, p2)).some((t) => t.id === alone.taskId), JSON.stringify(alone));
    let ok = 1;
    let limited = null;
    for (let i = 0; i < 30 && !limited; i++) {
      const r = await lone.call(`flood ${i}`);
      if (r.error) limited = r.error; else ok++;
    }
    c.check("(6) a flood is refused with a rate limit error", /rate limit/.test(limited ?? ""), String(limited));
    c.check("(6) after at most twenty accepted calls in the window, the earlier ones having been accepted", ok >= 2 && ok <= 20, String(ok));
  }),
];

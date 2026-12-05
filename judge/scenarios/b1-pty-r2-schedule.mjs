// B1 pty round 2: a schedule's own prompt (TS test schedule-prompt). The REST half stores and clears it; the fire half boots the judge's own daemon with the scheduler on, makes four
// schedules due a few seconds after the boot (lib/legacy-db.mjs rewrites their next_fire_at, as b1-db-r2-misc does) and reads the first turn each fired session was given.
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { S } from "../lib/runner.mjs";

const DOCTRINE = (tag) => `AGENT_${tag}_DOCTRINE`;
const BLOCK = (text) => `---\nScheduled task:\n${text}`;

export default [
  S("pty-schedule-prompt-is-stored-trimmed-to-null-when-blank-and-cleared-on-update", "a schedule created with a prompt reads it back, one created with no prompt or a blank prompt reads null, an update that leaves the prompt out keeps it, one that sends null or only white space clears it, and a new prompt replaces it", ["POST /api/schedules", "POST /api/schedules/:id", "GET /api/schedules"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id);
    const make = async (name, prompt) => {
      const r = await c.api.post("/api/schedules", { agentId: agent.id, cron: "0 0 1 1 *", name, ...(prompt === undefined ? {} : { prompt }) });
      c.status(`(setup) schedule ${name} is created`, r, 201);
      return r.json.id;
    };
    const stored = async (id) => (await c.api.get("/api/schedules")).json.find((s) => s.id === id)?.prompt;
    const withPrompt = await make("with prompt", "Nightly sweep.");
    const without = await make("without prompt");
    const blank = await make("blank prompt", "   ");
    const empty = await make("empty prompt", "");
    c.eq("a schedule created with a prompt reads it back", await stored(withPrompt), "Nightly sweep.");
    c.eq("a schedule created with no prompt reads null", await stored(without), null);
    c.eq("a blank or empty prompt on create reads back as null, not as text", [await stored(blank), await stored(empty)], [null, null]);
    c.status("an update that sends only the name", await c.api.post(`/api/schedules/${withPrompt}`, { name: "renamed" }), 200);
    c.eq("leaves the prompt untouched", await stored(withPrompt), "Nightly sweep.");
    c.status("an update that sends a new prompt", await c.api.post(`/api/schedules/${withPrompt}`, { prompt: "Now set on update." }), 200);
    c.eq("replaces the prompt", await stored(withPrompt), "Now set on update.");
    c.status("an update that sends null", await c.api.post(`/api/schedules/${withPrompt}`, { prompt: null }), 200);
    c.eq("clears the prompt to null", await stored(withPrompt), null);
    c.status("(setup) the prompt is set again", await c.api.post(`/api/schedules/${withPrompt}`, { prompt: "Reset." }), 200);
    c.status("an update that sends only white space", await c.api.post(`/api/schedules/${withPrompt}`, { prompt: "   " }), 200);
    c.eq("clears the prompt to null instead of storing white space", await stored(withPrompt), null);
    c.status("an update that sets a prompt on a schedule that had none", await c.api.post(`/api/schedules/${without}`, { prompt: "Added later." }), 200);
    c.eq("sets it", await stored(without), "Added later.");
  }, { own: true }),

  S("pty-fired-schedule-appends-its-prompt-after-the-agents-own-prompt-for-a-manager-and-a-workspace-auditor", "a fired manager schedule with a prompt starts a session whose first turn is the agent's own prompt and the where-things-live block followed by a delimited Scheduled task block, the same schedule without a prompt gives the same turn without that block, and a workspace auditor schedule gives the agent's own prompt alone or followed by the block", ["POST /api/schedules", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project();
    const mk = async (tag, kind, prompt) => {
      const agent = await c.agent(p.id, `sched-${tag}`);
      c.status(`(setup) the ${tag} agent gets its own startup prompt`, await c.api.post(`/api/agents/${agent.id}`, { startupPrompt: DOCTRINE(tag) }), 200);
      const made = await c.api.post("/api/schedules", { agentId: agent.id, cron: "0 0 1 1 *", name: `due ${tag}`, kind, ...(prompt === undefined ? {} : { prompt }) });
      c.status(`(setup) the ${tag} schedule is stored`, made, 201);
      return { tag, kind, agent, schedule: made.json };
    };
    const set = [await mk("MGRSET", "manager", "Review the open cards."), await mk("MGRPLAIN", "manager"), await mk("WSASET", "workspace-auditor", "Look at the agents."), await mk("WSAPLAIN", "workspace-auditor")];
    const dueAt = new Date(Date.now() + 25000).toISOString();
    await downgradeAndBoot(c, (db) => { for (const s of set) db.prepare("UPDATE schedules SET next_fire_at = ? WHERE id = ?").run(dueAt, s.schedule.id); });
    const firstTurn = async (s) => {
      const row = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((x) => x.agentId === s.agent.id && x.role === s.kind), { what: `the ${s.tag} fired session`, timeoutMs: 90000 });
      await waitFor(() => c.promptsOf(row.id)[0], { what: `the ${s.tag} session's first turn`, timeoutMs: 60000 });
      return c.promptsOf(row.id)[0];
    };
    const turns = {};
    for (const s of set) turns[s.tag] = await firstTurn(s);
    c.check("the manager's turn carries the agent's own prompt and the where-things-live block", turns.MGRSET.includes(DOCTRINE("MGRSET")) && turns.MGRSET.includes("Where things live"), turns.MGRSET);
    c.check("with a prompt the manager's turn ends with the delimited Scheduled task block, the text intact", turns.MGRSET.endsWith(BLOCK("Review the open cards.")), turns.MGRSET.slice(-200));
    c.check("without a prompt the manager's turn has no Scheduled task block", !turns.MGRPLAIN.includes("Scheduled task") && turns.MGRPLAIN.includes("Where things live"), turns.MGRPLAIN);
    c.check("the block sits after the agent's own prompt and the where-things-live block, never before or inside them", Math.max(turns.MGRSET.indexOf(DOCTRINE("MGRSET")), turns.MGRSET.indexOf("Where things live")) < turns.MGRSET.indexOf("Scheduled task"), turns.MGRSET);
    c.eq("the workspace auditor with no prompt gets exactly the agent's own prompt", turns.WSAPLAIN, DOCTRINE("WSAPLAIN"));
    c.eq("the workspace auditor with a prompt gets the agent's own prompt and then the block", turns.WSASET, `${DOCTRINE("WSASET")}\n\n${BLOCK("Look at the agents.")}`);
    c.check("the workspace auditor does not get the manager's where-things-live block", !turns.WSASET.includes("Where things live"), turns.WSASET);
  }, { own: true, env: { LOOM_SCHEDULER_ENABLED: "1", LOOM_SCHEDULER_INTERVAL_MS: "5000" } }),
];
